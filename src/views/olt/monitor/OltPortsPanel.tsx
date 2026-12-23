import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Loader2,
  RefreshCw,
  AlertTriangle,
  Cpu,
  MemoryStick,
  Clock,
  Server,
  MapPin,
  MoreVertical,
  Eye,
  Users,
  Power,
  PowerOff,
} from 'lucide-react';
import { api } from '../../../api/client.ts';
import { Modal } from '../../../components/common/Modal.tsx';
import { useToast } from '../../../components/common/Toast.tsx';
import type { PortRow, PortsResponse } from '../monitorTypes.ts';
import { btnCls, cardCls, fmtBps, fmtTime, fmtUptime, ponSortKey, rxClass } from './shared.ts';
import { DataTable, useSortedRows, Col } from './DataTable.tsx';
import { MenuButton, MenuItem } from './MenuButton.tsx';
import { PortDetailModal } from './PortDetailModal.tsx';

const operCls = (s: PortRow['oper']) =>
  s === 'up'
    ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300'
    : s === 'down'
      ? 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300'
      : 'bg-slate-100 text-slate-500 dark:bg-zinc-800 dark:text-zinc-400';

const REFRESH_SEC = 60;

/** Tab "Port" & "Info OLT": status port PON/uplink + traffic, dan informasi perangkat. */
export const OltPortsPanel: React.FC<{
  deviceId: string;
  mode: 'ports' | 'info';
  thresholds: { weak: number; critical: number };
  onSelectPon: (pon: string) => void;
  /** Hak "Pengaturan OLT" (aksi port). */
  canAct?: boolean;
  /** Community SNMP tulis sudah diisi. */
  hasWrite?: boolean;
}> = ({ deviceId, mode, thresholds, onSelectPon, canAct = false, hasWrite = false }) => {
  const { success, error } = useToast();
  const [data, setData] = useState<PortsResponse | null>(null);
  const [detail, setDetail] = useState<PortRow | null>(null);
  const [pending, setPending] = useState<{ port: PortRow; action: 'enable' | 'disable' } | null>(null);
  const [acting, setActing] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const token = useRef(0);

  const load = useCallback(async () => {
    const t = ++token.current;
    setLoading(true);
    try {
      const r = await api.oltMonitor.ports(deviceId);
      if (t !== token.current) return;
      setData(r.data);
      setErr(null);
    } catch (e: any) {
      if (t === token.current) setErr(e.message);
    } finally {
      if (t === token.current) setLoading(false);
    }
  }, [deviceId]);

  useEffect(() => {
    setData(null);
    load();
    const iv = window.setInterval(() => document.visibilityState === 'visible' && load(), REFRESH_SEC * 1000);
    return () => window.clearInterval(iv);
  }, [load]);

  // Kolom tabel (urut dengan klik judul, lebar bisa ditarik). Hook di sini: sebelum return awal.
  const allPons = useMemo(() => (data?.ports || []).filter((p) => p.kind === 'pon'), [data]);
  const allUplinks = useMemo(() => (data?.ports || []).filter((p) => p.kind === 'uplink'), [data]);
  const ponCols = useMemo<Col<PortRow>[]>(
    () => [
      { id: 'name', label: 'Port', width: 180, sort: (p) => ponSortKey(p.name) },
      { id: 'status', label: 'Status', width: 90, sort: (p) => (p.admin === 'down' ? 'nonaktif' : p.oper) },
      { id: 'onu', label: 'ONU online / total', width: 130, align: 'right', sort: (p) => p.onu?.online ?? null },
      { id: 'los', label: 'LOS', width: 70, align: 'right', sort: (p) => p.onu?.los ?? null },
      { id: 'dg', label: 'Dying Gasp', width: 95, align: 'right', sort: (p) => p.onu?.dyinggasp ?? null },
      { id: 'avgRx', label: 'Rata-rata Rx', width: 110, align: 'right', sort: (p) => p.onu?.avgRx ?? null },
      { id: 'weak', label: 'Rx lemah', width: 85, align: 'right', sort: (p) => p.onu?.weak ?? null },
      { id: 'in', label: 'Traffic masuk', width: 115, align: 'right', sort: (p) => p.inBps },
      { id: 'out', label: 'Traffic keluar', width: 115, align: 'right', sort: (p) => p.outBps },
      { id: 'act', label: '', width: 44 },
    ],
    []
  );
  const uplinkCols = useMemo<Col<PortRow>[]>(
    () => [
      { id: 'name', label: 'Port', width: 200, sort: (p) => ponSortKey(p.name) },
      { id: 'status', label: 'Status', width: 90, sort: (p) => (p.admin === 'down' ? 'nonaktif' : p.oper) },
      { id: 'speed', label: 'Kecepatan', width: 100, align: 'right', sort: (p) => p.speedMbps },
      { id: 'in', label: 'Traffic masuk', width: 120, align: 'right', sort: (p) => p.inBps },
      { id: 'out', label: 'Traffic keluar', width: 120, align: 'right', sort: (p) => p.outBps },
      { id: 'act', label: '', width: 44 },
    ],
    []
  );
  const ponSort = useSortedRows(allPons, ponCols, 'olt_ports_pon', { col: 'name', dir: 'asc' });
  const uplinkSort = useSortedRows(allUplinks, uplinkCols, 'olt_ports_uplink', { col: 'name', dir: 'asc' });

  // Aktif/nonaktif hanya untuk port PON; uplink tidak (risiko memutus akses manajemen OLT).
  const toggleHint = !canAct
    ? ''
    : !hasWrite
      ? 'Isi "Community SNMP tulis (read-write)" di Edit OLT untuk mengaktifkan/menonaktifkan port.'
      : '';
  const toggleFor = (p: PortRow) =>
    canAct && p.kind === 'pon' && (p.ifIndex > 0 || /pon/i.test(p.name))
      ? { enabled: hasWrite, hint: toggleHint }
      : null;

  const runToggle = async () => {
    if (!pending) return;
    setActing(true);
    try {
      const r = await api.oltMonitor.portAction(deviceId, {
        ifIndex: pending.port.ifIndex,
        name: pending.port.name,
        action: pending.action,
      });
      success(pending.action === 'enable' ? 'Port diaktifkan' : 'Port dinonaktifkan', r.data.message);
      setPending(null);
      // Beri waktu OLT menerapkan perubahan sebelum dibaca ulang.
      window.setTimeout(load, 3000);
    } catch (e: any) {
      error('Perintah port gagal', e.message);
    } finally {
      setActing(false);
    }
  };

  const rowMenu = (p: PortRow): MenuItem[] => {
    const t = toggleFor(p);
    const items: MenuItem[] = [
      { label: 'Detail port', icon: <Eye className="w-3.5 h-3.5" />, onClick: () => setDetail(p) },
    ];
    if (p.onu)
      items.push({
        label: 'Lihat ONU',
        icon: <Users className="w-3.5 h-3.5" />,
        onClick: () => onSelectPon(p.onu!.pon),
      });
    if (t) {
      items.push({ label: '', divider: true });
      items.push({
        label: 'Aktifkan port',
        icon: <Power className="w-3.5 h-3.5" />,
        disabled: !t.enabled || p.admin === 'up',
        hint: !t.enabled ? t.hint : p.admin === 'up' ? 'Port sudah aktif' : undefined,
        onClick: () => setPending({ port: p, action: 'enable' }),
      });
      items.push({
        label: 'Nonaktifkan port',
        icon: <PowerOff className="w-3.5 h-3.5" />,
        danger: true,
        disabled: !t.enabled || p.admin === 'down',
        hint: !t.enabled ? t.hint : p.admin === 'down' ? 'Port sudah nonaktif' : undefined,
        onClick: () => setPending({ port: p, action: 'disable' }),
      });
    }
    return items;
  };

  const overlays = (
    <>
      <PortDetailModal
        deviceId={deviceId}
        port={detail}
        thresholds={thresholds}
        toggle={detail ? toggleFor(detail) : null}
        onToggle={(port, action) => setPending({ port, action })}
        onShowOnu={(pon) => {
          setDetail(null);
          onSelectPon(pon);
        }}
        onClose={() => setDetail(null)}
      />
      <Modal
        isOpen={!!pending}
        onClose={() => !acting && setPending(null)}
        title={pending?.action === 'enable' ? 'Aktifkan port PON' : 'Nonaktifkan port PON'}
        maxWidth="md"
      >
        {pending && (
          <div className="space-y-3 text-sm">
            <p className="text-slate-700 dark:text-zinc-200">
              {pending.action === 'enable' ? 'Aktifkan' : 'Nonaktifkan'} port{' '}
              <b className="font-mono">{pending.port.name}</b>?
            </p>
            {pending.action === 'disable' && (
              <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300 flex gap-2">
                <AlertTriangle className="w-4 h-4 shrink-0" />
                <span>
                  Semua ONU di port ini akan terputus
                  {pending.port.onu ? ` (${pending.port.onu.online} online dari ${pending.port.onu.total})` : ''} sampai
                  port diaktifkan lagi.
                </span>
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button className={btnCls} onClick={() => setPending(null)} disabled={acting}>
                Batal
              </button>
              <button
                onClick={runToggle}
                disabled={acting}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-white text-xs font-semibold disabled:opacity-60 ${
                  pending.action === 'enable' ? 'bg-emerald-600 hover:bg-emerald-700' : 'bg-rose-600 hover:bg-rose-700'
                }`}
              >
                {acting && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {pending.action === 'enable' ? 'Aktifkan' : 'Nonaktifkan'}
              </button>
            </div>
          </div>
        )}
      </Modal>
    </>
  );

  const header = (
    <div className="flex items-center justify-between gap-2">
      <div className="text-[11px] text-slate-500 dark:text-zinc-400 flex items-center gap-1">
        <Clock className="w-3 h-3" /> {data ? fmtTime(data.readAt) : '-'} · refresh otomatis {REFRESH_SEC}s
      </div>
      <button onClick={load} disabled={loading} className={btnCls}>
        <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> {loading ? 'Membaca...' : 'Refresh'}
      </button>
    </div>
  );

  if (!data) {
    return (
      <div className={`${cardCls} p-4 space-y-3`}>
        {header}
        {err ? (
          <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300 flex gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0" /> {err}
          </div>
        ) : (
          <div className="py-12 flex flex-col items-center gap-2">
            <Loader2 className="w-6 h-6 text-sky-500 animate-spin" />
            <p className="text-xs text-slate-500 dark:text-zinc-400">Membaca IF-MIB OLT...</p>
          </div>
        )}
      </div>
    );
  }

  const { info } = data;
  const pons = ponSort.sorted;
  const uplinks = uplinkSort.sorted;

  if (mode === 'info') {
    const tiles = [
      { icon: <Clock className="w-4 h-4" />, label: 'Uptime', value: fmtUptime(info.uptimeSec) },
      {
        icon: <Cpu className="w-4 h-4" />,
        label: 'CPU',
        value: info.cpuPercent === null ? 'tidak tersedia' : `${info.cpuPercent}%`,
      },
      {
        icon: <MemoryStick className="w-4 h-4" />,
        label: 'Memori',
        value: info.memPercent === null ? 'tidak tersedia' : `${info.memPercent}%`,
      },
      { icon: <Server className="w-4 h-4" />, label: 'Port', value: `${pons.length} PON · ${uplinks.length} uplink` },
    ];
    return (
      <div className="space-y-3">
        <div className={`${cardCls} p-4 space-y-3`}>
          {header}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            {tiles.map((t) => (
              <div key={t.label} className="rounded-lg border border-slate-200 dark:border-zinc-800 p-3">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold text-slate-500 dark:text-zinc-400">
                  {t.icon} {t.label}
                </div>
                <div className="mt-1 text-base font-bold text-slate-800 dark:text-zinc-100">{t.value}</div>
              </div>
            ))}
          </div>
          <div className="text-xs divide-y divide-slate-100 dark:divide-zinc-800">
            {[
              ['Nama sistem', info.sysName],
              ['Deskripsi', info.sysDescr],
              ['Lokasi', info.sysLocation],
              ['Kontak', info.sysContact],
              ['sysObjectID', info.sysObjectID],
            ].map(([k, v]) => (
              <div key={k} className="py-1.5 flex gap-3">
                <span className="w-32 shrink-0 text-slate-500 dark:text-zinc-400">{k}</span>
                <span className="font-medium text-slate-800 dark:text-zinc-100 break-all">{v || '-'}</span>
              </div>
            ))}
          </div>
          {(info.cpuPercent === null || info.memPercent === null) && (
            <p className="text-[11px] text-slate-500 dark:text-zinc-400 flex items-center gap-1">
              <MapPin className="w-3 h-3" /> CPU/memori dibaca dari HOST-RESOURCES-MIB; sebagian firmware OLT tidak
              menyediakannya.
            </p>
          )}
        </div>
      </div>
    );
  }

  const table = (rows: PortRow[], kind: 'pon' | 'uplink') => (
    <DataTable
      tableKey={`olt_ports_${kind}`}
      cols={kind === 'pon' ? ponCols : uplinkCols}
      sort={kind === 'pon' ? ponSort.sort : uplinkSort.sort}
      onSort={kind === 'pon' ? ponSort.toggle : uplinkSort.toggle}
    >
      <tbody className="divide-y divide-slate-100 dark:divide-zinc-800 tabular-nums">
        {rows.map((p) => (
          <tr
            key={`${p.ifIndex}-${p.name}`}
            onClick={() => setDetail(p)}
            className="cursor-pointer hover:bg-slate-50 dark:hover:bg-zinc-800/60"
            title="Klik untuk melihat detail port"
          >
            <td className="px-4 py-1.5">
              <div className="font-mono font-semibold text-slate-800 dark:text-zinc-100">{p.name}</div>
              {p.alias && <div className="text-[10px] text-slate-500 dark:text-zinc-400">{p.alias}</div>}
            </td>
            <td className="px-3 py-1.5">
              <span className={`text-[10px] font-bold px-1.5 py-0.5 rounded ${operCls(p.oper)}`}>
                {p.admin === 'down' ? 'nonaktif' : p.oper === 'up' ? 'up' : p.oper === 'down' ? 'down' : '-'}
              </span>
            </td>
            {kind === 'pon' && (
              <>
                <td className="px-3 py-1.5 text-right">
                  {p.onu ? (
                    <>
                      <b className="text-emerald-600 dark:text-emerald-400">{p.onu.online}</b> / {p.onu.total}
                    </>
                  ) : (
                    '-'
                  )}
                </td>
                <td
                  className={`px-3 py-1.5 text-right ${p.onu?.los ? 'text-rose-600 dark:text-rose-400 font-bold' : ''}`}
                >
                  {p.onu?.los ?? '-'}
                </td>
                <td
                  className={`px-3 py-1.5 text-right ${p.onu?.dyinggasp ? 'text-orange-600 dark:text-orange-400' : ''}`}
                >
                  {p.onu?.dyinggasp ?? '-'}
                </td>
                <td
                  className={`px-3 py-1.5 text-right ${rxClass(p.onu?.avgRx ?? null, thresholds.weak, thresholds.critical)}`}
                >
                  {p.onu?.avgRx == null ? '-' : `${p.onu.avgRx.toFixed(2)} dBm`}
                </td>
                <td
                  className={`px-3 py-1.5 text-right ${p.onu?.weak ? 'text-amber-600 dark:text-amber-400 font-bold' : ''}`}
                >
                  {p.onu?.weak ?? '-'}
                </td>
              </>
            )}
            {kind === 'uplink' && (
              <td className="px-3 py-1.5 text-right">
                {p.speedMbps ? (p.speedMbps >= 1000 ? `${p.speedMbps / 1000} Gbps` : `${p.speedMbps} Mbps`) : '-'}
              </td>
            )}
            <td className="px-3 py-1.5 text-right">{fmtBps(p.inBps)}</td>
            <td className="px-3 py-1.5 text-right">{fmtBps(p.outBps)}</td>
            <td className="px-1 py-1 text-center" onClick={(e) => e.stopPropagation()}>
              <MenuButton items={rowMenu(p)} label={`Menu port ${p.name}`}>
                <MoreVertical className="w-4 h-4" />
              </MenuButton>
            </td>
          </tr>
        ))}
        {!rows.length && (
          <tr>
            <td colSpan={kind === 'pon' ? 10 : 6} className="px-4 py-6 text-center text-slate-500 dark:text-zinc-400">
              Tidak ada port {kind === 'pon' ? 'PON' : 'uplink'} terdeteksi.
            </td>
          </tr>
        )}
      </tbody>
    </DataTable>
  );

  return (
    <div className="space-y-3">
      {overlays}
      <div className={`${cardCls} p-3`}>{header}</div>
      {data.warnings.length > 0 && (
        <div className="text-[11px] text-amber-700 dark:text-amber-300 px-1">{data.warnings.join(' · ')}</div>
      )}
      {err && <div className="text-[11px] text-rose-600 dark:text-rose-400 px-1">Pembacaan terakhir gagal: {err}</div>}
      <div className={`${cardCls} overflow-hidden`}>
        <div className="px-4 py-2.5 border-b border-slate-200 dark:border-zinc-800 text-xs font-bold text-slate-700 dark:text-zinc-200">
          Port PON ({pons.length})
        </div>
        {table(pons, 'pon')}
      </div>
      <div className={`${cardCls} overflow-hidden`}>
        <div className="px-4 py-2.5 border-b border-slate-200 dark:border-zinc-800 text-xs font-bold text-slate-700 dark:text-zinc-200">
          Port uplink ({uplinks.length})
        </div>
        {table(uplinks, 'uplink')}
      </div>
    </div>
  );
};
