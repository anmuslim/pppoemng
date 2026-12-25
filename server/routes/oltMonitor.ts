import { Router, Response } from 'express';
import { AuthenticatedRequest } from '../auth.js';
import { storage } from '../storage.js';
import { forbidden, notFound, HttpError } from '../errors.js';
import { asyncHandler, bodyOf, actor } from './helpers.js';
import {
  listDevices,
  getDevice,
  validateDevice,
  createDevice,
  updateDevice,
  deleteDevice,
  pollDevice,
  lastSummary,
  testDevice,
  diagnoseDevice,
  onuAction,
  portsAndInfo,
  unregisteredOnus,
  portDetail,
  portAction,
  vlanDb,
  refreshOnus,
  REFRESH_MAX_ONUS,
  MonitorDevice,
  zteRegisterOptions,
  zteRegisterOnu,
  zteOnuConfig,
  zteChangeOnuItem,
} from '../olt/monitor/store.js';
import { stateFor, onuHistory, recentEvents, forgetOnu, HISTORY_DAYS } from '../olt/monitor/history.js';
import { ACTIONS_BY_DRIVER, ACTION_LABEL, OnuAction, validateOnuName } from '../olt/monitor/actions.js';
import { badRequest } from '../errors.js';
import { oltLevel, canManageOlt, allowedOnuActions, canOnuAction } from '../olt/monitor/access.js';
import { VENDOR_LABEL, RX_WEAK_DBM, RX_CRITICAL_DBM, ZtePhaseBase } from '../olt/monitor/vendors.js';

/**
 * API Monitoring OLT (SNMP) untuk OLT ZTE C3xx, ZTE C6xx, C-Data GPON, dan VSOL V1600D.
 *  - Lihat  : menu 'olt_monitor' (atau 'olt_settings'), dibatasi per OLT oleh user.oltAccess.
 *  - Aksi   : hak 'write' atas OLT tersebut (aksi ONU, aktif/nonaktif PON), atau 'reboot' (hanya reboot ONU)
 *             — lihat olt/monitor/access.ts.
 *  - Kelola : menu 'olt_settings' (tambah/ubah/hapus OLT monitoring).
 * Community SNMP tidak pernah dikirim ke klien.
 */
const router = Router();

const canEdit = (req: AuthenticatedRequest) => canManageOlt(req.user);

const forClient = (d: MonitorDevice, req: AuthenticatedRequest) => ({
  id: d.id,
  name: d.name,
  vendor: d.vendor,
  vendorLabel: VENDOR_LABEL[d.vendor],
  host: d.host,
  port: d.port,
  version: d.version,
  notes: d.notes,
  hasCommunity: Boolean(d.community),
  hasWriteCommunity: Boolean(d.writeCommunity),
  last: lastSummary(d.id),
  /** Hak user ini atas OLT: 'read' (lihat), 'reboot' (lihat + reboot ONU) atau 'write' (lihat + aksi ONU/port). */
  access: oltLevel(req.user, d.id),
});

const audit = (
  req: AuthenticatedRequest,
  action: 'CREATE' | 'UPDATE' | 'DELETE' | 'ENABLE' | 'DISABLE',
  name: string,
  details: string
) =>
  storage.addAuditLog({
    username: actor(req),
    routerId: 'olt',
    routerName: 'Monitoring OLT',
    action,
    targetType: 'OLT',
    targetName: name,
    details,
  });

/**
 * Ambil OLT + cek hak user atas OLT itu. OLT di luar hak user dijawab "tidak ditemukan"
 * (keberadaannya tidak dibocorkan); hak lihat tanpa hak aksi dijawab 403.
 */
async function mustGet(req: AuthenticatedRequest, id: unknown, need: 'read' | 'write' = 'read'): Promise<MonitorDevice> {
  const d = await getDevice(String(id || '').slice(0, 64));
  const level = d ? oltLevel(req.user, d.id) : 'none';
  if (!d || level === 'none') throw notFound('OLT monitoring tidak ditemukan.');
  if (need === 'write' && level !== 'write') {
    throw forbidden(
      `Anda hanya punya hak ${level === 'reboot' ? 'lihat & reboot ONU' : 'lihat'} untuk OLT ini. Minta Superadmin memberi hak "Lihat & aksi".`
    );
  }
  return d;
}

router.get(
  '/devices',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const devices = await listDevices();
    res.json({
      success: true,
      data: {
        devices: devices.filter((d) => oltLevel(req.user, d.id) !== 'none').map((d) => forClient(d, req)),
        canEdit: canEdit(req),
        vendors: VENDOR_LABEL,
        thresholds: { weak: RX_WEAK_DBM, critical: RX_CRITICAL_DBM },
      },
    });
  })
);

router.post(
  '/devices',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    if (!canEdit(req)) throw forbidden('Anda tidak memiliki akses untuk mengelola OLT monitoring.');
    const d = await createDevice(validateDevice(bodyOf(req)));
    audit(req, 'CREATE', d.name, `Tambah OLT monitoring ${VENDOR_LABEL[d.vendor]} ${d.host}:${d.port}`);
    res.json({ success: true, data: forClient(d, req) });
  })
);

router.put(
  '/devices/:id',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    if (!canEdit(req)) throw forbidden('Anda tidak memiliki akses untuk mengelola OLT monitoring.');
    const existing = await mustGet(req, req.params.id);
    const d = await updateDevice(existing.id, validateDevice(bodyOf(req), existing));
    audit(req, 'UPDATE', d.name, `Ubah OLT monitoring ${VENDOR_LABEL[d.vendor]} ${d.host}:${d.port}`);
    res.json({ success: true, data: forClient(d, req) });
  })
);

router.delete(
  '/devices/:id',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    if (!canEdit(req)) throw forbidden('Anda tidak memiliki akses untuk mengelola OLT monitoring.');
    const d = await mustGet(req, req.params.id);
    await deleteDevice(d.id);
    audit(req, 'DELETE', d.name, `Hapus OLT monitoring ${d.host}`);
    res.json({ success: true });
  })
);

// Tes SNMP untuk data form (sebelum disimpan). Community kosong + id -> pakai community tersimpan.
router.post(
  '/test',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    if (!canEdit(req)) throw forbidden('Anda tidak memiliki akses untuk mengelola OLT monitoring.');
    const b = bodyOf(req);
    const existing = b.id ? await getDevice(String(b.id).slice(0, 64)) : null;
    const d = validateDevice(b, existing || undefined);
    try {
      const r = await testDevice(d);
      res.json({
        success: true,
        data: { ...r, message: `SNMP OK (${r.latencyMs}ms): ${r.system.sysName || r.system.sysDescr || d.host}` },
      });
    } catch (err: any) {
      res.json({ success: true, data: { ok: false, message: err?.message || String(err) } });
    }
  })
);

// Polling status ONU (cache 20 detik; ?force=1 untuk paksa baca ulang).
router.get(
  '/devices/:id/status',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const d = await mustGet(req, req.params.id);
    const pb = String(req.query.phaseBase || 'auto');
    const ztePhaseBase: ZtePhaseBase = pb === '0' || pb === '1' ? pb : 'auto';
    try {
      // ?wait=1: tunggu pembacaan baru (tanpa data lama). Default: data terakhir langsung + baca ulang di latar.
      const { result, cached, refreshing, refreshError } = await pollDevice(
        d,
        req.query.force === '1',
        { ztePhaseBase },
        req.query.wait !== '1'
      );
      // Riwayat (MySQL) bersifat pelengkap: gagal dibaca tidak menggagalkan status.
      const hist = await stateFor(d.id, result.onus).catch(() => ({ state: {}, missing: [] }));
      res.json({
        success: true,
        data: {
          device: forClient(d, req),
          ...result,
          cached,
          refreshing,
          refreshError,
          onuState: hist.state,
          missing: hist.missing,
          actions: d.writeCommunity ? ACTIONS_BY_DRIVER[result.driver] : [],
          supportedActions: ACTIONS_BY_DRIVER[result.driver],
          canAct: allowedOnuActions(oltLevel(req.user, d.id)).length > 0,
          /** Aksi ONU yang boleh dijalankan user ini (hak 'reboot' = hanya reboot). */
          allowedActions: allowedOnuActions(oltLevel(req.user, d.id)),
          historyDays: HISTORY_DAYS,
        },
      });
    } catch (err: any) {
      throw new HttpError(502, err?.message || 'Gagal membaca SNMP OLT.');
    }
  })
);

// Diagnosa SNMP: OID tabel ONU yang dicoba + isi awal pohon MIB tiap vendor (untuk mencari MIB yang cocok).
router.get(
  '/devices/:id/diagnose',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const d = await mustGet(req, req.params.id);
    try {
      res.json({ success: true, data: await diagnoseDevice(d) });
    } catch (err: any) {
      throw new HttpError(502, err?.message || 'Gagal diagnosa SNMP OLT.');
    }
  })
);

// Baca ulang hanya ONU tertentu (mis. yang tampil di tabel). SNMP baca saja: cukup hak lihat OLT.
router.post(
  '/devices/:id/refresh-onus',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const d = await mustGet(req, req.params.id);
    const b = bodyOf(req);
    if (!Array.isArray(b.keys) || !b.keys.length) throw badRequest('Daftar ONU (keys) wajib diisi.');
    if (b.keys.length > REFRESH_MAX_ONUS) {
      throw badRequest(`Maksimal ${REFRESH_MAX_ONUS} ONU per refresh. Pakai Sinkron untuk membaca semua ONU.`);
    }
    const keys = b.keys.map((k: unknown) => String(k));
    if (keys.some((k: string) => !/^\d+(\.\d+){0,5}$/.test(k))) throw badRequest('Format index ONU tidak valid.');
    const pb = String(b.phaseBase || 'auto');
    const ztePhaseBase: ZtePhaseBase = pb === '0' || pb === '1' ? pb : 'auto';
    try {
      res.json({ success: true, data: await refreshOnus(d, keys, { ztePhaseBase }) });
    } catch (err: any) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, err?.message || 'Gagal membaca ulang ONU via SNMP.');
    }
  })
);

const ONU_ACTIONS: OnuAction[] = ['reboot', 'rename', 'disable', 'enable', 'delete'];

// Aksi ONU via SNMP SET (community read-write). Butuh hak 'write' atas OLT, atau 'reboot' untuk reboot saja.
router.post(
  '/devices/:id/onu-action',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const d = await mustGet(req, req.params.id);
    const b = bodyOf(req);
    const action = String(b.action || '') as OnuAction;
    if (!ONU_ACTIONS.includes(action)) throw badRequest('Aksi ONU tidak valid.');
    const level = oltLevel(req.user, d.id);
    if (!canOnuAction(level, action)) {
      throw forbidden(
        level === 'reboot'
          ? `Hak Anda di OLT ini hanya reboot ONU. Minta Superadmin memberi hak "Lihat & aksi" untuk ${ACTION_LABEL[action].toLowerCase()}.`
          : 'Anda hanya punya hak lihat untuk OLT ini. Minta Superadmin memberi hak "Lihat & reboot ONU" atau "Lihat & aksi".'
      );
    }
    const key = String(b.key || '').slice(0, 96);
    const name = action === 'rename' ? validateOnuName(b.name) : undefined;
    try {
      const { row, message } = await onuAction(d, key, action, name);
      const auditAction = action === 'delete' ? 'DELETE' : action === 'disable' ? 'DISABLE' : action === 'enable' ? 'ENABLE' : 'UPDATE';
      audit(
        req,
        auditAction,
        `${d.name} ${row.pon}:${row.onuId}`,
        `${ACTION_LABEL[action]} ONU ${row.pon}:${row.onuId} ${row.serial || ''} (${row.name || '-'})${name ? ` → ${name}` : ''}`
      );
      res.json({ success: true, data: { message } });
    } catch (err: any) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, err?.message || 'OLT menolak perintah.');
    }
  })
);

// Riwayat redaman & status satu ONU.
router.get(
  '/devices/:id/onu-history',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const d = await mustGet(req, req.params.id);
    const key = String(req.query.key || '').slice(0, 96);
    if (!key) throw badRequest('Index ONU wajib diisi.');
    res.json({ success: true, data: await onuHistory(d.id, key, Number(req.query.days) || 7) });
  })
);

// Kejadian status terbaru se-OLT.
router.get(
  '/devices/:id/events',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const d = await mustGet(req, req.params.id);
    res.json({ success: true, data: await recentEvents(d.id, Number(req.query.limit) || 100) });
  })
);

// Hapus ONU "hilang" dari catatan (tidak mengubah OLT).
router.delete(
  '/devices/:id/missing',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const d = await mustGet(req, req.params.id, 'write');
    await forgetOnu(d.id, String(req.query.key || '').slice(0, 96));
    res.json({ success: true });
  })
);

// ONU yang terdeteksi tetapi belum teregister (autofind / unconfigured).
router.get(
  '/devices/:id/unregistered',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const d = await mustGet(req, req.params.id);
    try {
      res.json({ success: true, data: await unregisteredOnus(d, req.query.force === '1') });
    } catch (err: any) {
      throw new HttpError(502, err?.message || 'Gagal membaca ONU belum teregister.');
    }
  })
);

// Registrasi ONU ZTE C3xx: opsi form satu PON (read-only). Butuh hak 'write' atas OLT.
router.get(
  '/devices/:id/register-options',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const d = await mustGet(req, req.params.id, 'write');
    const ifIndex = Number(req.query.ifIndex);
    if (!Number.isInteger(ifIndex) || ifIndex <= 0) throw badRequest('PON wajib dipilih.');
    try {
      res.json({ success: true, data: await zteRegisterOptions(d, ifIndex, String(req.query.pon || '').slice(0, 64)) });
    } catch (err: any) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, err?.message || 'Gagal membaca opsi registrasi dari OLT.');
    }
  })
);

/* ---------- parsing item konfigurasi ONU ZTE (nilai dari klien selalu dinormalisasi di sini) ---------- */

const pInt = (v: unknown) => (v === undefined || v === null || v === '' ? NaN : Number(v));
const pOptInt = (v: unknown) => (v === undefined || v === null || v === '' || Number(v) === 0 ? null : Number(v));
const pStr = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');

function parseZteItem(kind: string, v: any): any {
  const o = v && typeof v === 'object' ? v : {};
  switch (kind) {
    case 'tcont':
      return { id: pInt(o.id), name: pStr(o.name, 32), profile: pInt(o.profile) };
    case 'gem':
      return { id: pInt(o.id), name: pStr(o.name, 32), tcont: pInt(o.tcont), up: pOptInt(o.up), down: pOptInt(o.down) };
    case 'servicePort':
      return {
        id: pInt(o.id),
        vport: pInt(o.vport),
        description: pStr(o.description, 32),
        userVlan: pInt(o.userVlan),
        cvlan: pInt(o.cvlan),
        svlan: pOptInt(o.svlan),
      };
    case 'service':
      return { id: pInt(o.id), name: pStr(o.name, 32), gem: pInt(o.gem), vlan: pInt(o.vlan) };
    case 'wan': {
      const mode = ['pppoe', 'dhcp', 'static'].includes(o.mode) ? o.mode : 'pppoe';
      return {
        id: pInt(o.id),
        mode,
        vlanProfile: pStr(o.vlanProfile, 64),
        host: pInt(o.host),
        ...(mode === 'pppoe'
          ? { pppoeUser: pStr(o.pppoeUser, 128), pppoePass: typeof o.pppoePass === 'string' ? o.pppoePass.slice(0, 64) : '' }
          : {}),
        ...(mode === 'static' ? { ipProfile: pStr(o.ipProfile, 64), ip: pStr(o.ip, 15), prefix: pInt(o.prefix) } : {}),
      };
    }
    default:
      throw badRequest('Jenis item tidak valid.');
  }
}

const parseList = (kind: string, v: unknown) => (Array.isArray(v) ? v.slice(0, 8).map((x) => parseZteItem(kind, x)) : []);

/** Nama ONU dikirim ke OLT sebagai ODP_NAMA (ODP huruf besar, spasi pada nama → _). */
function onuFullName(odp: unknown, name: unknown): string {
  const o = pStr(odp, 32).toUpperCase().replace(/\s+/g, '');
  const n = pStr(name, 64).replace(/\s+/g, '_');
  return o ? `${o}_${n}` : n;
}

// Registrasi ONU ZTE C3xx lewat SNMP SET (identitas, T-CONT, GEM port, service-port, service ONU, WAN).
router.post(
  '/devices/:id/register',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const d = await mustGet(req, req.params.id, 'write');
    const b = bodyOf(req);
    if (!pStr(b.odp, 32)) throw badRequest('ODP wajib diisi.');
    if (!/^[A-Z0-9_.\-]+$/.test(pStr(b.odp, 32).toUpperCase())) throw badRequest('ODP hanya huruf/angka tanpa spasi.');
    if (!pStr(b.name, 64)) throw badRequest('Nama ONU wajib diisi.');
    const r = {
      ifIndex: Number(b.ifIndex),
      onuId: Number(b.onuId),
      sn: pStr(b.sn, 32).toUpperCase(),
      type: pStr(b.type, 64),
      name: onuFullName(b.odp, b.name),
      description: pStr(b.description, 64).replace(/\s+/g, '_') || undefined,
      tconts: parseList('tcont', b.tconts),
      gems: parseList('gem', b.gems),
      servicePorts: parseList('servicePort', b.servicePorts),
      services: parseList('service', b.services),
      wans: parseList('wan', b.wans),
      save: b.save === true,
    };
    const result = await zteRegisterOnu(d, r);
    const fail = result.steps.find((s) => !s.ok && s.error);
    const wanTxt = r.wans.map((w) => (w.mode === 'pppoe' ? `PPPoE ${w.pppoeUser}` : w.mode === 'static' ? `static ${w.ip}` : 'DHCP')).join(', ');
    audit(
      req,
      'CREATE',
      `${d.name} ${result.pon}:${r.onuId}`,
      `Registrasi ONU ${result.pon}:${r.onuId} SN ${r.sn} (${r.name}) VLAN ${r.servicePorts.map((s) => s.userVlan).join('/') || '-'}${wanTxt ? ` WAN ${wanTxt}` : ''}: ` +
        (result.ok ? 'berhasil' : `gagal di ${fail?.id} (${fail?.error})${result.rolledBack ? ', ONU dihapus lagi' : ''}`) +
        (result.saved ? ', konfigurasi disimpan' : '')
    );
    res.json({ success: true, data: result });
  })
);

// Konfigurasi satu ONU ZTE C3xx (dibaca langsung dari OLT; password WAN tidak pernah dikirim).
router.get(
  '/devices/:id/onu-config',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const d = await mustGet(req, req.params.id);
    const key = String(req.query.key || '').slice(0, 96);
    try {
      res.json({ success: true, data: await zteOnuConfig(d, key) });
    } catch (err: any) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, err?.message || 'Gagal membaca konfigurasi ONU dari OLT.');
    }
  })
);

// Tambah / ubah / hapus satu item konfigurasi ONU ZTE C3xx. Butuh hak 'write' atas OLT.
router.post(
  '/devices/:id/onu-config',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const d = await mustGet(req, req.params.id, 'write');
    const b = bodyOf(req);
    const key = pStr(b.key, 96);
    const kind = String(b.kind || '');
    const op = String(b.op || '') as 'create' | 'update' | 'delete';
    if (!['create', 'update', 'delete'].includes(op)) throw badRequest('Operasi tidak valid.');
    if (!['identity', 'tcont', 'gem', 'servicePort', 'service', 'wan'].includes(kind)) throw badRequest('Jenis item tidak valid.');
    let item: any;
    if (kind === 'identity') {
      item = { name: onuFullName(b.item?.odp, b.item?.name), description: pStr(b.item?.description, 64).replace(/\s+/g, '_') };
    } else if (op !== 'delete') {
      item = parseZteItem(kind, b.item);
    }
    const id = op === 'create' ? undefined : kind === 'identity' ? undefined : Number(b.id);
    try {
      const result = await zteChangeOnuItem(d, key, { kind: kind as any, op, id, item });
      audit(
        req,
        op === 'delete' ? 'DELETE' : op === 'create' ? 'CREATE' : 'UPDATE',
        `${d.name} ${result.config.identity.name || key}`,
        `Konfigurasi ONU ${key} (${result.config.identity.sn}): ${op} ${kind}${id !== undefined ? ` ${id}` : item?.id ? ` ${item.id}` : ''} — ${result.message}`
      );
      res.json({ success: true, data: result });
    } catch (err: any) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, err?.message || 'OLT menolak perintah.');
    }
  })
);

// Port Manager & Informasi OLT (IF-MIB / HOST-RESOURCES-MIB).
router.get(
  '/devices/:id/ports',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const d = await mustGet(req, req.params.id);
    try {
      res.json({ success: true, data: await portsAndInfo(d) });
    } catch (err: any) {
      throw new HttpError(502, err?.message || 'Gagal membaca port OLT.');
    }
  })
);

const portRef = (q: any) => {
  const ifIndex = Number(q.ifIndex);
  if (!Number.isInteger(ifIndex) || ifIndex < 0 || ifIndex > 2 ** 31) throw badRequest('ifIndex tidak valid.');
  const name = String(q.name || '').slice(0, 96);
  if (ifIndex === 0 && !name) throw badRequest('Nama port wajib diisi.');
  return { ifIndex, name };
};

// Detail satu port (IF-MIB + modul optik / data vendor).
router.get(
  '/devices/:id/port-detail',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const d = await mustGet(req, req.params.id);
    const { ifIndex, name } = portRef(req.query);
    try {
      res.json({ success: true, data: await portDetail(d, ifIndex, name) });
    } catch (err: any) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, err?.message || 'Gagal membaca detail port.');
    }
  })
);

// Aktif / nonaktif port PON via SNMP SET (community read-write). Butuh hak "Pengaturan OLT".
router.post(
  '/devices/:id/port-action',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const d = await mustGet(req, req.params.id, 'write');
    const b = bodyOf(req);
    const action = String(b.action || '');
    if (action !== 'enable' && action !== 'disable') throw badRequest('Aksi port tidak valid.');
    const { ifIndex, name } = portRef(b);
    try {
      const r = await portAction(d, ifIndex, name, action);
      audit(
        req,
        action === 'enable' ? 'ENABLE' : 'DISABLE',
        `${d.name} ${r.port.name}`,
        `${action === 'enable' ? 'Aktifkan' : 'Nonaktifkan'} port PON ${r.port.name} (ifIndex ${r.port.ifIndex}) via ${r.via}`
      );
      res.json({ success: true, data: { message: r.message } });
    } catch (err: any) {
      if (err instanceof HttpError) throw err;
      throw new HttpError(502, err?.message || 'OLT menolak perintah.');
    }
  })
);

// Database VLAN: daftar VLAN & port tagged/untagged.
router.get(
  '/devices/:id/vlans',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const d = await mustGet(req, req.params.id);
    try {
      res.json({ success: true, data: await vlanDb(d, req.query.force === '1') });
    } catch (err: any) {
      throw new HttpError(502, err?.message || 'Gagal membaca VLAN OLT.');
    }
  })
);

export default router;
