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

// Registrasi ONU ZTE C3xx lewat SNMP SET (ONU, T-CONT, GEM port, service-port, service, WAN).
router.post(
  '/devices/:id/register',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const d = await mustGet(req, req.params.id, 'write');
    const b = bodyOf(req);
    const int = (v: unknown) => (v === undefined || v === null || v === '' ? undefined : Number(v));
    const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
    const wan = ['none', 'pppoe', 'dhcp'].includes(String(b.wan)) ? (String(b.wan) as 'none' | 'pppoe' | 'dhcp') : 'none';
    const r = {
      ifIndex: Number(b.ifIndex),
      onuId: Number(b.onuId),
      sn: str(b.sn, 32).toUpperCase(),
      type: str(b.type, 64),
      name: str(b.name, 64),
      description: str(b.description, 64) || undefined,
      tcontProfile: Number(b.tcontProfile),
      gemUpProfile: int(b.gemUpProfile),
      gemDownProfile: int(b.gemDownProfile),
      vlan: Number(b.vlan),
      serviceName: str(b.serviceName, 32) || undefined,
      wan,
      vlanProfile: wan === 'none' ? undefined : str(b.vlanProfile, 64),
      pppoeUser: wan === 'pppoe' ? str(b.pppoeUser, 128) : undefined,
      pppoePass: wan === 'pppoe' && typeof b.pppoePass === 'string' ? b.pppoePass.slice(0, 64) : undefined,
      save: b.save === true,
    };
    const result = await zteRegisterOnu(d, r);
    const done = result.steps.filter((s) => s.ok).map((s) => s.id);
    const fail = result.steps.find((s) => !s.ok && s.error);
    audit(
      req,
      'CREATE',
      `${d.name} ${result.pon}:${r.onuId}`,
      `Registrasi ONU ${result.pon}:${r.onuId} SN ${r.sn} (${r.name}) VLAN ${r.vlan}${r.wan === 'pppoe' ? ` PPPoE ${r.pppoeUser}` : r.wan === 'dhcp' ? ' DHCP' : ''}: ` +
        (result.ok ? 'berhasil' : `gagal di ${fail?.id} (${fail?.error})${result.rolledBack ? ', ONU dihapus lagi' : ''}`) +
        ` [${done.join(', ')}]${result.saved ? ', konfigurasi disimpan' : ''}`
    );
    res.json({ success: true, data: result });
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
