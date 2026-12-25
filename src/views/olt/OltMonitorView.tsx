import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Gauge,
  RefreshCw,
  Plus,
  Edit2,
  Trash2,
  Search,
  Download,
  AlertTriangle,
  Loader2,
  Clock,
  Stethoscope,
  Copy,
  PlugZap,
  MoreVertical,
  MoreHorizontal,
  Eye,
  Network,
  Info,
  ListChecks,
  FolderOpen,
  RotateCcw,
  Pencil,
  Lock,
  Unlock,
  Activity,
  KeyRound,
  ArrowUp,
  ArrowDown,
  ChevronDown,
  ChevronUp,
} from 'lucide-react';
import { api } from '../../api/client.ts';
import { Modal } from '../../components/common/Modal.tsx';
import { ConfirmDialog } from '../../components/common/ConfirmDialog.tsx';
import { useToast } from '../../components/common/Toast.tsx';
import { copyToClipboard } from '../../utils/clipboard.ts';
import type {
  MonitorDevice,
  MonitorDeviceInput,
  MonitorListResponse,
  MonitorDiagnose,
  MonitorStatus,
  OltEvent,
  OltVendor,
  OnuAction,
  OnuRow,
  OltMonitorSection,
  UnregisteredResponse,
  UnregisteredOnu,
  MissingOnu,
} from './monitorTypes.ts';
import { OLT_MONITOR_SECTIONS } from './monitorTypes.ts';
import {
  ACTION_TEXT,
  STATUS_LABEL,
  STATUS_STYLE,
  VENDOR_BADGE,
  VENDOR_SHORT,
  btnCls,
  btnPrimaryCls,
  cardCls,
  downloadCsv,
  fmtAgo,
  fmtOnuUptime,
  onuUptime,
  fmtDateTime,
  fmtTime,
  fmtUptime,
  inputCls,
  ponSortKey,
  rxClass,
  safeName,
  selectCls,
} from './monitor/shared.ts';
import { MenuButton, MenuItem } from './monitor/MenuButton.tsx';
import { OnuDetailModal } from './monitor/OnuDetailModal.tsx';
import { RegisterOnuModal } from './monitor/RegisterOnuModal.tsx';
import { OltPortsPanel } from './monitor/OltPortsPanel.tsx';
import { VlanPanel } from './monitor/VlanPanel.tsx';
import { DataTable, useSortedRows, useColumnOrder, useIsMobile, Col, type Measure } from './monitor/DataTable.tsx';

/**
 * Menu "Monitoring OLT" (gaya alur ZetSet, tema aplikasi):
 *  Dashboard kartu OLT → Buka (daftar ONU) · Port · Info OLT · Kejadian,
 *  detail ONU (sinyal optik, koneksi, perangkat, riwayat redaman & status),
 *  aksi ONU (reboot / ubah nama / nonaktifkan / hapus) via SNMP read-write.
 * Data dibaca server; community SNMP tidak pernah dikirim ke browser.
 */

const AUTO_REFRESH_SEC = 60;
const PAGE_SIZE = 100;
const LS_SELECTED = 'pppoe_olt_monitor_selected';

type Tab = Exclude<OltMonitorSection, 'home'>;
type Chip = 'all' | 'online' | 'down' | 'los' | 'dyinggasp' | 'weak' | 'new' | 'missing';

/** Kunci urut posisi "PON:ID" (angka dibandingkan sebagai angka). */
const posKey = (pon: string, id: number) => `${ponSortKey(pon)}:${String(id).padStart(6, '0')}`;
const STATUS_RANK: Record<string, number> = {
  online: 0,
  syncing: 1,
  offline: 2,
  dyinggasp: 3,
  los: 4,
  authfail: 5,
  unknown: 6,
};

const emptyForm = (): MonitorDeviceInput => ({
  name: '',
  vendor: 'zte',
  host: '',
  port: 161,
  version: '2c',
  community: '',
  writeCommunity: '',
  notes: '',
});

interface Props {
  /** Sub-menu aktif (dipilih dari sidebar). */
  section: OltMonitorSection;
  onSectionChange: (s: OltMonitorSection) => void;
  /** Pindah ke menu Aktivasi OLT (bila pengguna punya akses). */
  onOpenActivation?: () => void;
}

export const OltMonitorView: React.FC<Props> = ({ section, onSectionChange, onOpenActivation }) => {
  const { success, error, info } = useToast();

  const [list, setList] = useState<MonitorListResponse | null>(null);
  const [listLoading, setListLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(() => {
    try {
      return localStorage.getItem(LS_SELECTED);
    } catch {
      return null;
    }
  });
  const [syncing, setSyncing] = useState<Record<string, boolean>>({});

  const [status, setStatus] = useState<MonitorStatus | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [polling, setPolling] = useState(false);
  // "Refresh yang tampil": baca ulang hanya baris ONU di halaman tabel saat ini.
  const [rowRefreshing, setRowRefreshing] = useState(false);
  const [flashKeys, setFlashKeys] = useState<Set<string>>(() => new Set());
  const flashTimer = useRef<number | null>(null);
  useEffect(() => () => {
    if (flashTimer.current) window.clearTimeout(flashTimer.current);
  }, []);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [phaseBase, setPhaseBase] = useState<'auto' | '0' | '1'>('auto');

  // Filter daftar ONU
  const [q, setQ] = useState('');
  const [chip, setChip] = useState<Chip>('all');
  const [ponFilter, setPonFilter] = useState('all');
  const [page, setPage] = useState(0);
  const isMobile = useIsMobile();
  /** HP, tab ONU: info & fungsi lain disembunyikan (bawaan), hanya bar ringkas yang menempel di atas + daftar ONU. */
  const [mobileMore, setMobileMore] = useState(false);

  // Detail & aksi ONU
  const [detail, setDetail] = useState<{
    onu: OnuRow;
    tab: 'info' | 'history';
  } | null>(null);
  const [pendingAction, setPendingAction] = useState<{
    action: OnuAction;
    onu: OnuRow;
  } | null>(null);
  const [renameTo, setRenameTo] = useState('');
  const [acting, setActing] = useState(false);

  // Kejadian
  const [events, setEvents] = useState<OltEvent[] | null>(null);

  // ONU belum teregister
  const [unreg, setUnreg] = useState<UnregisteredResponse | null>(null);
  const [unregLoading, setUnregLoading] = useState(false);
  const [unregError, setUnregError] = useState<string | null>(null);
  const [regOnu, setRegOnu] = useState<UnregisteredOnu | null>(null);

  // Form OLT
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<MonitorDevice | null>(null);
  const [form, setForm] = useState<MonitorDeviceInput>(emptyForm);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<{
    ok: boolean;
    message: string;
  } | null>(null);
  const [toDelete, setToDelete] = useState<MonitorDevice | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [diag, setDiag] = useState<MonitorDiagnose | null>(null);
  const [diagOpen, setDiagOpen] = useState(false);
  const [diagLoading, setDiagLoading] = useState(false);
  const [diagDevice, setDiagDevice] = useState<MonitorDevice | null>(null);

  const thresholds = list?.thresholds || { weak: -27, critical: -30 };
  const canEdit = !!list?.canEdit;
  const devices = list?.devices || [];
  const isHome = section === 'home';
  const tab: Tab = isHome ? 'onu' : section;
  const openId = !isHome && devices.some((d) => d.id === selectedId) ? selectedId : null;
  const selected = devices.find((d) => d.id === openId) || null;
  // HP + tab ONU dari halaman OLT: tampilan ringkas (bar menempel + daftar ONU).
  const compactMobile = isMobile && !isHome && tab === 'onu' && !!selected;

  useEffect(() => {
    try {
      if (selectedId) localStorage.setItem(LS_SELECTED, selectedId);
    } catch {
      /* abaikan */
    }
  }, [selectedId]);

  const loadList = useCallback(async () => {
    try {
      const res = await api.oltMonitor.list();
      setList(res.data);
    } catch (err: any) {
      error('Gagal memuat daftar OLT', err.message);
    } finally {
      setListLoading(false);
    }
  }, [error]);

  useEffect(() => {
    loadList();
  }, [loadList]);

  // Dashboard: ringkasan kartu diperbarui berkala (server mempolling OLT di latar belakang).
  useEffect(() => {
    if (!isHome) return;
    const t = window.setInterval(() => document.visibilityState === 'visible' && loadList(), AUTO_REFRESH_SEC * 1000);
    return () => window.clearInterval(t);
  }, [isHome, loadList]);

  // Sub-menu dibuka tanpa OLT terpilih (atau OLT terpilih sudah dihapus) → pilih OLT pertama.
  useEffect(() => {
    if (list && !list.devices.some((d) => d.id === selectedId)) setSelectedId(list.devices[0]?.id || null);
  }, [list, selectedId]);

  const selectOlt = (id: string) => {
    if (id === selectedId) return;
    setSelectedId(id);
    setChip('all');
    setPonFilter('all');
    setQ('');
    setPage(0);
  };
  const openOlt = (id: string, t: Tab = 'onu') => {
    selectOlt(id);
    onSectionChange(t);
  };
  const setTab = (t: Tab) => onSectionChange(t);

  const patchLast = (id: string, s: MonitorStatus) =>
    setList((prev) =>
      prev
        ? {
            ...prev,
            devices: prev.devices.map((d) =>
              d.id === id
                ? {
                    ...d,
                    last: {
                      at: s.polledAt,
                      error: null,
                      totals: s.totals,
                      sysName: s.system.sysName,
                      sysDescr: s.system.sysDescr,
                      uptimeSec: s.system.uptimeSec,
                      driver: s.driver,
                      polling: false,
                    },
                  }
                : d
            ),
          }
        : prev
    );

  // Polling status OLT yang dibuka. Token mencegah hasil OLT lama menimpa OLT baru.
  // Server mengirim data terakhir seketika (refreshing=true bila sedang membaca ulang OLT di latar);
  // selama itu halaman menanyakan ulang tiap 3 detik sampai data baru siap.
  const pollToken = useRef(0);
  const followUp = useRef<number | null>(null);
  const pollRef = useRef<(force?: boolean) => void>(() => undefined);
  const pollStatus = useCallback(
    async (force = false) => {
      if (!openId) return;
      const token = ++pollToken.current;
      if (followUp.current) window.clearTimeout(followUp.current);
      followUp.current = null;
      setPolling(true);
      try {
        const res = await api.oltMonitor.status(openId, { force, phaseBase });
        if (token !== pollToken.current) return;
        setStatus(res.data);
        setStatusError(null);
        patchLast(openId, res.data);
        if (res.data.refreshing) followUp.current = window.setTimeout(() => pollRef.current(false), 3000);
      } catch (err: any) {
        if (token !== pollToken.current) return;
        setStatusError(err.message);
      } finally {
        if (token === pollToken.current) setPolling(false);
      }
    },
    [openId, phaseBase]
  );
  pollRef.current = pollStatus;
  useEffect(
    () => () => {
      if (followUp.current) window.clearTimeout(followUp.current);
    },
    [openId]
  );

  useEffect(() => {
    setStatus((s) => (s && s.device.id === openId ? s : null));
    setStatusError(null);
    if (openId) pollStatus(false);
  }, [openId, pollStatus]);

  useEffect(() => {
    if (!autoRefresh || !openId) return;
    const t = window.setInterval(() => {
      if (document.visibilityState === 'visible') pollStatus(false);
    }, AUTO_REFRESH_SEC * 1000);
    return () => window.clearInterval(t);
  }, [autoRefresh, openId, pollStatus]);

  const loadEvents = useCallback(async () => {
    if (!openId) return;
    try {
      const r = await api.oltMonitor.events(openId, 200);
      setEvents(r.data);
    } catch (err: any) {
      error('Gagal memuat kejadian', err.message);
    }
  }, [openId, error]);

  useEffect(() => {
    setEvents(null);
    if (tab === 'events') loadEvents();
  }, [tab, loadEvents]);

  const unregToken = useRef(0);
  const loadUnreg = useCallback(
    async (force = false) => {
      if (!openId) return;
      const token = ++unregToken.current;
      setUnregLoading(true);
      try {
        const r = await api.oltMonitor.unregistered(openId, force);
        if (token !== unregToken.current) return;
        setUnreg(r.data);
        setUnregError(null);
      } catch (err: any) {
        if (token === unregToken.current) setUnregError(err.message);
      } finally {
        if (token === unregToken.current) setUnregLoading(false);
      }
    },
    [openId]
  );

  useEffect(() => {
    setUnreg(null);
    setUnregError(null);
    if (tab !== 'unreg' || !openId) return;
    loadUnreg(false);
    if (!autoRefresh) return;
    const t = window.setInterval(
      () => document.visibilityState === 'visible' && loadUnreg(false),
      AUTO_REFRESH_SEC * 1000
    );
    return () => window.clearInterval(t);
  }, [tab, openId, autoRefresh, loadUnreg]);

  /** Tombol "Sync" di kartu dashboard: paksa baca ulang tanpa membuka OLT. */
  const syncDevice = async (d: MonitorDevice) => {
    setSyncing((s) => ({ ...s, [d.id]: true }));
    try {
      const res = await api.oltMonitor.status(d.id, { force: true, wait: true });
      patchLast(d.id, res.data);
      if (d.id === openId) setStatus(res.data);
      success('Sinkron selesai', `${d.name}: ${res.data.totals.online}/${res.data.totals.total} ONU online`);
    } catch (err: any) {
      error(`Sinkron ${d.name} gagal`, err.message);
      await loadList();
    } finally {
      setSyncing((s) => ({ ...s, [d.id]: false }));
    }
  };

  /* ------------------------------ daftar ONU ------------------------------ */

  const onus = status?.onus || [];
  const onuState = status?.onuState || {};
  const missing = status?.missing || [];
  const hasOltRx = useMemo(() => onus.some((o) => o.oltRxPower !== null), [onus]);
  const ponOptions = useMemo(
    () => [...new Set(onus.map((o) => o.pon))].sort((a, b) => ponSortKey(a).localeCompare(ponSortKey(b))),
    [onus]
  );
  const newCount = useMemo(() => onus.filter((o) => onuState[o.key]?.isNew).length, [onus, onuState]);

  const filtered = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const rows = onus.filter((o) => {
      if (ponFilter !== 'all' && o.pon !== ponFilter) return false;
      if (chip === 'online' && o.status !== 'online') return false;
      if (chip === 'down' && o.status === 'online') return false;
      if (chip === 'los' && o.status !== 'los') return false;
      if (chip === 'dyinggasp' && o.status !== 'dyinggasp') return false;
      if (chip === 'weak' && !(o.rxPower !== null && o.rxPower < thresholds.weak)) return false;
      if (chip === 'new' && !onuState[o.key]?.isNew) return false;
      if (!needle) return true;
      return [o.name, o.description, o.serial, o.type, o.pon, `${o.pon}:${o.onuId}`]
        .join(' ')
        .toLowerCase()
        .includes(needle);
    });
    return rows;
  }, [onus, onuState, q, chip, ponFilter, thresholds.weak]);

  const filteredMissing = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return missing.filter(
      (m) =>
        (ponFilter === 'all' || m.pon === ponFilter) &&
        (!needle || [m.name, m.serial, m.pon, `${m.pon}:${m.onuId}`].join(' ').toLowerCase().includes(needle))
    );
  }, [missing, q, ponFilter]);

  /* --- kolom tabel: klik judul = urutkan, tarik tepi judul = ubah lebar --- */

  const vendorIsVsol = selected?.vendor === 'vsol';
  const onuCols = useMemo<Col<OnuRow>[]>(
    () => [
      // Urutan bawaan; pengguna bisa memindah kolom dengan menyeret judulnya (diingat per browser).
      // `fit` = lebar isi sel (sesuai kelas di renderOnuCell) → lebar bawaan kolom mengikuti data terpanjang.
      {
        id: 'pos',
        label: 'Posisi',
        width: 120,
        sort: (o) => posKey(o.pon, o.onuId),
        fit: (o, m) => m(`${o.pon}:${o.onuId}`, { mono: true }),
      },
      {
        id: 'name',
        label: 'Nama / Deskripsi',
        width: 230,
        maxWidth: 720,
        sort: (o) => o.name || o.description,
        fit: (o, m) => Math.max(m(o.name || '-', { bold: true }), m(o.description, { size: 10 })),
      },
      {
        id: 'rx',
        label: 'Redaman (Rx)',
        width: 110,
        align: 'right',
        sort: (o) => o.rxPower,
        fit: (o, m) => m(o.rxPower === null ? '-' : o.rxPower.toFixed(2)) + 2, // tabular-nums
      },
      ...(hasOltRx
        ? [
            {
              id: 'oltRx',
              label: 'Rx di OLT',
              width: 95,
              align: 'right' as const,
              title: 'Daya terima di sisi OLT dari ONU (upstream)',
              sort: (o: OnuRow) => o.oltRxPower,
              fit: (o: OnuRow, m: Measure) => m(o.oltRxPower === null ? '-' : o.oltRxPower.toFixed(2)) + 2,
            },
          ]
        : []),
      {
        id: 'status',
        label: 'Status',
        width: 130,
        sort: (o) => STATUS_RANK[o.status] ?? 9,
        // Lencana: teks 10px tebal + px-1.5; lencana "baru" + ml-1.
        fit: (o, m) =>
          m(o.statusText, { size: 10, bold: true }) +
          12 +
          (onuState[o.key]?.isNew ? 4 + 12 + m('baru', { size: 10, bold: true }) : 0),
      },
      {
        id: 'uptime',
        label: 'Uptime',
        width: 90,
        title: 'Lama ONU online sejak terakhir terhubung (dari pemantauan; ≥ = sudah online sejak sebelum dipantau)',
        sort: (o) => onuUptime(o, onuState[o.key])?.sec ?? null,
        fit: (o, m) => m(fmtOnuUptime(onuUptime(o, onuState[o.key])), { size: 11 }),
      },
      {
        id: 'serial',
        label: vendorIsVsol ? 'SN / MAC' : 'Serial',
        width: 150,
        sort: (o) => o.serial,
        fit: (o, m) => m(o.serial || '-', { mono: true }),
      },
      {
        id: 'lastonline',
        label: 'Terakhir online',
        width: 130,
        sort: (o) => (o.status === 'online' ? Date.now() : Date.parse(onuState[o.key]?.lastOnline || '') || null),
        fit: (o, m) =>
          m(o.status === 'online' ? 'sekarang' : onuState[o.key]?.lastOnline ? fmtAgo(onuState[o.key]!.lastOnline) : '-', {
            size: 11,
          }),
      },
      { id: 'type', label: 'Tipe', width: 110, sort: (o) => o.type, fit: (o, m) => m(o.type || '-') },
      { id: 'act', label: 'Aksi', width: 90, align: 'right', fixed: true },
    ],
    [vendorIsVsol, hasOltRx, onuState]
  );
  const onuSort = useSortedRows(filtered, onuCols, 'olt_onu', { col: 'pos', dir: 'asc' });
  const onuOrder = useColumnOrder('olt_onu', onuCols);

  const missingCols = useMemo<Col<MissingOnu>[]>(
    () => [
      {
        id: 'pos',
        label: 'Posisi',
        width: 120,
        sort: (m) => posKey(m.pon, m.onuId),
        fit: (m, t) => t(`${m.pon}:${m.onuId}`, { mono: true }) + 4, // sel pertama px-4
      },
      {
        id: 'name',
        label: 'Nama',
        width: 200,
        maxWidth: 720,
        sort: (m) => m.name,
        fit: (m, t) => t(m.name || '-', { bold: true }),
      },
      { id: 'serial', label: 'Serial', width: 150, sort: (m) => m.serial, fit: (m, t) => t(m.serial || '-', { mono: true }) },
      {
        id: 'last',
        label: 'Status terakhir',
        width: 120,
        sort: (m) => STATUS_LABEL[m.lastStatus] || m.lastStatus,
        fit: (m, t) => t(STATUS_LABEL[m.lastStatus] || m.lastStatus),
      },
      { id: 'seen', label: 'Terakhir terlihat', width: 150, sort: (m) => Date.parse(m.lastSeen || '') || null },
      { id: 'online', label: 'Terakhir online', width: 150, sort: (m) => Date.parse(m.lastOnline || '') || null },
      { id: 'act', label: '', width: 80, align: 'right' },
    ],
    []
  );
  const missingSort = useSortedRows(filteredMissing, missingCols, 'olt_missing', { col: 'pos', dir: 'asc' });

  const unregRows = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (unreg?.onus || []).filter(
      (o) => !needle || [o.pon, o.serial, o.type, o.loid, o.version].join(' ').toLowerCase().includes(needle)
    );
  }, [unreg, q]);
  const unregIsMac = vendorIsVsol || (unreg?.source || '').includes('EPON');
  const unregCols = useMemo<Col<UnregisteredOnu>[]>(
    () => [
      { id: 'pon', label: 'Port PON', width: 140, sort: (o) => ponSortKey(o.pon) },
      { id: 'serial', label: unregIsMac ? 'MAC' : 'Serial Number', width: 190, sort: (o) => o.serial },
      { id: 'type', label: 'Tipe / Model', width: 130, sort: (o) => o.type },
      { id: 'loid', label: 'LOID', width: 120, sort: (o) => o.loid },
      { id: 'version', label: 'Versi', width: 110, sort: (o) => o.version },
      { id: 'found', label: 'Terdeteksi', width: 150, sort: (o) => o.foundAt },
      { id: 'info', label: 'Keterangan', width: 200, sort: (o) => o.info },
      { id: 'act', label: '', width: 150, align: 'right' },
    ],
    [unregIsMac]
  );
  const unregSort = useSortedRows(unregRows, unregCols, 'olt_unreg', { col: 'pon', dir: 'asc' });

  const eventCols = useMemo<Col<OltEvent>[]>(
    () => [
      { id: 'ts', label: 'Waktu', width: 150, sort: (e) => Date.parse(e.ts) || null },
      { id: 'pos', label: 'Posisi', width: 120, sort: (e) => (e.pon ? posKey(e.pon, e.onuId ?? 0) : e.key) },
      { id: 'name', label: 'Nama', width: 180, sort: (e) => e.name },
      { id: 'change', label: 'Perubahan', width: 190, sort: (e) => `${e.to} ${e.from}` },
      { id: 'detail', label: 'Keterangan', width: 260, sort: (e) => e.detail },
    ],
    []
  );
  const eventSort = useSortedRows(events || [], eventCols, 'olt_events', { col: 'ts', dir: 'desc' });

  useEffect(() => setPage(0), [q, chip, ponFilter, onuSort.sort]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const pageRows = onuSort.sorted.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE);

  const refreshVisible = async () => {
    if (!openId || !pageRows.length || rowRefreshing) return;
    const id = openId;
    const keys = pageRows.map((o) => o.key);
    setRowRefreshing(true);
    try {
      const { data } = await api.oltMonitor.refreshOnus(id, keys, phaseBase);
      const upd = new Map(data.onus.map((o) => [o.key, o]));
      setStatus((s) =>
        s && s.device.id === id
          ? { ...s, onus: s.onus.map((o) => upd.get(o.key) ?? o), pons: data.pons, totals: data.totals }
          : s
      );
      setFlashKeys(new Set(upd.keys()));
      if (flashTimer.current) window.clearTimeout(flashTimer.current);
      flashTimer.current = window.setTimeout(() => setFlashKeys(new Set()), 2500);
      const sec = (data.durationMs / 1000).toFixed(1);
      success(
        `${upd.size} ONU diperbarui`,
        `${sec} detik${data.missing.length ? ` · ${data.missing.length} ONU tidak dijawab OLT` : ''}`
      );
      if (data.warnings.length) info('Catatan SNMP', data.warnings.slice(0, 3).join(' · '));
    } catch (err: any) {
      error('Gagal refresh ONU', err.message);
    } finally {
      setRowRefreshing(false);
    }
  };

  const exportCsv = () => {
    if (!status) return;
    downloadCsv(
      `onu-${safeName(status.device.name)}-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '')}.csv`,
      [
        'PON',
        'ONU ID',
        'Nama',
        'Deskripsi',
        'SN/MAC',
        'Tipe',
        'Status',
        'Rx ONU (dBm)',
        'Tx ONU (dBm)',
        'Rx di OLT (dBm)',
        'Suhu (C)',
        'Jarak (m)',
        'Terakhir online',
        'Last Down',
      ],
      onuSort.sorted.map((o) => [
        o.pon,
        o.onuId,
        o.name,
        o.description,
        o.serial,
        o.type,
        o.statusText,
        o.rxPower,
        o.txPower,
        o.oltRxPower,
        o.temperature,
        o.distance,
        o.status === 'online' ? 'online' : fmtDateTime(onuState[o.key]?.lastOnline),
        o.lastDown,
      ])
    );
  };

  /* ------------------------------ aksi ONU ------------------------------ */

  const supported = status?.supportedActions || [];
  const available = status?.actions || [];
  const canAct = !!status?.canAct;
  /** Aksi yang boleh dijalankan user ini (server lama tanpa allowedActions → semua bila canAct). */
  const allowed: OnuAction[] = status?.allowedActions ?? (canAct ? supported : []);
  const availableForUser = available.filter((a) => allowed.includes(a));
  const actionHint = !canAct
    ? ''
    : !supported.length
      ? 'Aksi ONU belum didukung untuk tipe OLT / firmware ini (hanya monitoring).'
      : !selected?.hasWriteCommunity
        ? canEdit
          ? 'Isi "Community SNMP tulis (read-write)" di Edit OLT untuk mengaktifkan aksi ONU.'
          : 'Community SNMP tulis OLT ini belum diisi. Minta admin "Pengaturan OLT" mengisinya.'
        : '';

  const requestAction = (action: OnuAction, onu: OnuRow) => {
    setRenameTo(onu.name || '');
    setPendingAction({ action, onu });
  };

  const runAction = async () => {
    if (!pendingAction || !openId) return;
    const { action, onu } = pendingAction;
    setActing(true);
    try {
      const r = await api.oltMonitor.onuAction(openId, {
        key: onu.key,
        action,
        name: action === 'rename' ? renameTo.trim() : undefined,
      });
      success(ACTION_TEXT[action].label, r.data.message);
      setPendingAction(null);
      if (action === 'delete') setDetail(null);
      if (action === 'rename' && detail?.onu.key === onu.key)
        setDetail({ ...detail, onu: { ...onu, name: renameTo.trim() } });
      // Beri waktu OLT memproses sebelum dibaca ulang.
      window.setTimeout(() => pollStatus(true), action === 'rename' ? 1500 : 5000);
    } catch (err: any) {
      error(`${ACTION_TEXT[action].label} gagal`, err.message);
    } finally {
      setActing(false);
    }
  };

  const rowMenu = (o: OnuRow): MenuItem[] => {
    const act = (a: OnuAction, icon: React.ReactNode): MenuItem | null =>
      canAct && supported.includes(a) && allowed.includes(a)
        ? {
            label: ACTION_TEXT[a].label,
            icon,
            danger: ACTION_TEXT[a].destructive,
            disabled: !available.includes(a),
            hint: available.includes(a) ? undefined : actionHint,
            onClick: () => requestAction(a, o),
          }
        : null;
    const acts = [
      act('reboot', <RotateCcw className="w-3.5 h-3.5" />),
      act('rename', <Pencil className="w-3.5 h-3.5" />),
      act('disable', <Lock className="w-3.5 h-3.5" />),
      act('enable', <Unlock className="w-3.5 h-3.5" />),
    ].filter(Boolean) as MenuItem[];
    const del = act('delete', <Trash2 className="w-3.5 h-3.5" />);
    return [
      {
        label: 'Detail ONU',
        icon: <Eye className="w-3.5 h-3.5" />,
        onClick: () => setDetail({ onu: o, tab: 'info' }),
      },
      {
        label: 'Riwayat redaman',
        icon: <Activity className="w-3.5 h-3.5" />,
        onClick: () => setDetail({ onu: o, tab: 'history' }),
      },
      ...(o.serial
        ? [
            {
              label: 'Salin SN',
              icon: <Copy className="w-3.5 h-3.5" />,
              onClick: () =>
                copyToClipboard(o.serial).then((ok) =>
                  ok ? success('SN disalin', o.serial) : error('Gagal menyalin')
                ),
            },
          ]
        : []),
      ...(acts.length ? [{ label: '', divider: true }, ...acts] : []),
      ...(del ? [{ label: '', divider: true }, del] : []),
    ];
  };

  /* ------------------------------ diagnosa ------------------------------ */

  const runDiagnose = async (d: MonitorDevice) => {
    setDiagDevice(d);
    setDiagOpen(true);
    setDiag(null);
    setDiagLoading(true);
    try {
      const res = await api.oltMonitor.diagnose(d.id);
      setDiag(res.data);
    } catch (err: any) {
      error('Diagnosa SNMP gagal', err.message);
      setDiagOpen(false);
    } finally {
      setDiagLoading(false);
    }
  };

  const diagText = (d: MonitorDiagnose) =>
    [
      `OLT: ${diagDevice?.name || ''} (${diagDevice?.vendorLabel || ''})`,
      `sysObjectID: ${d.sysObjectID || '-'}`,
      `sysDescr: ${d.sysDescr || '-'}`,
      '',
      '== Tabel ONU yang dicoba ==',
      ...d.probes.flatMap((p) => [
        `[${p.error ? 'ERROR' : p.rows ? 'ADA' : 'KOSONG'}] ${p.label} ${p.oid}${p.error ? ' — ' + p.error : ''}`,
        ...p.sample.map((s) => '    ' + s),
      ]),
      '',
      '== Isi awal pohon MIB vendor ==',
      ...d.enterprises.flatMap((e) => [
        `${e.label} ${e.oid}${e.error ? ' — ' + e.error : e.sample.length ? '' : ' — (kosong)'}`,
        ...e.sample.map((s) => '    ' + s),
      ]),
      ...(d.scan
        ? [
            '',
            `== Pindai kolom MIB (${d.scan.root}, ${d.scan.columns.length} kolom, ${d.scan.steps} langkah${d.scan.truncated ? ', TERPOTONG' : ''}) ==`,
            ...d.scan.columns.map((c) => `${c.tag ? '[' + c.tag + '] ' : ''}${c.sample}`),
          ]
        : []),
    ].join('\n');

  /* ------------------------------ form OLT ------------------------------ */

  const openCreate = () => {
    setEditing(null);
    setForm(emptyForm());
    setTestResult(null);
    setFormOpen(true);
  };

  const openEdit = (d: MonitorDevice) => {
    setEditing(d);
    setForm({
      id: d.id,
      name: d.name,
      vendor: d.vendor,
      host: d.host,
      port: d.port,
      version: d.version,
      community: '',
      writeCommunity: '',
      clearWriteCommunity: false,
      notes: d.notes,
    });
    setTestResult(null);
    setFormOpen(true);
  };

  const submitForm = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      if (editing) {
        await api.oltMonitor.update(editing.id, form);
        success('OLT diperbarui', form.name);
      } else {
        const res = await api.oltMonitor.create(form);
        success('OLT ditambahkan', form.name);
        openOlt(res.data.id);
      }
      setFormOpen(false);
      await loadList();
      if (editing && editing.id === openId) pollStatus(true);
    } catch (err: any) {
      error('Gagal menyimpan OLT', err.message);
    } finally {
      setSaving(false);
    }
  };

  const runTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.oltMonitor.test(form);
      setTestResult({ ok: res.data.ok, message: res.data.message });
    } catch (err: any) {
      setTestResult({ ok: false, message: err.message });
    } finally {
      setTesting(false);
    }
  };

  const confirmDelete = async () => {
    if (!toDelete) return;
    setDeleting(true);
    try {
      await api.oltMonitor.remove(toDelete.id);
      success('OLT dihapus', toDelete.name);
      if (toDelete.id === openId) {
        setStatus(null);
      }
      setToDelete(null);
      await loadList();
    } catch (err: any) {
      error('Gagal menghapus OLT', err.message);
    } finally {
      setDeleting(false);
    }
  };

  const deviceMenu = (d: MonitorDevice): MenuItem[] => [
    {
      label: 'Informasi OLT',
      icon: <Info className="w-3.5 h-3.5" />,
      onClick: () => openOlt(d.id, 'info'),
    },
    {
      label: 'Kejadian terbaru',
      icon: <ListChecks className="w-3.5 h-3.5" />,
      onClick: () => openOlt(d.id, 'events'),
    },
    {
      label: 'Diagnosa SNMP',
      icon: <Stethoscope className="w-3.5 h-3.5" />,
      onClick: () => runDiagnose(d),
    },
    ...(canEdit
      ? [
          { label: '', divider: true },
          {
            label: 'Edit OLT',
            icon: <Edit2 className="w-3.5 h-3.5" />,
            onClick: () => openEdit(d),
          },
          {
            label: 'Hapus OLT',
            icon: <Trash2 className="w-3.5 h-3.5" />,
            danger: true,
            onClick: () => setToDelete(d),
          },
        ]
      : []),
  ];

  /* ------------------------------ render: dashboard ------------------------------ */

  const renderHome = () => {
    const agg = devices.reduce(
      (a, d) => {
        const t = d.last?.totals;
        if (t) {
          a.total += t.total;
          a.online += t.online;
          a.offline += t.offline;
          a.los += t.los;
          a.dg += t.dyinggasp;
        }
        if (d.last?.error) a.failed++;
        return a;
      },
      { total: 0, online: 0, offline: 0, los: 0, dg: 0, failed: 0 }
    );
    return (
      <>
        {devices.length > 0 && (
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3">
            {[
              {
                label: 'OLT',
                value: devices.length,
                cls: 'text-slate-700 dark:text-zinc-200',
              },
              {
                label: 'Total ONU',
                value: agg.total,
                cls: 'text-slate-700 dark:text-zinc-200',
              },
              {
                label: 'Online',
                value: agg.online,
                cls: 'text-emerald-600 dark:text-emerald-400',
              },
              {
                label: 'Tidak online',
                value: agg.offline,
                cls: 'text-slate-600 dark:text-zinc-300',
              },
              {
                label: 'LOS',
                value: agg.los,
                cls: 'text-rose-600 dark:text-rose-400',
              },
              {
                label: 'Dying Gasp',
                value: agg.dg,
                cls: 'text-orange-600 dark:text-orange-400',
              },
            ].map((c) => (
              <div key={c.label} className={`${cardCls} p-3`}>
                <div className={`text-[11px] font-semibold ${c.cls}`}>{c.label}</div>
                <div className={`text-2xl font-bold tabular-nums mt-1 ${c.cls}`}>{c.value}</div>
              </div>
            ))}
          </div>
        )}

        {listLoading ? (
          <div className="flex justify-center py-16">
            <Loader2 className="w-6 h-6 text-sky-500 animate-spin" />
          </div>
        ) : devices.length === 0 ? (
          <div className={`${cardCls} p-10 text-center`}>
            <Gauge className="w-10 h-10 text-slate-300 dark:text-zinc-600 mx-auto" />
            <p className="mt-3 text-sm font-semibold text-slate-700 dark:text-zinc-200">Belum ada OLT yang dipantau</p>
            <p className="text-xs text-slate-500 dark:text-zinc-400 mt-1">
              {canEdit
                ? 'Tambahkan OLT beserta IP dan community SNMP untuk mulai memantau.'
                : 'Minta admin dengan akses "Pengaturan OLT" untuk menambahkan OLT.'}
            </p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            {devices.map((d) => {
              const t = d.last?.totals;
              const ok = d.last && !d.last.error;
              const model = (d.last?.sysDescr || '').split(/[\s,;]/).find((w) => /\d/.test(w) && w.length <= 20) || '';
              return (
                <div key={d.id} className={`${cardCls} p-4 flex flex-col gap-3`}>
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <span
                          className={`w-2 h-2 rounded-full shrink-0 ${ok ? 'bg-emerald-500' : d.last?.error ? 'bg-rose-500' : 'bg-slate-300 dark:bg-zinc-600'}`}
                          aria-hidden
                        />
                        <span className="font-semibold text-sm text-slate-900 dark:text-white truncate">{d.name}</span>
                      </div>
                      <div className="text-[11px] font-mono text-slate-500 dark:text-zinc-400 truncate mt-0.5">
                        {d.host}:{d.port}
                        {model && <span className="ml-2 font-sans">{model}</span>}
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${VENDOR_BADGE[d.vendor]}`}>
                        {VENDOR_SHORT[d.vendor]}
                      </span>
                      <MenuButton items={deviceMenu(d)} label={`Menu ${d.name}`}>
                        <MoreVertical className="w-4 h-4" />
                      </MenuButton>
                    </div>
                  </div>

                  {d.last?.error ? (
                    <div className="text-[11px] text-rose-600 dark:text-rose-400 line-clamp-2" title={d.last.error}>
                      {ok ? '' : 'Offline / gagal SNMP: '}
                      {d.last.error}
                    </div>
                  ) : t ? (
                    <div className="grid grid-cols-4 gap-2 text-center">
                      {[
                        {
                          label: 'ONU',
                          v: t.total,
                          cls: 'text-slate-800 dark:text-zinc-100',
                        },
                        {
                          label: 'Offline',
                          v: t.offline,
                          cls: t.offline ? 'text-slate-700 dark:text-zinc-200' : 'text-slate-400',
                        },
                        {
                          label: 'LOS',
                          v: t.los,
                          cls: t.los ? 'text-rose-600 dark:text-rose-400' : 'text-slate-400',
                        },
                        {
                          label: 'Dying Gasp',
                          v: t.dyinggasp,
                          cls: t.dyinggasp ? 'text-orange-600 dark:text-orange-400' : 'text-slate-400',
                        },
                      ].map((x) => (
                        <div key={x.label} className="rounded-lg bg-slate-50 dark:bg-zinc-800/60 py-1.5">
                          <div className={`text-lg font-bold tabular-nums ${x.cls}`}>{x.v}</div>
                          <div className="text-[10px] text-slate-500 dark:text-zinc-400">{x.label}</div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="text-[11px] text-slate-400 dark:text-zinc-500">
                      Belum disinkronkan — klik Sync atau Buka.
                    </div>
                  )}

                  <div className="flex items-center justify-between gap-2 text-[10px] text-slate-500 dark:text-zinc-400">
                    <span className="flex items-center gap-1">
                      <Clock className="w-3 h-3" /> {d.last ? `sinkron ${fmtAgo(d.last.at)}` : '-'}
                    </span>
                    {d.last?.uptimeSec != null && <span>uptime {fmtUptime(d.last.uptimeSec)}</span>}
                  </div>

                  <div className="flex flex-wrap gap-2">
                    <button onClick={() => openOlt(d.id, 'onu')} className={btnPrimaryCls}>
                      <FolderOpen className="w-3.5 h-3.5" /> Buka
                    </button>
                    <button onClick={() => openOlt(d.id, 'ports')} className={btnCls}>
                      <Network className="w-3.5 h-3.5" /> Port
                    </button>
                    <button onClick={() => syncDevice(d)} disabled={!!syncing[d.id]} className={btnCls}>
                      <RefreshCw className={`w-3.5 h-3.5 ${syncing[d.id] ? 'animate-spin' : ''}`} />{' '}
                      {syncing[d.id] ? 'Sinkron...' : 'Sync'}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </>
    );
  };

  /* ------------------------------ render: OLT ------------------------------ */

  const chips: Array<{
    id: Chip;
    label: string;
    n: number | undefined;
    cls?: string;
  }> = [
    { id: 'all', label: 'Semua', n: status?.totals.total },
    {
      id: 'online',
      label: 'Online',
      n: status?.totals.online,
      cls: 'text-emerald-600 dark:text-emerald-400',
    },
    { id: 'down', label: 'Offline', n: status?.totals.offline },
    {
      id: 'los',
      label: 'LOS',
      n: status?.totals.los,
      cls: 'text-rose-600 dark:text-rose-400',
    },
    {
      id: 'dyinggasp',
      label: 'Dying Gasp',
      n: status?.totals.dyinggasp,
      cls: 'text-orange-600 dark:text-orange-400',
    },
    {
      id: 'weak',
      label: `Rx < ${thresholds.weak}`,
      n: status?.totals.weak,
      cls: 'text-amber-600 dark:text-amber-400',
    },
    {
      id: 'new',
      label: 'Baru',
      n: newCount,
      cls: 'text-sky-600 dark:text-sky-400',
    },
    { id: 'missing', label: 'Hilang', n: missing.length },
  ];

  /** Satu sel tabel ONU menurut id kolom (kolom bisa dipindah pengguna, lihat useColumnOrder). */
  const renderOnuCell = (id: string, o: OnuRow, st: (typeof onuState)[string] | undefined) => {
    const base = 'px-3 py-1.5 first:pl-4';
    switch (id) {
      case 'pos':
        return (
          <td key={id} className={`${base} font-mono whitespace-nowrap text-slate-800 dark:text-zinc-100`}>
            {o.pon}:{o.onuId}
          </td>
        );
      case 'name':
        return (
          <td key={id} className={base}>
            <button
              onClick={() => setDetail({ onu: o, tab: 'info' })}
              className="block max-w-full truncate font-semibold text-left text-slate-800 dark:text-zinc-100 hover:text-sky-600 dark:hover:text-sky-400"
              title={o.name}
            >
              {o.name || '-'}
            </button>
            {o.description && (
              <div className="truncate text-[10px] text-slate-500 dark:text-zinc-400" title={o.description}>
                {o.description}
              </div>
            )}
          </td>
        );
      case 'rx':
        return (
          <td key={id} className={`${base} text-right tabular-nums ${rxClass(o.rxPower, thresholds.weak, thresholds.critical)}`}>
            {o.rxPower === null ? '-' : o.rxPower.toFixed(2)}
          </td>
        );
      case 'oltRx':
        return (
          <td
            key={id}
            className={`${base} text-right tabular-nums ${rxClass(o.oltRxPower, thresholds.weak, thresholds.critical)}`}
          >
            {o.oltRxPower === null ? '-' : o.oltRxPower.toFixed(2)}
          </td>
        );
      case 'status':
        return (
          <td key={id} className={`${base} whitespace-nowrap`}>
            <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${STATUS_STYLE[o.status]}`}>{o.statusText}</span>
            {st?.isNew && (
              <span className="ml-1 text-[10px] font-bold px-1.5 py-0.5 rounded bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300">
                baru
              </span>
            )}
          </td>
        );
      case 'uptime': {
        const u = onuUptime(o, st);
        return (
          <td
            key={id}
            className={`${base} whitespace-nowrap text-[11px] tabular-nums text-slate-600 dark:text-zinc-300`}
            title={
              u
                ? u.exact
                  ? `Online sejak ${fmtDateTime(u.since)} (${u.source === 'olt' ? 'uptime dari OLT' : 'dari pemantauan'})`
                  : `Sudah online sejak sebelum dipantau (pertama terlihat ${fmtDateTime(u.since)})`
                : undefined
            }
          >
            {fmtOnuUptime(u)}
          </td>
        );
      }
      case 'serial':
        return (
          <td key={id} className={`${base} font-mono whitespace-nowrap`}>
            {o.serial || '-'}
          </td>
        );
      case 'lastonline':
        return (
          <td
            key={id}
            className={`${base} whitespace-nowrap text-[11px] text-slate-500 dark:text-zinc-400`}
            title={o.lastDown || undefined}
          >
            {o.status === 'online' ? (
              <span className="text-emerald-600 dark:text-emerald-400">sekarang</span>
            ) : st?.lastOnline ? (
              fmtAgo(st.lastOnline)
            ) : (
              '-'
            )}
          </td>
        );
      case 'type':
        return (
          <td key={id} className={`${base} whitespace-nowrap`}>
            {o.type || '-'}
          </td>
        );
      case 'act':
        return (
          <td key={id} className="px-4 py-1 text-right whitespace-nowrap">
            <button
              onClick={() => setDetail({ onu: o, tab: 'info' })}
              className="p-1.5 rounded-lg text-slate-500 dark:text-zinc-400 hover:text-sky-600 hover:bg-slate-100 dark:hover:bg-zinc-800"
              aria-label={`Detail ${o.pon}:${o.onuId}`}
            >
              <Eye className="w-4 h-4" />
            </button>
            <MenuButton items={rowMenu(o)} label={`Menu ONU ${o.pon}:${o.onuId}`}>
              <MoreHorizontal className="w-4 h-4" />
            </MenuButton>
          </td>
        );
      default:
        return <td key={id} className={base} />;
    }
  };

  /**
   * HP, tab ONU: bar ringkas yang menempel di atas saat daftar digulir — nama OLT, pencarian, PON,
   * Refresh yang tampil, dan tombol untuk menampilkan/menyembunyikan info & fungsi lainnya.
   */
  const renderMobileOnuBar = () => {
    if (!selected) return null;
    const alert = !!statusError || !!(status?.refreshError && !status.refreshing) || !!status?.warnings.length;
    const busy = polling || !!status?.refreshing;
    return (
      <div className={`sticky top-0 z-20 -mx-3 ${mobileMore ? '' : '-mt-3'} px-3 pt-2 pb-2 space-y-1.5 bg-slate-50/95 dark:bg-zinc-950/95 backdrop-blur border-b border-slate-200 dark:border-zinc-800`}>
        <div className="flex items-center gap-1.5">
          <label className="sr-only" htmlFor="olt-monitor-select-m">
            Pilih OLT
          </label>
          <select
            id="olt-monitor-select-m"
            value={selected.id}
            onChange={(e) => selectOlt(e.target.value)}
            className="min-w-0 flex-1 font-bold text-xs text-slate-900 dark:text-white bg-white dark:bg-zinc-900 border border-slate-300 dark:border-zinc-700 rounded-lg px-2 py-1.5"
          >
            {devices.map((d) => (
              <option key={d.id} value={d.id}>
                {d.name}
              </option>
            ))}
          </select>
          {busy && <Loader2 className="w-3.5 h-3.5 shrink-0 text-sky-500 animate-spin" aria-label="Membaca SNMP" />}
          <button
            type="button"
            onClick={() => setMobileMore((v) => !v)}
            aria-expanded={mobileMore}
            className="relative shrink-0 inline-flex items-center gap-1 px-2 py-1.5 rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-[11px] font-semibold text-slate-600 dark:text-zinc-300"
          >
            {mobileMore ? <ChevronUp className="w-3.5 h-3.5" /> : <ChevronDown className="w-3.5 h-3.5" />}
            {mobileMore ? 'Sembunyikan' : 'Detail'}
            {alert && !mobileMore && (
              <span className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-amber-500 ring-2 ring-slate-50 dark:ring-zinc-950" title="Ada peringatan" />
            )}
          </button>
        </div>
        <div className="flex items-center gap-1.5">
          <div className="relative min-w-0 flex-1">
            <Search className="w-3.5 h-3.5 absolute left-2 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Cari nama, SN, posisi..."
              aria-label="Cari ONU"
              className="w-full pl-7 pr-2 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
            />
          </div>
          <select
            value={ponFilter}
            onChange={(e) => setPonFilter(e.target.value)}
            aria-label="Filter PON"
            className="shrink-0 max-w-[34%] text-xs px-1.5 py-1.5 rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
          >
            <option value="all">Semua PON</option>
            {ponOptions.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
          {chip !== 'missing' && (
            <button
              type="button"
              onClick={refreshVisible}
              disabled={rowRefreshing || !pageRows.length}
              className="shrink-0 inline-flex items-center gap-1 px-2 py-1.5 rounded-lg bg-sky-600 text-white text-[11px] font-semibold disabled:opacity-50"
              aria-label={`Refresh yang tampil (${pageRows.length} ONU)`}
              title="Baca ulang dari OLT hanya ONU yang sedang tampil"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${rowRefreshing ? 'animate-spin' : ''}`} />
              <span className="tabular-nums">{pageRows.length}</span>
            </button>
          )}
        </div>
        {/* Filter status aktif tetap terlihat walau chip disembunyikan. */}
        {!mobileMore && chip !== 'all' && (
          <div className="flex items-center gap-1.5 text-[10px] text-slate-600 dark:text-zinc-300">
            Filter status: <b>{chips.find((c) => c.id === chip)?.label ?? chip}</b>
            <button
              type="button"
              onClick={() => setChip('all')}
              className="px-1.5 rounded border border-slate-300 dark:border-zinc-700 font-semibold"
              aria-label="Hapus filter status"
            >
              ✕
            </button>
          </div>
        )}
      </div>
    );
  };

  /** Tampilan HP: satu ONU per baris — nama (boleh 2 baris) di kiri, redaman di kanan, tanpa geser ke samping. */
  const renderOnuMobileList = () => {
    const sortable = onuCols.filter((c) => c.sort);
    const sortCol = onuSort.sort?.col ?? '';
    return (
      <div>
        {mobileMore && (
        <div className="flex items-center gap-2 px-3 py-2 border-b border-slate-200 dark:border-zinc-800 text-xs">
          <label htmlFor="onu-mobile-sort" className="text-slate-500 dark:text-zinc-400 shrink-0">
            Urutkan
          </label>
          <select
            id="onu-mobile-sort"
            value={sortCol}
            onChange={(e) =>
              onuSort.set(e.target.value ? { col: e.target.value, dir: onuSort.sort?.dir ?? 'asc' } : null)
            }
            className="min-w-0 flex-1 px-2 py-1.5 rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
          >
            <option value="">Tanpa urutan</option>
            {sortable.map((c) => (
              <option key={c.id} value={c.id}>
                {typeof c.label === 'string' ? c.label : c.id}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={!onuSort.sort}
            onClick={() => onuSort.sort && onuSort.set({ ...onuSort.sort, dir: onuSort.sort.dir === 'asc' ? 'desc' : 'asc' })}
            className="shrink-0 inline-flex items-center gap-1 px-2 py-1.5 rounded-lg border border-slate-300 dark:border-zinc-700 disabled:opacity-40"
            aria-label={onuSort.sort?.dir === 'desc' ? 'Urutan turun, ketuk untuk naik' : 'Urutan naik, ketuk untuk turun'}
          >
            {onuSort.sort?.dir === 'desc' ? <ArrowDown className="w-3.5 h-3.5" /> : <ArrowUp className="w-3.5 h-3.5" />}
            {onuSort.sort?.dir === 'desc' ? 'Turun' : 'Naik'}
          </button>
        </div>
        )}
        <ul className="divide-y divide-slate-100 dark:divide-zinc-800">
          {pageRows.map((o) => {
            const st = onuState[o.key];
            return (
              <li
                key={o.key}
                className={`flex items-stretch transition-colors duration-700 ${
                  flashKeys.has(o.key) ? 'bg-emerald-50 dark:bg-emerald-950/30' : ''
                }`}
              >
                <button
                  type="button"
                  onClick={() => setDetail({ onu: o, tab: 'info' })}
                  className="min-w-0 flex-1 flex items-center gap-2 pl-3 pr-1 py-1.5 text-left active:bg-slate-50 dark:active:bg-zinc-800/60"
                >
                  <div className="min-w-0 flex-1">
                    <div className="text-xs font-semibold leading-tight text-slate-800 dark:text-zinc-100 line-clamp-2 [overflow-wrap:anywhere]">
                      {o.name || o.description || '-'}
                    </div>
                    <div className="mt-0.5 flex items-center gap-1 text-[10px] leading-tight text-slate-500 dark:text-zinc-400 min-w-0">
                      <span className="font-mono shrink-0">
                        {o.pon}:{o.onuId}
                      </span>
                      <span className={`shrink-0 text-[9px] font-bold px-1 rounded ${STATUS_STYLE[o.status]}`}>
                        {o.statusText}
                      </span>
                      {st?.isNew && (
                        <span className="shrink-0 text-[9px] font-bold px-1 rounded bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300">
                          baru
                        </span>
                      )}
                      {o.status === 'online' && onuUptime(o, st) && (
                        <span className="shrink-0 tabular-nums" title="Uptime ONU (lama online)">
                          ⏱ {fmtOnuUptime(onuUptime(o, st))}
                        </span>
                      )}
                      {o.serial && <span className="font-mono truncate">{o.serial}</span>}
                    </div>
                  </div>
                  <div className="shrink-0 text-right tabular-nums">
                    <div className={`text-xs font-bold ${rxClass(o.rxPower, thresholds.weak, thresholds.critical)}`}>
                      {o.rxPower === null ? '-' : o.rxPower.toFixed(2)}
                    </div>
                    <div className="text-[9px] leading-tight text-slate-400 dark:text-zinc-500">dBm</div>
                  </div>
                </button>
                <div className="shrink-0 flex items-center pr-1">
                  <MenuButton items={rowMenu(o)} label={`Menu ONU ${o.pon}:${o.onuId}`}>
                    <MoreHorizontal className="w-4 h-4" />
                  </MenuButton>
                </div>
              </li>
            );
          })}
          {pageRows.length === 0 && (
            <li className="px-4 py-10 text-center text-xs text-slate-500 dark:text-zinc-400">
              Tidak ada ONU yang cocok dengan filter.
            </li>
          )}
        </ul>
      </div>
    );
  };

  const renderOnuTab = () => (
    <>
      {!status && polling && (
        <div className={`${cardCls} py-16 flex flex-col items-center gap-2`}>
          <Loader2 className="w-6 h-6 text-sky-500 animate-spin" />
          <p className="text-xs text-slate-500 dark:text-zinc-400">
            Membaca data ONU via SNMP... (OLT besar / agen SNMP lambat bisa memakan waktu 1–2 menit)
          </p>
        </div>
      )}
      {status && (
        <div className={`${cardCls} overflow-hidden`}>
          {(!compactMobile || mobileMore) && (
          <div className="px-4 py-3 border-b border-slate-200 dark:border-zinc-800 space-y-2.5">
            <div className="flex flex-wrap gap-1.5" role="tablist" aria-label="Filter status ONU">
              {chips.map((c) => (
                <button
                  key={c.id}
                  role="tab"
                  aria-selected={chip === c.id}
                  onClick={() => setChip(c.id)}
                  className={`px-2.5 py-1 rounded-full text-[11px] font-semibold border transition-colors ${
                    chip === c.id
                      ? 'bg-sky-600 border-sky-600 text-white'
                      : 'border-slate-300 dark:border-zinc-700 text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800'
                  }`}
                >
                  {c.label}{' '}
                  <span className={`tabular-nums ${chip === c.id ? 'text-white' : c.cls || ''}`}>{c.n ?? '-'}</span>
                </button>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {!compactMobile && (
                <>
              <div className="relative">
                <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
                <input
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                  placeholder="Cari nama, SN/MAC, posisi..."
                  className="pl-8 pr-3 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 w-60"
                />
              </div>
              <select value={ponFilter} onChange={(e) => setPonFilter(e.target.value)} className={selectCls}>
                <option value="all">Semua PON</option>
                {ponOptions.map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
                </>
              )}
              <span className="text-[11px] text-slate-500 dark:text-zinc-400 ml-auto">
                {chip === 'missing'
                  ? `${filteredMissing.length} ONU hilang`
                  : `${filtered.length} dari ${onus.length} ONU`}
              </span>
              {chip !== 'missing' && onuOrder.changed && (
                <button
                  onClick={onuOrder.reset}
                  className="text-[11px] font-semibold text-sky-600 dark:text-sky-400 hover:underline"
                  title="Kembalikan urutan kolom ke bawaan: Posisi | Nama | Redaman | Status | Uptime | Serial | Terakhir online | Tipe"
                >
                  Urutan kolom bawaan
                </button>
              )}
              {chip !== 'missing' && !compactMobile && (
                <button
                  onClick={refreshVisible}
                  disabled={rowRefreshing || !pageRows.length}
                  className={btnCls}
                  title="Baca ulang dari OLT hanya ONU yang sedang tampil di tabel (sesuai pencarian, filter & halaman ini): status, redaman Rx/Tx, suhu, nama. Jauh lebih cepat dari Sinkron seluruh OLT."
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${rowRefreshing ? 'animate-spin' : ''}`} />
                  {rowRefreshing ? 'Membaca...' : `Refresh yang tampil (${pageRows.length})`}
                </button>
              )}
            </div>
            {actionHint && canAct && supported.length > 0 && (
              <p className="text-[11px] text-amber-700 dark:text-amber-300 flex items-center gap-1">
                <KeyRound className="w-3 h-3" /> {actionHint}
              </p>
            )}
          </div>
          )}

          {chip === 'missing' ? (
            <DataTable
              tableKey="olt_missing"
              cols={missingCols}
              sort={missingSort.sort}
              onSort={missingSort.toggle}
              fitRows={missing}
            >
              <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                {missingSort.sorted.map((m) => (
                  <tr key={m.key}>
                    <td className="px-4 py-1.5 font-mono whitespace-nowrap">
                      {m.pon}:{m.onuId}
                    </td>
                    <td className="px-3 py-1.5 font-semibold text-slate-800 dark:text-zinc-100">{m.name || '-'}</td>
                    <td className="px-3 py-1.5 font-mono">{m.serial || '-'}</td>
                    <td className="px-3 py-1.5">{STATUS_LABEL[m.lastStatus] || m.lastStatus}</td>
                    <td className="px-3 py-1.5 whitespace-nowrap">{fmtDateTime(m.lastSeen)}</td>
                    <td className="px-3 py-1.5 whitespace-nowrap">{fmtDateTime(m.lastOnline)}</td>
                    <td className="px-4 py-1.5 text-right">
                      {selected?.access === 'write' && (
                        <button
                          onClick={async () => {
                            try {
                              await api.oltMonitor.forgetMissing(openId!, m.key);
                              success('Dihapus dari catatan', `${m.pon}:${m.onuId}`);
                              pollStatus(false);
                            } catch (err: any) {
                              error('Gagal', err.message);
                            }
                          }}
                          className="text-[11px] font-semibold text-slate-500 hover:text-rose-600"
                        >
                          Lupakan
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {!filteredMissing.length && (
                  <tr>
                    <td colSpan={7} className="px-4 py-10 text-center text-slate-500 dark:text-zinc-400">
                      Tidak ada ONU yang hilang. ONU yang sebelumnya terdaftar lalu tidak muncul lagi di OLT akan tampil
                      di sini.
                    </td>
                  </tr>
                )}
              </tbody>
            </DataTable>
          ) : isMobile ? (
            renderOnuMobileList()
          ) : (
            <DataTable
              tableKey="olt_onu"
              cols={onuOrder.cols}
              sort={onuSort.sort}
              onSort={onuSort.toggle}
              onMoveCol={onuOrder.move}
              fitRows={onus}
            >
              <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                {pageRows.map((o) => {
                  const st = onuState[o.key];
                  return (
                    <tr
                      key={o.key}
                      className={`transition-colors duration-700 ${
                        flashKeys.has(o.key)
                          ? 'bg-emerald-50 dark:bg-emerald-950/30'
                          : 'hover:bg-slate-50 dark:hover:bg-zinc-800/60'
                      }`}
                    >
                      {onuOrder.cols.map((c) => renderOnuCell(c.id, o, st))}
                    </tr>
                  );
                })}
                {pageRows.length === 0 && (
                  <tr>
                    <td colSpan={onuOrder.cols.length + 1} className="px-4 py-10 text-center text-slate-500 dark:text-zinc-400">
                      Tidak ada ONU yang cocok dengan filter.
                    </td>
                  </tr>
                )}
              </tbody>
            </DataTable>
          )}
          {chip !== 'missing' && pageCount > 1 && (
            <div className="px-4 py-2 border-t border-slate-200 dark:border-zinc-800 flex items-center justify-between text-xs">
              <span className="text-slate-500">
                Halaman {page + 1} / {pageCount}
              </span>
              <div className="flex gap-1">
                <button
                  disabled={page === 0}
                  onClick={() => setPage((p) => p - 1)}
                  className="px-2.5 py-1 rounded border border-slate-300 dark:border-zinc-700 disabled:opacity-40"
                >
                  Sebelumnya
                </button>
                <button
                  disabled={page >= pageCount - 1}
                  onClick={() => setPage((p) => p + 1)}
                  className="px-2.5 py-1 rounded border border-slate-300 dark:border-zinc-700 disabled:opacity-40"
                >
                  Berikutnya
                </button>
              </div>
            </div>
          )}
        </div>
      )}
    </>
  );

  const renderEventsTab = () => (
    <div className={`${cardCls} overflow-hidden`}>
      <div className="px-4 py-2.5 border-b border-slate-200 dark:border-zinc-800 flex items-center justify-between">
        <span className="text-xs font-bold text-slate-700 dark:text-zinc-200">Kejadian status ONU terbaru</span>
        <button onClick={loadEvents} className={btnCls}>
          <RefreshCw className="w-3.5 h-3.5" /> Muat ulang
        </button>
      </div>
      {!events ? (
        <div className="py-12 flex justify-center">
          <Loader2 className="w-5 h-5 text-sky-500 animate-spin" />
        </div>
      ) : !events.length ? (
        <p className="px-4 py-10 text-center text-xs text-slate-500 dark:text-zinc-400">
          Belum ada perubahan status tercatat. Kejadian dicatat setiap polling (otomatis tiap 5 menit di server).
        </p>
      ) : (
        <DataTable
          tableKey="olt_events"
          cols={eventCols}
          sort={eventSort.sort}
          onSort={eventSort.toggle}
          maxHeight="65vh"
        >
          <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
            {eventSort.sorted.map((e, i) => {
              const row = onus.find((o) => o.key === e.key);
              return (
                <tr
                  key={i}
                  onClick={() => row && setDetail({ onu: row, tab: 'history' })}
                  className={row ? 'cursor-pointer hover:bg-slate-50 dark:hover:bg-zinc-800/60' : ''}
                >
                  <td className="px-4 py-1.5 whitespace-nowrap tabular-nums text-slate-500 dark:text-zinc-400">
                    {fmtDateTime(e.ts)}
                  </td>
                  <td className="px-3 py-1.5 font-mono whitespace-nowrap">{e.pon ? `${e.pon}:${e.onuId}` : e.key}</td>
                  <td className="px-3 py-1.5 font-semibold text-slate-800 dark:text-zinc-100">{e.name || '-'}</td>
                  <td className="px-3 py-1.5 whitespace-nowrap">
                    <span
                      className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${STATUS_STYLE[e.from as keyof typeof STATUS_STYLE] || STATUS_STYLE.unknown}`}
                    >
                      {STATUS_LABEL[e.from] || e.from}
                    </span>
                    <span className="mx-1 text-slate-400">→</span>
                    <span
                      className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${STATUS_STYLE[e.to as keyof typeof STATUS_STYLE] || STATUS_STYLE.unknown}`}
                    >
                      {STATUS_LABEL[e.to] || e.to}
                    </span>
                  </td>
                  <td className="px-4 py-1.5 text-slate-500 dark:text-zinc-400">{e.detail || '-'}</td>
                </tr>
              );
            })}
          </tbody>
        </DataTable>
      )}
    </div>
  );

  const renderUnregTab = () => {
    const regSet = new Set((unreg?.registeredSerials || []).map((x) => x.toUpperCase()));
    const needle = q.trim();
    const rows = unregSort.sorted;
    // Registrasi lewat SNMP: hanya ZTE C3xx (tabel zxGponUnCfgSnOntInfoTable) dan hak "Lihat & aksi".
    const canRegister = selected?.vendor === 'zte' && selected?.access === 'write' && (unreg?.source || '').includes('C3xx');
    return (
      <div className={`${cardCls} overflow-hidden`}>
        <div className="px-4 py-3 border-b border-slate-200 dark:border-zinc-800 flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              value={q}
              onChange={(e) => setQ(e.target.value)}
              placeholder="Cari SN/MAC, PON, tipe..."
              className="pl-8 pr-3 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 w-60"
            />
          </div>
          <span className="text-[11px] text-slate-500 dark:text-zinc-400">
            {unreg ? `${rows.length} ONU belum teregister` : ''}
            {unreg?.readAt && <> · dibaca {fmtTime(unreg.readAt)}</>}
          </span>
          <div className="ml-auto flex gap-2">
            {onOpenActivation && (
              <button
                onClick={onOpenActivation}
                className={btnCls}
                title="Buka menu Aktivasi OLT untuk mendaftarkan ONU"
              >
                <PlugZap className="w-3.5 h-3.5" /> Aktivasi OLT
              </button>
            )}
            <button onClick={() => loadUnreg(true)} disabled={unregLoading} className={btnCls}>
              <RefreshCw className={`w-3.5 h-3.5 ${unregLoading ? 'animate-spin' : ''}`} />{' '}
              {unregLoading ? 'Membaca...' : 'Muat ulang'}
            </button>
          </div>
        </div>
        {unregError && (
          <div className="m-4 p-3 rounded-lg bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300 flex gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" /> {unregError}
          </div>
        )}
        {!unreg && !unregError ? (
          <div className="py-12 flex flex-col items-center gap-2">
            <Loader2 className="w-5 h-5 text-sky-500 animate-spin" />
            <p className="text-xs text-slate-500 dark:text-zinc-400">Membaca tabel autofind / unconfigured ONU...</p>
          </div>
        ) : unreg && !unreg.supported ? (
          <p className="px-4 py-10 text-center text-xs text-amber-700 dark:text-amber-300">{unreg.warnings[0]}</p>
        ) : unreg ? (
          <div>
            <DataTable tableKey="olt_unreg" cols={unregCols} sort={unregSort.sort} onSort={unregSort.toggle}>
              <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
                {rows.map((o) => (
                  <tr key={o.key} className="hover:bg-slate-50 dark:hover:bg-zinc-800/60">
                    <td className="px-4 py-1.5 font-mono whitespace-nowrap text-slate-800 dark:text-zinc-100">
                      {o.pon}
                    </td>
                    <td className="px-3 py-1.5 font-mono font-semibold whitespace-nowrap text-slate-800 dark:text-zinc-100">
                      {o.serial || '-'}
                      {regSet.has(o.serial.toUpperCase()) && (
                        <span
                          className="ml-1.5 font-sans text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 dark:bg-zinc-800 dark:text-zinc-300"
                          title="SN ini sudah ada di daftar ONU terdaftar — entri autofind lama di OLT"
                        >
                          sudah terdaftar
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-1.5 whitespace-nowrap">{o.type || '-'}</td>
                    <td className="px-3 py-1.5 font-mono">{o.loid || '-'}</td>
                    <td className="px-3 py-1.5 whitespace-nowrap">{o.version || '-'}</td>
                    <td className="px-3 py-1.5 whitespace-nowrap tabular-nums">{o.foundAt || '-'}</td>
                    <td className="px-3 py-1.5 text-slate-500 dark:text-zinc-400">{o.info || '-'}</td>
                    <td className="px-4 py-1 text-right whitespace-nowrap">
                      {canRegister && o.serial && !regSet.has(o.serial.toUpperCase()) && (
                        <button
                          onClick={() => setRegOnu(o)}
                          className="mr-1 inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-[11px] font-semibold"
                          title="Daftarkan ONU ini ke OLT lewat SNMP (ONU, T-CONT, GEM, service-port, WAN)"
                        >
                          <PlugZap className="w-3.5 h-3.5" /> Daftarkan
                        </button>
                      )}
                      {o.serial && (
                        <button
                          onClick={() =>
                            copyToClipboard(o.serial).then((ok) =>
                              ok ? success('Disalin', o.serial) : error('Gagal menyalin')
                            )
                          }
                          className="p-1.5 rounded-lg text-slate-500 dark:text-zinc-400 hover:text-sky-600 hover:bg-slate-100 dark:hover:bg-zinc-800"
                          aria-label={`Salin ${o.serial}`}
                          title="Salin SN/MAC"
                        >
                          <Copy className="w-4 h-4" />
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
                {!rows.length && (
                  <tr>
                    <td colSpan={8} className="px-4 py-10 text-center text-slate-500 dark:text-zinc-400">
                      {needle
                        ? 'Tidak ada yang cocok dengan pencarian.'
                        : 'Tidak ada ONU belum teregister. ONU baru yang dicolok ke port PON (autofind) akan tampil di sini.'}
                    </td>
                  </tr>
                )}
              </tbody>
            </DataTable>
            <p className="px-4 py-2 border-t border-slate-200 dark:border-zinc-800 text-[10px] text-slate-400 dark:text-zinc-500">
              Sumber: {unreg.source}
              {unreg.warnings.length > 0 && <> · {unreg.warnings.join(' · ')}</>}
            </p>
          </div>
        ) : null}
      </div>
    );
  };

  const renderOlt = () => {
    if (!selected) {
      return (
        <div className="flex justify-center py-16">
          <Loader2 className="w-6 h-6 text-sky-500 animate-spin" />
        </div>
      );
    }
    const pageMenu: MenuItem[] = [
      {
        label: 'Ekspor CSV',
        icon: <Download className="w-3.5 h-3.5" />,
        onClick: exportCsv,
        disabled: !status,
      },
      {
        label: 'Diagnosa SNMP',
        icon: <Stethoscope className="w-3.5 h-3.5" />,
        onClick: () => runDiagnose(selected),
      },
      ...(canEdit
        ? [
            {
              label: 'Edit OLT',
              icon: <Edit2 className="w-3.5 h-3.5" />,
              onClick: () => openEdit(selected),
            },
          ]
        : []),
    ];
    return (
      <>
        {compactMobile && renderMobileOnuBar()}
        {(!compactMobile || mobileMore) && (
        <div className={`${cardCls} p-4`}>
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="min-w-0 flex items-start gap-2">
              <div className="min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  {!compactMobile && (
                    <>
                      <label className="sr-only" htmlFor="olt-monitor-select">
                        Pilih OLT
                      </label>
                      <select
                        id="olt-monitor-select"
                        value={selected.id}
                        onChange={(e) => selectOlt(e.target.value)}
                        className="max-w-[260px] font-bold text-sm text-slate-900 dark:text-white bg-white dark:bg-zinc-900 border border-slate-300 dark:border-zinc-700 rounded-lg px-2 py-1"
                      >
                        {devices.map((d) => (
                          <option key={d.id} value={d.id}>
                            {d.name}
                          </option>
                        ))}
                      </select>
                    </>
                  )}
                  <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${VENDOR_BADGE[selected.vendor]}`}>
                    {selected.vendorLabel}
                  </span>
                  {selected.access === 'read' && (
                    <span
                      className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 dark:bg-zinc-800 dark:text-zinc-300"
                      title="Akun Anda hanya punya hak lihat untuk OLT ini (tanpa aksi ONU / port)."
                    >
                      Hanya lihat
                    </span>
                  )}
                  {selected.access === 'reboot' && (
                    <span
                      className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-violet-100 text-violet-700 dark:bg-violet-900/40 dark:text-violet-300"
                      title="Akun Anda punya hak lihat & reboot ONU untuk OLT ini (tanpa ubah nama/nonaktif/hapus ONU dan aksi port)."
                    >
                      Lihat & reboot ONU
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-slate-500 dark:text-zinc-400 mt-1 flex flex-wrap gap-x-4 gap-y-0.5">
                  <span className="font-mono">
                    {selected.host}:{selected.port}
                  </span>
                  <span>
                    sysName: <b className="text-slate-700 dark:text-zinc-200">{status?.system.sysName || '-'}</b>
                  </span>
                  <span>
                    Uptime:{' '}
                    <b className="text-slate-700 dark:text-zinc-200">{fmtUptime(status?.system.uptimeSec ?? null)}</b>
                  </span>
                  <span className="flex items-center gap-1">
                    <Clock className="w-3 h-3" /> {fmtTime(status?.polledAt)}
                    {status && (
                      <span className="text-slate-400">
                        ({(status.durationMs / 1000).toFixed(1)}s{status.cached ? ', cache' : ''})
                      </span>
                    )}
                  </span>
                  {status?.refreshing && (
                    <span className="flex items-center gap-1 text-sky-600 dark:text-sky-400">
                      <Loader2 className="w-3 h-3 animate-spin" /> memperbarui di latar...
                    </span>
                  )}
                  {status && status.optical === false && status.opticalAt && (
                    <span title="Polling ringan: status dibaca baru, redaman (Rx/Tx/suhu) dari pembacaan optik terakhir. Klik Sinkron untuk membaca semuanya.">
                      redaman {fmtAgo(status.opticalAt)}
                    </span>
                  )}
                  {status && status.optical === false && !status.opticalAt && (
                    <span className="flex items-center gap-1 text-amber-600 dark:text-amber-400">
                      <Loader2 className="w-3 h-3 animate-spin" /> redaman (Rx/Tx) sedang dibaca...
                    </span>
                  )}
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {selected.vendor === 'zte' && tab === 'onu' && (
                <select
                  value={phaseBase}
                  onChange={(e) => setPhaseBase(e.target.value as 'auto' | '0' | '1')}
                  className={selectCls}
                  title="Nilai status ONU ZTE berbeda antar firmware. Ubah bila status online/offline tampak tertukar."
                >
                  <option value="auto">Status ZTE: auto</option>
                  <option value="0">Status ZTE: mulai 0 (MIB)</option>
                  <option value="1">Status ZTE: mulai 1</option>
                </select>
              )}
              <label className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-zinc-300 select-none">
                <input type="checkbox" checked={autoRefresh} onChange={(e) => setAutoRefresh(e.target.checked)} />
                Auto {AUTO_REFRESH_SEC}s
              </label>
              <button
                onClick={() => pollStatus(true)}
                disabled={polling || !!status?.refreshing}
                className={btnCls}
                title="Baca ulang semua data dari OLT, termasuk redaman"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${polling || status?.refreshing ? 'animate-spin' : ''}`} />
                {polling || status?.refreshing ? 'Membaca SNMP...' : 'Sinkron'}
              </button>
              <MenuButton items={pageMenu} label="Menu OLT" className={btnCls}>
                <MoreHorizontal className="w-3.5 h-3.5" />
              </MenuButton>
            </div>
          </div>

          {status?.refreshError && !status.refreshing && (
            <div className="mt-3 p-2.5 rounded-lg bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-900 text-xs text-amber-800 dark:text-amber-300 flex gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>
                Pembacaan terbaru gagal: {status.refreshError} — menampilkan data {fmtDateTime(status.polledAt)}.
              </span>
            </div>
          )}
          {statusError && (
            <div className="mt-3 p-3 rounded-lg bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300 flex gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" />
              <span>{statusError}</span>
            </div>
          )}
          {status && status.warnings.length > 0 && (
            <details className="mt-3 text-xs text-amber-700 dark:text-amber-300">
              <summary className="cursor-pointer">{status.warnings.length} peringatan saat membaca SNMP</summary>
              <ul className="mt-1 ml-4 list-disc space-y-0.5">
                {status.warnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            </details>
          )}
        </div>
        )}

        {tab === 'onu' && renderOnuTab()}
        {(tab === 'ports' || tab === 'info') && (
          <OltPortsPanel
            key={`${selected.id}-${tab}`}
            deviceId={selected.id}
            mode={tab}
            thresholds={thresholds}
            canAct={selected.access === 'write'}
            hasWrite={!!selected.hasWriteCommunity}
            onSelectPon={(pon) => {
              setPonFilter(pon);
              setChip('all');
              setTab('onu');
            }}
          />
        )}
        {tab === 'vlan' && <VlanPanel key={selected.id} deviceId={selected.id} deviceName={selected.name} />}
        {tab === 'events' && renderEventsTab()}
        {tab === 'unreg' && renderUnregTab()}
        {regOnu && selected && (
          <RegisterOnuModal
            deviceId={selected.id}
            deviceName={selected.name}
            onu={regOnu}
            onClose={() => setRegOnu(null)}
            onDone={() => loadUnreg(true)}
          />
        )}
      </>
    );
  };

  /* ------------------------------ render ------------------------------ */

  const pa = pendingAction;
  return (
    <div className={compactMobile ? 'space-y-3' : 'space-y-5'}>
      {(!compactMobile || mobileMore) && (
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h1 className="text-xl font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <Gauge className="w-5 h-5 text-sky-500" /> Monitoring OLT
            {!isHome && (
              <span className="text-slate-400 dark:text-zinc-500 font-semibold">
                · {OLT_MONITOR_SECTIONS.find((x) => x.id === section)?.label}
              </span>
            )}
          </h1>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
            Status ONU, redaman, riwayat &amp; aksi ONU via SNMP — ZTE C3xx, ZTE C6xx, C-Data, VSOL
          </p>
        </div>
        {canEdit && isHome && (
          <button
            onClick={openCreate}
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold"
          >
            <Plus className="w-4 h-4" /> Tambah OLT
          </button>
        )}
      </div>
      )}

      {isHome ? (
        renderHome()
      ) : !listLoading && !devices.length ? (
        <div className={`${cardCls} p-10 text-center text-sm text-slate-500 dark:text-zinc-400`}>
          Belum ada OLT. Tambahkan OLT lewat sub-menu{' '}
          <button className="font-semibold text-sky-600 hover:underline" onClick={() => onSectionChange('home')}>
            Daftar OLT
          </button>
          .
        </div>
      ) : (
        renderOlt()
      )}

      {/* Detail ONU */}
      {selected && (
        <OnuDetailModal
          deviceId={selected.id}
          onu={detail?.onu || null}
          state={detail ? onuState[detail.onu.key] : undefined}
          thresholds={thresholds}
          actions={availableForUser}
          canAct={canAct}
          actionHint={canAct && supported.length ? actionHint : ''}
          historyDays={status?.historyDays || 90}
          initialTab={detail?.tab}
          configAccess={
            selected.vendor === 'zte' && (!selected.last?.driver || selected.last.driver === 'zte')
              ? selected.access === 'write'
                ? 'write'
                : 'read'
              : 'none'
          }
          onClose={() => setDetail(null)}
          onAction={requestAction}
        />
      )}

      {/* Konfirmasi aksi ONU (selain ubah nama) */}
      <ConfirmDialog
        isOpen={!!pa && pa.action !== 'rename'}
        onClose={() => !acting && setPendingAction(null)}
        onConfirm={runAction}
        title={pa ? `${ACTION_TEXT[pa.action].label} ONU` : ''}
        itemName={pa ? `${pa.onu.pon}:${pa.onu.onuId} ${pa.onu.name || pa.onu.serial}` : ''}
        description={pa ? ACTION_TEXT[pa.action].confirm : ''}
        confirmLabel={pa ? ACTION_TEXT[pa.action].label : ''}
        isDestructive={!!pa && ACTION_TEXT[pa.action].destructive}
        loading={acting}
      />

      {/* Ubah nama ONU */}
      <Modal
        isOpen={!!pa && pa.action === 'rename'}
        onClose={() => !acting && setPendingAction(null)}
        title="Ubah nama ONU"
        subtitle={pa ? `${pa.onu.pon}:${pa.onu.onuId} · ${pa.onu.serial}` : ''}
        maxWidth="md"
      >
        <form
          onSubmit={(e) => {
            e.preventDefault();
            runAction();
          }}
          className="space-y-3"
        >
          <label className="block">
            <span className="text-xs font-semibold text-slate-700 dark:text-zinc-300">Nama baru</span>
            <input
              className={inputCls}
              value={renameTo}
              onChange={(e) => setRenameTo(e.target.value)}
              maxLength={64}
              pattern="[A-Za-z0-9_.\-]{1,64}"
              title="Huruf, angka, titik, garis bawah, atau tanda minus (tanpa spasi)"
              autoFocus
              required
            />
            <span className="text-[11px] text-slate-500 dark:text-zinc-400">
              Tanpa spasi; huruf, angka, titik, _ dan -. Maks. 64 karakter.
            </span>
          </label>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              onClick={() => setPendingAction(null)}
              disabled={acting}
              className="px-3 py-2 rounded-lg text-xs font-semibold text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800"
            >
              Batal
            </button>
            <button type="submit" disabled={acting || !renameTo.trim()} className={`${btnPrimaryCls} py-2`}>
              {acting && <Loader2 className="w-3.5 h-3.5 animate-spin" />} Simpan ke OLT
            </button>
          </div>
        </form>
      </Modal>

      {/* Form tambah / ubah OLT */}
      <Modal
        isOpen={formOpen}
        onClose={() => !saving && setFormOpen(false)}
        title={editing ? 'Ubah OLT Monitoring' : 'Tambah OLT Monitoring'}
        subtitle="SNMP v1 / v2c. Pastikan IP server aplikasi diizinkan di ACL SNMP OLT."
        maxWidth="lg"
      >
        <form onSubmit={submitForm} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <label className="block sm:col-span-2">
              <span className="text-xs font-semibold text-slate-700 dark:text-zinc-300">Nama OLT</span>
              <input
                className={inputCls}
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="mis. OLT ZTE Pusat"
                maxLength={128}
                required
              />
            </label>
            <label className="block sm:col-span-2">
              <span className="text-xs font-semibold text-slate-700 dark:text-zinc-300">Vendor / Model</span>
              <select
                className={inputCls}
                value={form.vendor}
                onChange={(e) => setForm({ ...form, vendor: e.target.value as OltVendor })}
              >
                {(Object.entries(list?.vendors || {}) as Array<[OltVendor, string]>).map(([id, label]) => (
                  <option key={id} value={id}>
                    {label}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className="text-xs font-semibold text-slate-700 dark:text-zinc-300">IP / Host</span>
              <input
                className={inputCls}
                value={form.host}
                onChange={(e) => setForm({ ...form, host: e.target.value })}
                placeholder="10.10.10.2"
                required
              />
            </label>
            <div className="grid grid-cols-2 gap-2">
              <label className="block">
                <span className="text-xs font-semibold text-slate-700 dark:text-zinc-300">Port UDP</span>
                <input
                  className={inputCls}
                  type="number"
                  min={1}
                  max={65535}
                  value={form.port}
                  onChange={(e) => setForm({ ...form, port: e.target.value })}
                />
              </label>
              <label className="block">
                <span className="text-xs font-semibold text-slate-700 dark:text-zinc-300">Versi</span>
                <select
                  className={inputCls}
                  value={form.version}
                  onChange={(e) => setForm({ ...form, version: e.target.value as '1' | '2c' })}
                >
                  <option value="2c">v2c</option>
                  <option value="1">v1</option>
                </select>
              </label>
            </div>
            <label className="block sm:col-span-2">
              <span className="text-xs font-semibold text-slate-700 dark:text-zinc-300">
                Community SNMP baca (read-only)
              </span>
              <input
                className={inputCls}
                type="password"
                autoComplete="new-password"
                value={form.community}
                onChange={(e) => setForm({ ...form, community: e.target.value })}
                placeholder={editing ? 'Kosongkan untuk tetap memakai community tersimpan' : 'public'}
                required={!editing}
                maxLength={128}
              />
            </label>
            <label className="block sm:col-span-2">
              <span className="text-xs font-semibold text-slate-700 dark:text-zinc-300">
                Community SNMP tulis (read-write){' '}
                <span className="font-normal text-slate-500">— opsional, untuk aksi ONU</span>
              </span>
              <input
                className={inputCls}
                type="password"
                autoComplete="new-password"
                value={form.writeCommunity}
                onChange={(e) =>
                  setForm({
                    ...form,
                    writeCommunity: e.target.value,
                    clearWriteCommunity: false,
                  })
                }
                placeholder={
                  editing?.hasWriteCommunity
                    ? 'Tersimpan — kosongkan untuk tetap memakai'
                    : 'Kosong = hanya monitoring (reboot/hapus ONU nonaktif)'
                }
                maxLength={128}
              />
              {editing?.hasWriteCommunity && (
                <label className="mt-1 flex items-center gap-1.5 text-[11px] text-slate-600 dark:text-zinc-300">
                  <input
                    type="checkbox"
                    checked={!!form.clearWriteCommunity}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        clearWriteCommunity: e.target.checked,
                        writeCommunity: '',
                      })
                    }
                  />
                  Hapus community tulis (matikan aksi ONU)
                </label>
              )}
            </label>
            <label className="block sm:col-span-2">
              <span className="text-xs font-semibold text-slate-700 dark:text-zinc-300">Catatan (opsional)</span>
              <input
                className={inputCls}
                value={form.notes}
                onChange={(e) => setForm({ ...form, notes: e.target.value })}
                maxLength={255}
              />
            </label>
          </div>

          {testResult && (
            <div
              className={`p-2.5 rounded-lg text-xs border ${
                testResult.ok
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-700 dark:bg-emerald-950/30 dark:border-emerald-900 dark:text-emerald-300'
                  : 'bg-rose-50 border-rose-200 text-rose-700 dark:bg-rose-950/30 dark:border-rose-900 dark:text-rose-300'
              }`}
            >
              {testResult.message}
            </div>
          )}

          <div className="flex items-center justify-between gap-2 pt-2">
            <button type="button" onClick={runTest} disabled={testing || !form.host} className={`${btnCls} py-2`}>
              {testing ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <PlugZap className="w-3.5 h-3.5" />}
              Tes SNMP
            </button>
            <div className="flex gap-2">
              <button
                type="button"
                onClick={() => setFormOpen(false)}
                disabled={saving}
                className="px-3 py-2 rounded-lg text-xs font-semibold text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800"
              >
                Batal
              </button>
              <button type="submit" disabled={saving} className={`${btnPrimaryCls} px-4 py-2`}>
                {saving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                Simpan
              </button>
            </div>
          </div>
        </form>
      </Modal>

      <Modal
        isOpen={diagOpen}
        onClose={() => setDiagOpen(false)}
        title="Diagnosa SNMP"
        subtitle="OID tabel ONU yang dicoba dan isi awal pohon MIB tiap vendor pada OLT ini"
        maxWidth="4xl"
      >
        {diagLoading || !diag ? (
          <div className="py-12 flex flex-col items-center gap-2">
            <Loader2 className="w-6 h-6 text-sky-500 animate-spin" />
            <p className="text-xs text-slate-500 dark:text-zinc-400">
              Memeriksa &amp; memindai OID di OLT... (bisa hingga 1–2 menit)
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            <div className="text-xs text-slate-700 dark:text-zinc-200 space-y-0.5">
              <div>
                sysObjectID: <b className="font-mono">{diag.sysObjectID || '-'}</b>
              </div>
              <div className="font-mono text-[11px] text-slate-500 dark:text-zinc-400 break-all">{diag.sysDescr}</div>
            </div>
            <div className="space-y-1.5">
              {diag.probes.map((p) => (
                <div key={p.oid} className="text-xs">
                  <span
                    className={`inline-block w-16 text-center text-[10px] font-bold px-1.5 py-0.5 rounded mr-2 ${
                      p.error ? STATUS_STYLE.los : p.rows ? STATUS_STYLE.online : STATUS_STYLE.offline
                    }`}
                  >
                    {p.error ? 'ERROR' : p.rows ? 'ADA' : 'KOSONG'}
                  </span>
                  <span className="font-semibold">{p.label}</span>{' '}
                  <span className="font-mono text-[10px] text-slate-500">{p.oid}</span>
                  {p.error && <div className="ml-[4.5rem] text-rose-600 dark:text-rose-400">{p.error}</div>}
                </div>
              ))}
            </div>
            <pre className="text-[10px] leading-relaxed font-mono bg-slate-50 dark:bg-zinc-950 border border-slate-200 dark:border-zinc-800 rounded-lg p-3 max-h-80 overflow-auto whitespace-pre-wrap break-all">
              {diagText(diag)}
            </pre>
            <div className="flex justify-between items-center gap-2">
              <p className="text-[11px] text-slate-500 dark:text-zinc-400">
                Bila semua tabel KOSONG, salin hasil ini (berisi sysObjectID &amp; OID yang dijawab OLT) untuk
                menentukan MIB yang cocok.
              </p>
              <button
                onClick={() => {
                  copyToClipboard(diagText(diag)).then((ok) =>
                    ok ? success('Disalin', 'Hasil diagnosa disalin ke clipboard') : error('Gagal menyalin')
                  );
                }}
                className={`${btnCls} shrink-0`}
              >
                <Copy className="w-3.5 h-3.5" /> Salin
              </button>
            </div>
          </div>
        )}
      </Modal>

      <ConfirmDialog
        isOpen={!!toDelete}
        onClose={() => !deleting && setToDelete(null)}
        onConfirm={confirmDelete}
        title="Hapus OLT Monitoring"
        itemName={toDelete?.name || ''}
        description="OLT ini dan seluruh riwayat redaman/status ONU-nya akan dihapus dari monitoring. Konfigurasi di perangkat OLT tidak berubah."
        confirmLabel="Hapus"
        isDestructive
        loading={deleting}
      />
    </div>
  );
};
