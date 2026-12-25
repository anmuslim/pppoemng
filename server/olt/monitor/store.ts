import crypto from 'crypto';
import { getMySQLPool } from '../../mysql.js';
import { encrypt, decryptDetailed } from '../../crypto.js';
import { badRequest, HttpError } from '../../errors.js';
import { logger } from '../../logger.js';
import { SnmpClient, SnmpVersion } from './snmp.js';
import {
  OLT_VENDORS,
  OltVendor,
  PollResult,
  pollVendor,
  readSystem,
  diagnose,
  ZtePhaseBase,
  OnuRow,
  readUnregistered,
  UnregisteredResult,
  summarize,
} from './vendors.js';
import { recordPoll, deleteDeviceHistory, pruneHistory, migrateLegacyRxHistory } from './history.js';
import { OnuAction, ACTION_LABEL, ACTIONS_BY_DRIVER, runOnuAction } from './actions.js';
import { readPorts, readInfo, PortRow } from './ports.js';
import { readPortDetail, setPortAdmin, PortAction } from './portctl.js';
import { readVlans, VlanResult } from './vlan.js';
import {
  applyZteItemChange,
  readZteBridgeCard,
  readZteOnuConfig,
  readZteRegisterOptions,
  runZteRegister,
  validateZteConfigSet,
  validateZteRegister,
  identityUpdate,
  zteIfIndexToPos,
  ZteChangeRefused,
  ZteGem,
  ZteItemChangeResult,
  ZteItemKind,
  ZteItemOp,
  ZteOnuConfig,
  ZteOnuCtx,
  ZteOnuService,
  ZteRegisterInput,
  ZteRegisterOptions,
  ZteRegisterRunResult,
  ZteServicePort,
  ZteTcont,
  ZteWan,
} from './zteRegister.js';

/* ------------------------------------------------------------------ *
 *  Perangkat Monitoring OLT (tabel `olt_monitor_devices`) + cache hasil polling SNMP.
 *  Community SNMP disimpan terenkripsi; teks asli dari phpMyAdmin dienkripsi saat dibaca.
 * ------------------------------------------------------------------ */

export interface MonitorDevice {
  id: string;
  name: string;
  vendor: OltVendor;
  host: string;
  port: number;
  version: SnmpVersion;
  community: string;
  /** Community SNMP read-write untuk aksi ONU (kosong = aksi dinonaktifkan). */
  writeCommunity: string;
  notes: string;
}

const MAX_DEVICES = 200;
/** Hasil polling dipakai ulang selama ini (ms): banyak pengguna membuka halaman = satu polling. */
const CACHE_TTL_MS = 20_000;
/** Batas waktu satu polling penuh. */
const POLL_BUDGET_MS = 150_000;

const HOST_RE = /^(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$|^\[?[0-9a-fA-F:]+\]?$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

/** Dekripsi kolom community; teks asli (diisi lewat phpMyAdmin) dienkripsi ulang di latar belakang. */
function decryptCol(r: any, col: 'community' | 'write_community'): string {
  const raw = String(r[col] || '');
  if (!raw) return '';
  let dec = decryptDetailed(raw);
  if (!dec.ok && !raw.startsWith('v2:')) dec = { ok: true, value: raw, needsReencrypt: true };
  if (dec.ok && dec.needsReencrypt) {
    getMySQLPool()
      .query(`UPDATE olt_monitor_devices SET \`${col}\` = ? WHERE id = ?`, [encrypt(dec.value), r.id])
      .catch((err) => logger.warn(`Gagal mengenkripsi ${col} OLT monitor ${r.id}: ${err?.message}`));
  }
  return dec.ok ? dec.value : '';
}

function rowToDevice(r: any): MonitorDevice {
  return {
    id: r.id,
    name: r.name,
    vendor: OLT_VENDORS.includes(r.vendor) ? r.vendor : 'zte',
    host: r.host,
    port: Number(r.snmp_port) || 161,
    version: r.snmp_version === '1' ? '1' : '2c',
    community: decryptCol(r, 'community'),
    writeCommunity: decryptCol(r, 'write_community'),
    notes: r.notes || '',
  };
}

export async function listDevices(): Promise<MonitorDevice[]> {
  const [rows] = await getMySQLPool().query('SELECT * FROM olt_monitor_devices ORDER BY name');
  return (rows as any[]).map(rowToDevice);
}

export async function getDevice(id: string): Promise<MonitorDevice | null> {
  const [rows] = await getMySQLPool().query('SELECT * FROM olt_monitor_devices WHERE id = ?', [id]);
  const r = (rows as any[])[0];
  return r ? rowToDevice(r) : null;
}

/** Validasi input dari klien. `existing` = data lama (community kosong -> pakai yang lama). */
export function validateDevice(b: any, existing?: MonitorDevice): Omit<MonitorDevice, 'id'> {
  const s = (v: unknown, label: string, max: number, required = true): string => {
    if (v === undefined || v === null || v === '') {
      if (required) throw badRequest(`${label} wajib diisi.`);
      return '';
    }
    if (typeof v !== 'string' && typeof v !== 'number') throw badRequest(`${label} harus berupa teks.`);
    const t = String(v).trim();
    if (required && !t) throw badRequest(`${label} wajib diisi.`);
    if (t.length > max) throw badRequest(`${label} terlalu panjang (maksimal ${max} karakter).`);
    if (CONTROL.test(t)) throw badRequest(`${label} mengandung karakter yang tidak diizinkan.`);
    return t;
  };
  const name = s(b?.name, 'Nama OLT', 128);
  const vendor = String(b?.vendor || '') as OltVendor;
  if (!OLT_VENDORS.includes(vendor)) throw badRequest('Vendor OLT tidak valid (zte, zte6, cdata, vsol).');
  const host = s(b?.host, 'IP / Host OLT', 255);
  if (!HOST_RE.test(host)) throw badRequest('IP / Host OLT tidak valid.');
  const port = b?.port === undefined || b?.port === '' ? 161 : Number(b.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw badRequest('Port SNMP tidak valid.');
  const version: SnmpVersion = String(b?.version || '2c') === '1' ? '1' : '2c';
  let community = s(b?.community, 'Community SNMP', 128, !existing);
  if (!community && existing) community = existing.community;
  // Community tulis: kosong = tetap; clearWriteCommunity = hapus (aksi ONU dimatikan).
  let writeCommunity = s(b?.writeCommunity, 'Community SNMP tulis', 128, false);
  if (!writeCommunity && existing && !b?.clearWriteCommunity) writeCommunity = existing.writeCommunity;
  const notes = s(b?.notes, 'Catatan', 255, false);
  return { name, vendor, host, port, version, community, writeCommunity, notes };
}

export async function createDevice(input: Omit<MonitorDevice, 'id'>): Promise<MonitorDevice> {
  const pool = getMySQLPool();
  const [[c]]: any = await pool.query('SELECT COUNT(*) AS n FROM olt_monitor_devices');
  if (Number(c?.n) >= MAX_DEVICES) throw badRequest(`Maksimal ${MAX_DEVICES} OLT monitoring.`);
  const id = crypto.randomUUID();
  await pool.query(
    'INSERT INTO olt_monitor_devices (id, name, vendor, host, snmp_port, snmp_version, community, write_community, notes) VALUES (?,?,?,?,?,?,?,?,?)',
    [
      id,
      input.name,
      input.vendor,
      input.host,
      input.port,
      input.version,
      encrypt(input.community),
      input.writeCommunity ? encrypt(input.writeCommunity) : null,
      input.notes || null,
    ]
  );
  return { id, ...input };
}

export async function updateDevice(id: string, input: Omit<MonitorDevice, 'id'>): Promise<MonitorDevice> {
  await getMySQLPool().query(
    'UPDATE olt_monitor_devices SET name=?, vendor=?, host=?, snmp_port=?, snmp_version=?, community=?, write_community=?, notes=? WHERE id=?',
    [
      input.name,
      input.vendor,
      input.host,
      input.port,
      input.version,
      encrypt(input.community),
      input.writeCommunity ? encrypt(input.writeCommunity) : null,
      input.notes || null,
      id,
    ]
  );
  pollCache.delete(id);
  return { id, ...input };
}

export async function deleteDevice(id: string): Promise<void> {
  await getMySQLPool().query('DELETE FROM olt_monitor_devices WHERE id = ?', [id]);
  await getMySQLPool()
    .query('DELETE FROM olt_monitor_snapshots WHERE device_id = ?', [id])
    .catch(() => undefined);
  pollCache.delete(id);
  portsCache.delete(id);
  vlanCache.delete(id);
  await deleteDeviceHistory(id).catch((err) => logger.warn(`Gagal menghapus riwayat OLT ${id}: ${err?.message}`));
}

/* ------------------------------ polling ------------------------------ */

interface CacheEntry {
  /** Sidik konfigurasi: hasil lama dibuang bila host/community/vendor berubah. */
  sig: string;
  at: number;
  result?: PollResult;
  error?: string;
  inflight?: Promise<PollResult>;
}

const pollCache = new Map<string, CacheEntry>();
const sigOf = (d: MonitorDevice) => [d.vendor, d.host, d.port, d.version, d.community].join('|');
/** Sidik untuk snapshot di DB: di-hash agar community tidak tersimpan. */
const sigHash = (sig: string) => crypto.createHash('sha256').update(sig).digest('hex').slice(0, 32);

/** Kolom optik (Rx/Tx/suhu/jarak) dibaca ulang paling cepat tiap N menit; di antaranya polling ringan. */
const OPTICAL_MS = Math.max(0, Number(process.env.OLT_MONITOR_OPTICAL_MIN ?? 5)) * 60_000;

/** Jeda coba ulang optik bila pembacaan sebelumnya tidak menghasilkan Rx sama sekali. */
const RETRY_OPTICAL_MS = 60_000;

/** Interval baca ulang kolom deskriptif mahal (nama ONU VSOL GPON). */
const DETAILS_MS = Math.max(5, Number(process.env.OLT_MONITOR_NAMES_MIN ?? 30)) * 60_000;

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Polling SNMP melebihi ${Math.round(ms / 1000)} detik.`)), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e))
    );
  });
}

/**
 * Polling ringan: salin nilai optik dari hasil sebelumnya untuk ONU yang masih online,
 * dan kolom deskriptif (nama/tipe) bila polling ini tidak membacanya (VSOL GPON).
 */
function mergeOptical(next: PollResult, prev: PollResult): PollResult {
  const old = new Map(prev.onus.map((o) => [o.key, o]));
  const keepDetails = next.detailed === false;
  const onus = next.onus.map((o) => {
    const p = old.get(o.key);
    if (!p) return o;
    const online = o.status === 'online';
    // ONU diganti (SN berubah) di index yang sama: jangan warisi nama/tipe lama.
    const sameOnu = !o.serial || !p.serial || o.serial === p.serial;
    return {
      ...o,
      ...(keepDetails && sameOnu ? { name: o.name || p.name, type: o.type || p.type, description: o.description || p.description } : {}),
      rxPower: online ? o.rxPower ?? p.rxPower : null,
      txPower: online ? o.txPower ?? p.txPower : null,
      oltRxPower: online ? o.oltRxPower ?? p.oltRxPower : null,
      temperature: online ? o.temperature ?? p.temperature : null,
      distance: o.distance ?? p.distance,
      // undefined = tidak dibaca di polling ini (polling ringan) → pakai nilai sebelumnya; null = dibaca, tidak ada.
      upSince: online ? (o.upSince === undefined ? p.upSince : o.upSince) : null,
    };
  });
  return {
    ...next,
    onus,
    ...summarize(onus),
    opticalAt: next.optical ? next.opticalAt : prev.opticalAt,
    detailed: keepDetails ? prev.detailed !== false : next.detailed,
    detailsAt: keepDetails ? prev.detailsAt : next.detailsAt,
  };
}

async function runPoll(d: MonitorDevice, opts: { ztePhaseBase?: ZtePhaseBase }, prev: PollResult | undefined, full: boolean) {
  const client = new SnmpClient({ host: d.host, port: d.port, community: d.community, version: d.version });
  // Polling pertama (tanpa data lama) sengaja ringan agar daftar ONU cepat tampil; optik menyusul di latar.
  const sinceOptical = prev?.opticalAt ? Date.now() - Date.parse(prev.opticalAt) : Infinity;
  // Pembacaan optik terakhir tidak menghasilkan Rx sama sekali padahal ada ONU online (gagal/timeout, atau
  // snapshot lama dari versi sebelumnya): coba lagi setelah 1 menit, jangan menunggu interval optik penuh.
  const noRx =
    !!prev && prev.onus.some((o) => o.status === 'online') && !prev.onus.some((o) => o.rxPower !== null);
  const optical =
    full ||
    OPTICAL_MS === 0 ||
    (!!prev && (sinceOptical >= OPTICAL_MS || (noRx && sinceOptical >= RETRY_OPTICAL_MS)));
  // Kolom deskriptif mahal (nama ONU VSOL GPON): polling pertama, Sinkron, atau bersama optik tiap 30 menit.
  const details =
    !prev || full || (optical && (!prev.detailsAt || Date.now() - Date.parse(prev.detailsAt) >= DETAILS_MS));
  try {
    const res = await withTimeout(
      // deadline sedikit sebelum batas polling: walk panjang (Rx) berhenti dan hasil parsialnya tetap dipakai.
      pollVendor(client, d.vendor, {
        ...opts,
        optical,
        details,
        knownDriver: prev?.driver,
        deadline: Date.now() + POLL_BUDGET_MS - 10_000,
      }),
      POLL_BUDGET_MS
    );
    return !prev ? res : optical && res.detailed !== false ? res : mergeOptical(res, prev);
  } finally {
    client.close();
  }
}

/* --- snapshot hasil terakhir di MySQL: halaman tetap cepat setelah server restart --- */

const lastSnapshotSave = new Map<string, number>();
async function saveSnapshot(id: string, sig: string, result: PollResult) {
  const last = lastSnapshotSave.get(id) || 0;
  if (!result.optical && Date.now() - last < 5 * 60_000) return;
  lastSnapshotSave.set(id, Date.now());
  try {
    await getMySQLPool().query(
      `INSERT INTO olt_monitor_snapshots (device_id, sig, polled_at, data) VALUES (?, ?, UTC_TIMESTAMP(), ?)
       ON DUPLICATE KEY UPDATE sig = VALUES(sig), polled_at = VALUES(polled_at), data = VALUES(data)`,
      [id, sigHash(sig), JSON.stringify(result)]
    );
  } catch (err: any) {
    logger.debug(`Gagal menyimpan snapshot OLT ${id}: ${err?.message}`);
  }
}

async function loadSnapshot(id: string, sig: string): Promise<PollResult | null> {
  try {
    const [rows] = await getMySQLPool().query('SELECT sig, data FROM olt_monitor_snapshots WHERE device_id = ?', [id]);
    const r = (rows as Array<{ sig: string; data: string }>)[0];
    if (!r || r.sig !== sigHash(sig)) return null;
    const res = JSON.parse(r.data) as PollResult;
    return res && Array.isArray(res.onus)
      ? { ...res, opticalAt: res.opticalAt ?? res.polledAt, optical: res.optical ?? true }
      : null;
  } catch {
    return null;
  }
}

/** Mulai polling (tidak ditunggu); hasil & error dicatat di entri cache. */
function beginPoll(d: MonitorDevice, sig: string, opts: { ztePhaseBase?: ZtePhaseBase }, full: boolean): Promise<PollResult> {
  const hit = pollCache.get(d.id);
  const prev = hit?.sig === sig ? hit.result : undefined;
  const entry: CacheEntry = { sig, at: hit?.sig === sig ? hit.at : 0, result: prev, error: hit?.sig === sig ? hit.error : undefined };
  pollCache.set(d.id, entry);
  entry.inflight = runPoll(d, opts, prev, full)
    .then((result) => {
      entry.result = result;
      entry.error = undefined;
      entry.at = Date.now();
      void recordPoll(d.id, result);
      void saveSnapshot(d.id, sig, result);
      // Polling pertama yang ringan: langsung lanjut baca optik (Rx/Tx) di latar.
      // (bukan mode penuh: nama baru saja dibaca, opticalAt kosong membuat optik otomatis dibaca).
      // Dimulai langsung (bukan setTimeout) agar permintaan berikutnya langsung melihatnya sebagai "sedang berjalan".
      if (!result.opticalAt && OPTICAL_MS > 0) beginPoll(d, sig, opts, false).catch(() => undefined);
      return result;
    })
    .catch((err: any) => {
      entry.error = err?.message || String(err);
      entry.at = Date.now();
      throw err;
    })
    .finally(() => {
      entry.inflight = undefined;
    });
  return entry.inflight;
}

export interface PollOutcome {
  result: PollResult;
  cached: boolean;
  /** Data yang dikirim adalah data lama; pembacaan baru sedang berjalan di server. */
  refreshing: boolean;
  /** Pembacaan terakhir gagal (data yang tampil adalah hasil sukses sebelumnya). */
  refreshError: string | null;
}

/**
 * Polling dengan cache & penggabungan request yang sedang berjalan.
 * `swr` (stale-while-revalidate): bila ada data lama, langsung dikembalikan dan pembacaan baru
 * berjalan di latar — halaman tidak perlu menunggu SNMP selesai.
 */
export async function pollDevice(
  d: MonitorDevice,
  force = false,
  opts: { ztePhaseBase?: ZtePhaseBase } = {},
  swr = false
): Promise<PollOutcome> {
  const sig = sigOf(d) + '|' + (opts.ztePhaseBase || 'auto');
  let hit = pollCache.get(d.id);
  if (!hit || hit.sig !== sig || (!hit.result && !hit.inflight)) {
    const snap = await loadSnapshot(d.id, sig);
    if (snap && !(hit?.sig === sig && hit.result)) {
      hit = { sig, at: Date.parse(snap.polledAt) || 0, result: snap, inflight: hit?.sig === sig ? hit.inflight : undefined };
      pollCache.set(d.id, hit);
    }
  }
  const out = (result: PollResult, cached: boolean, refreshing: boolean): PollOutcome => ({
    result,
    cached,
    refreshing,
    refreshError: hit?.error || null,
  });
  if (hit && hit.sig === sig) {
    const fresh = Date.now() - hit.at < CACHE_TTL_MS;
    if (hit.inflight) {
      if (swr && hit.result) return out(hit.result, true, true);
      return out(await hit.inflight, false, false);
    }
    // Data masih baru (atau baru saja gagal dibaca — jangan dihujani ulang): pakai cache.
    if (hit.result && !force && fresh) return out(hit.result, true, false);
    if (swr && hit.result) {
      beginPoll(d, sig, opts, force).catch(() => undefined);
      return out(hit.result, true, true);
    }
  }
  const result = await beginPoll(d, sig, opts, force);
  // Optik belum pernah terbaca: pembacaan lanjutan sudah dijadwalkan, beri tahu klien agar memantau.
  return { result, cached: false, refreshing: !result.opticalAt, refreshError: null };
}

/** Hasil polling terakhir di cache (tanpa memicu polling). */
export function cachedResult(id: string): PollResult | null {
  return pollCache.get(id)?.result || null;
}

/** Tandai cache kedaluwarsa (setelah aksi ONU) tanpa membuang hasil lama. */
function staleCache(id: string) {
  const e = pollCache.get(id);
  if (e) e.at = 0;
}

/* ------------------------------ refresh sebagian ONU ------------------------------ */

/** Batas ONU per refresh sebagian (satu halaman tabel = 100). */
export const REFRESH_MAX_ONUS = 200;
const REFRESH_BUDGET_MS = 90_000;
const refreshInflight = new Set<string>();

export interface RefreshOnusResult {
  /** Baris ONU hasil baca ulang (hanya yang diminta & masih ada di OLT). */
  onus: OnuRow[];
  /** Index ONU yang diminta tetapi tidak dijawab OLT (dihapus / tidak terbaca). */
  missing: string[];
  warnings: string[];
  durationMs: number;
  refreshedAt: string;
  pons: PollResult['pons'];
  totals: PollResult['totals'];
}

/**
 * Baca ulang hanya ONU tertentu (mis. yang sedang tampil di tabel) tanpa polling seluruh OLT.
 * Memakai poller vendor yang sama dengan mode scoped SnmpClient: setiap "walk kolom" dijawab dengan GET
 * per index ONU, jadi hasilnya identik dengan polling penuh. Hasil digabung ke cache server.
 */
export async function refreshOnus(
  d: MonitorDevice,
  keys: string[],
  opts: { ztePhaseBase?: ZtePhaseBase } = {}
): Promise<RefreshOnusResult> {
  const sig = sigOf(d) + '|' + (opts.ztePhaseBase || 'auto');
  let entry = pollCache.get(d.id);
  if (!entry?.result || entry.sig !== sig) {
    const snap = await loadSnapshot(d.id, sig);
    if (snap) {
      entry = { sig, at: Date.parse(snap.polledAt) || 0, result: snap, inflight: entry?.sig === sig ? entry.inflight : undefined };
      pollCache.set(d.id, entry);
    }
  }
  const prev = entry?.result;
  if (!entry || !prev) throw new HttpError(409, 'Belum ada data polling OLT ini. Muat daftar ONU terlebih dahulu.');

  const wanted = [...new Set(keys)];
  const byKey = new Map(prev.onus.map((o) => [o.key, o]));
  const rows = wanted.map((k) => byKey.get(k)).filter((o): o is OnuRow => !!o);
  if (!rows.length) throw badRequest('ONU yang diminta tidak ada di data terakhir. Muat ulang daftar ONU.');

  // Index baris per kolom = key ONU. VSOL EPON: tabel optik ber-index { pon, onu } (bukan index auth).
  const scope = rows.flatMap((o) => {
    if (prev.driver !== 'vsol-epon') return [o.key];
    const pon = /(\d+)$/.exec(o.pon)?.[1];
    return pon ? [o.key, `${pon}.${o.onuId}`] : [o.key];
  });

  if (refreshInflight.has(d.id)) throw new HttpError(429, 'Refresh ONU di OLT ini sedang berjalan. Tunggu sebentar.');
  refreshInflight.add(d.id);
  const started = Date.now();
  const base = new SnmpClient({ host: d.host, port: d.port, community: d.community, version: d.version });
  const client = base.scoped(scope);
  try {
    const res = await withTimeout(
      pollVendor(client, d.vendor, {
        ...opts,
        optical: true,
        details: true,
        knownDriver: prev.driver,
        deadline: Date.now() + REFRESH_BUDGET_MS - 5000,
      }),
      REFRESH_BUDGET_MS
    );
    const want = new Set(rows.map((o) => o.key));
    const got = new Map(res.onus.filter((o) => want.has(o.key)).map((o) => [o.key, o]));
    const missing = rows.map((o) => o.key).filter((k) => !got.has(k));

    // Gabung ke cache (data terbaru yang sama dipakai auto-refresh berikutnya), kecuali OLT dikonfigurasi ulang.
    const cur = pollCache.get(d.id);
    let merged = prev;
    if (got.size && cur?.sig === sig && cur.result) {
      const onus = cur.result.onus.map((o) => got.get(o.key) ?? o);
      merged = { ...cur.result, onus, ...summarize(onus) };
      cur.result = merged;
    }
    const warnings = res.warnings.filter((w) => !/^Tidak ada data ONU|^Profil MIB C-Data terpakai/.test(w));
    return {
      onus: [...got.values()],
      missing,
      warnings,
      durationMs: Date.now() - started,
      refreshedAt: new Date().toISOString(),
      pons: merged.pons,
      totals: merged.totals,
    };
  } finally {
    client.close();
    base.close();
    refreshInflight.delete(d.id);
  }
}

/* ------------------------------ aksi ONU ------------------------------ */

export async function onuAction(
  d: MonitorDevice,
  key: string,
  action: OnuAction,
  name?: string
): Promise<{ row: OnuRow; message: string }> {
  if (!d.writeCommunity) {
    throw badRequest('Community SNMP tulis (read-write) belum diisi. Buka Edit OLT dan isi "Community SNMP tulis".');
  }
  // Baris ONU diambil dari hasil polling (bukan dari klien) agar OID tujuan pasti valid.
  const { result } = await pollDevice(d, false);
  const row = result.onus.find((o) => o.key === key);
  if (!row) throw badRequest('ONU tidak ditemukan pada polling terakhir. Refresh lalu coba lagi.');
  if (!ACTIONS_BY_DRIVER[result.driver]?.includes(action)) {
    throw badRequest(`Aksi "${ACTION_LABEL[action]}" belum didukung untuk OLT ini (${result.driver}).`);
  }
  // Reboot dikirim OLT ke ONU (OMCI/OAM): ONU yang tidak online tidak bisa menerimanya.
  if (action === 'reboot' && row.status !== 'online') {
    throw badRequest(`ONU ${row.pon}:${row.onuId} sedang ${row.statusText || row.status}: reboot hanya bisa untuk ONU online.`);
  }
  const client = new SnmpClient({ host: d.host, port: d.port, community: d.writeCommunity, version: d.version, timeoutMs: 8000, retries: 0 });
  try {
    await withTimeout(runOnuAction(client, result.driver, row, action, name), 20_000);
  } catch (err: any) {
    if (/GeneralError|genErr/i.test(String(err?.message || err))) {
      throw new HttpError(
        502,
        `OLT menjawab GeneralError untuk ${ACTION_LABEL[action].toLowerCase()} ${row.pon}:${row.onuId}: perintah diterima tetapi gagal dijalankan OLT (mis. ONU tidak merespons manajemen OLT, atau firmware tidak mendukung lewat SNMP).`
      );
    }
    throw err;
  } finally {
    client.close();
  }
  if (action === 'rename' && name) row.name = name;
  staleCache(d.id);
  return { row, message: `${ACTION_LABEL[action]} ${row.pon}:${row.onuId} berhasil dikirim ke OLT.` };
}

/* ------------------------------ port & info ------------------------------ */

export async function portsAndInfo(d: MonitorDevice) {
  const client = new SnmpClient({ host: d.host, port: d.port, community: d.community, version: d.version });
  try {
    return await withTimeout(
      (async () => {
        const info = await readInfo(client);
        const pons = cachedResult(d.id)?.pons || [];
        const { ports, warnings } = await readPorts(d.id, client, pons);
        portsCache.set(d.id, { at: Date.now(), ports });
        return { info, ports, warnings, readAt: new Date().toISOString() };
      })(),
      90_000
    );
  } finally {
    client.close();
  }
}

/** Daftar port terakhir per OLT: sumber kebenaran untuk detail & aksi port (bukan data dari klien). */
const portsCache = new Map<string, { at: number; ports: PortRow[] }>();

async function findPort(d: MonitorDevice, ifIndex: number, name: string): Promise<PortRow> {
  const pick = (ports: PortRow[]) =>
    ports.find((p) => (ifIndex > 0 ? p.ifIndex === ifIndex : p.ifIndex <= 0 && p.name === name));
  const hit = portsCache.get(d.id);
  let port = hit && Date.now() - hit.at < 30 * 60_000 ? pick(hit.ports) : undefined;
  if (!port) port = pick((await portsAndInfo(d)).ports);
  if (!port) throw badRequest('Port tidak ditemukan pada pembacaan terakhir. Refresh daftar port lalu coba lagi.');
  return port;
}

export async function portDetail(d: MonitorDevice, ifIndex: number, name: string) {
  const port = await findPort(d, ifIndex, name);
  const client = new SnmpClient({ host: d.host, port: d.port, community: d.community, version: d.version });
  try {
    const detail = await withTimeout(readPortDetail(client, d.id, d.vendor, port), 45_000);
    const onu = port.kind === 'pon' ? (cachedResult(d.id)?.pons || []).find((p) => p.pon === port.onu?.pon) || port.onu : null;
    return { ...detail, kind: port.kind, onu };
  } finally {
    client.close();
  }
}

export async function portAction(d: MonitorDevice, ifIndex: number, name: string, action: PortAction) {
  if (!d.writeCommunity) {
    throw badRequest('Community SNMP tulis (read-write) belum diisi. Buka Edit OLT dan isi "Community SNMP tulis".');
  }
  const port = await findPort(d, ifIndex, name);
  const client = new SnmpClient({ host: d.host, port: d.port, community: d.writeCommunity, version: d.version, timeoutMs: 8000, retries: 0 });
  let via: string;
  try {
    via = await withTimeout(setPortAdmin(client, d.vendor, port, action), 20_000);
  } finally {
    client.close();
  }
  portsCache.delete(d.id);
  staleCache(d.id);
  return { port, via, message: `Port ${port.name} ${action === 'enable' ? 'diaktifkan' : 'dinonaktifkan'} (${via}).` };
}

/* ------------------------------ database VLAN ------------------------------ */

const vlanCache = new Map<string, { at: number; data: VlanResult }>();
const vlanInflight = new Map<string, Promise<VlanResult>>();
const VLAN_TTL_MS = 2 * 60_000;

/** Database VLAN OLT (cache 2 menit + dedupe; ?force=1 baca ulang). */
export async function vlanDb(d: MonitorDevice, force = false): Promise<VlanResult & { cached: boolean }> {
  const hit = vlanCache.get(d.id);
  if (!force && hit && Date.now() - hit.at < VLAN_TTL_MS) return { ...hit.data, cached: true };
  let p = vlanInflight.get(d.id);
  if (!p) {
    p = (async () => {
      const client = new SnmpClient({ host: d.host, port: d.port, community: d.community, version: d.version });
      try {
        const data = await withTimeout(readVlans(client, d.id, d.vendor), 120_000);
        vlanCache.set(d.id, { at: Date.now(), data });
        return data;
      } finally {
        client.close();
      }
    })().finally(() => vlanInflight.delete(d.id));
    vlanInflight.set(d.id, p);
  }
  return { ...(await p), cached: false };
}

/* ------------------------------ ONU belum teregister ------------------------------ */

const unregCache = new Map<string, { at: number; data: UnregisteredResult & { registeredSerials: string[] } }>();
const unregInflight = new Map<string, Promise<UnregisteredResult & { registeredSerials: string[] }>>();

/**
 * Daftar ONU autofind / unconfigured. Cache 15 detik + dedupe. SN yang ternyata sudah terdaftar
 * (entri autofind basi di sebagian firmware) dikembalikan di registeredSerials agar UI bisa menandainya.
 */
export async function unregisteredOnus(d: MonitorDevice, force = false) {
  const hit = unregCache.get(d.id);
  if (!force && hit && Date.now() - hit.at < 15_000) return { ...hit.data, cached: true };
  let p = unregInflight.get(d.id);
  if (!p) {
    p = (async () => {
      const client = new SnmpClient({ host: d.host, port: d.port, community: d.community, version: d.version });
      try {
        const res = await withTimeout(readUnregistered(client, d.vendor, cachedResult(d.id)?.driver || 'none'), 90_000);
        const known = new Set((cachedResult(d.id)?.onus || []).map((o) => o.serial.toUpperCase()).filter(Boolean));
        const data = { ...res, registeredSerials: res.onus.map((o) => o.serial).filter((s) => known.has(s.toUpperCase())) };
        unregCache.set(d.id, { at: Date.now(), data });
        return data;
      } finally {
        client.close();
      }
    })().finally(() => unregInflight.delete(d.id));
    unregInflight.set(d.id, p);
  }
  return { ...(await p), cached: false };
}

/* ------------------------------ registrasi & konfigurasi ONU (ZTE C3xx) ------------------------------ */

function assertZteC3(d: MonitorDevice) {
  const drv = cachedResult(d.id)?.driver;
  if (d.vendor !== 'zte' || (drv && drv !== 'zte')) {
    throw badRequest('Registrasi/konfigurasi ONU lewat aplikasi saat ini hanya untuk OLT ZTE C3xx (C300/C320).');
  }
}

function needWrite(d: MonitorDevice) {
  if (!d.writeCommunity) {
    throw badRequest('Community SNMP tulis (read-write) belum diisi. Buka Edit OLT dan isi "Community SNMP tulis".');
  }
}

const readClient = (d: MonitorDevice) => new SnmpClient({ host: d.host, port: d.port, community: d.community, version: d.version });
const writeClient = (d: MonitorDevice) =>
  new SnmpClient({ host: d.host, port: d.port, community: d.writeCommunity, version: d.version, timeoutMs: 10_000, retries: 0 });

/** Opsi registrasi per PON: cache 2 menit (dibaca ulang saat registrasi). */
const regOptCache = new Map<string, { at: number; data: ZteRegisterOptions }>();
/** Kartu bridge service-port per OLT+slot (tidak berubah kecuali kartu dipindah). */
const bridgeCardCache = new Map<string, number>();

/** Opsi form registrasi/konfigurasi satu PON (read-only): ONU ID kosong, profil, VLAN/IP profile, tipe ONU. */
export async function zteRegisterOptions(d: MonitorDevice, ifIndex: number, ponName: string, force = false): Promise<ZteRegisterOptions> {
  assertZteC3(d);
  const pos = zteIfIndexToPos(ifIndex);
  if (!pos) throw badRequest('PON tidak valid.');
  const ck = `${d.id}:${ifIndex}`;
  const hit = regOptCache.get(ck);
  if (!force && hit && Date.now() - hit.at < 120_000) return { ...hit.data, pon: ponName || hit.data.pon };
  const client = readClient(d);
  try {
    const data = await withTimeout(readZteRegisterOptions(client, ifIndex, ponName), 90_000);
    regOptCache.set(ck, { at: Date.now(), data });
    if (data.bridgeCard !== null) bridgeCardCache.set(`${d.id}:${pos.slot}`, data.bridgeCard);
    return data;
  } finally {
    client.close();
  }
}

export interface ZteRegisterRequest {
  ifIndex: number;
  onuId: number;
  sn: string;
  type: string;
  /** Nama lengkap (ODP_NAMA) sudah dirangkai oleh route. */
  name: string;
  description?: string;
  tconts: ZteTcont[];
  gems: ZteGem[];
  servicePorts: ZteServicePort[];
  services: ZteOnuService[];
  wans: ZteWan[];
  save?: boolean;
}

function checkProfiles(
  opt: ZteRegisterOptions,
  cfg: { tconts: ZteTcont[]; gems: ZteGem[]; wans: ZteWan[] }
) {
  for (const t of cfg.tconts) if (!opt.bwProfiles.some((p) => p.index === t.profile)) throw badRequest(`T-CONT ${t.id}: profil bandwidth tidak ada di OLT.`);
  for (const g of cfg.gems)
    for (const v of [g.up, g.down])
      if (v && !opt.trafficProfiles.some((p) => p.index === v)) throw badRequest(`GEM ${g.id}: profil trafik tidak ada di OLT.`);
  for (const w of cfg.wans) {
    if (!opt.vlanProfiles.some((v) => v.name === w.vlanProfile)) throw badRequest(`WAN ${w.id}: VLAN profile tidak ada di OLT.`);
    if (w.mode === 'static' && !opt.ipProfiles.some((v) => v.name === w.ipProfile))
      throw badRequest(`WAN ${w.id}: IP profile tidak ada di OLT.`);
  }
}

/**
 * Daftarkan ONU ZTE C3xx lewat SNMP SET. Semua masukan dicek ulang ke OLT (SN masih di daftar
 * unconfigured PON yang sama, ONU ID kosong, profil & VLAN/IP profile ada) sebelum SET pertama.
 */
export async function zteRegisterOnu(d: MonitorDevice, r: ZteRegisterRequest): Promise<ZteRegisterRunResult & { pon: string }> {
  assertZteC3(d);
  needWrite(d);
  const unreg = await unregisteredOnus(d, true);
  const hit = unreg.onus.find((o) => o.key.split('.')[0] === String(r.ifIndex) && o.serial.toUpperCase() === r.sn.toUpperCase());
  if (!hit) throw badRequest(`SN ${r.sn} tidak ada lagi di daftar ONU belum teregister pada PON ini. Refresh daftar lalu coba lagi.`);
  const opt = await zteRegisterOptions(d, r.ifIndex, hit.pon, true);
  if (!opt.freeIds.includes(r.onuId)) throw badRequest(`ONU ID ${r.onuId} sudah dipakai di ${hit.pon}.`);
  checkProfiles(opt, r);
  if (opt.bridgeCard === null) {
    throw badRequest('Indeks service-port untuk slot ini belum bisa dideteksi (belum ada ONU dengan service-port di slot ini).');
  }
  const input: ZteRegisterInput = { ...r, bridgeCard: opt.bridgeCard };
  const errs = validateZteRegister(input);
  if (errs.length) throw badRequest(errs.join(' '));
  const client = writeClient(d);
  try {
    const res = await withTimeout(runZteRegister(client, input, { rollback: true, save: r.save }), 180_000);
    return { ...res, pon: hit.pon };
  } finally {
    client.close();
    unregCache.delete(d.id);
    regOptCache.delete(`${d.id}:${r.ifIndex}`);
    staleCache(d.id);
  }
}

/** Konteks ONU dari key monitoring ("ifIndex.onu"), termasuk kartu bridge service-port slotnya. */
async function onuCtx(d: MonitorDevice, key: string): Promise<ZteOnuCtx & { pon: string }> {
  const [i, o] = key.split('.').map(Number);
  const pos = zteIfIndexToPos(i);
  if (!pos || !Number.isInteger(o) || o < 1 || o > 128 || key.split('.').length !== 2) throw badRequest('Index ONU tidak valid.');
  const row = (cachedResult(d.id)?.onus || []).find((x) => x.key === key);
  const pon = row?.pon || `gpon-olt_1/${pos.slot}/${pos.port}`;
  let card = bridgeCardCache.get(`${d.id}:${pos.slot}`);
  if (card === undefined) {
    const client = readClient(d);
    try {
      const c = await withTimeout(readZteBridgeCard(client, pos.slot), 90_000);
      if (c === null) throw badRequest('Indeks service-port untuk slot ini belum bisa dideteksi.');
      card = c;
      bridgeCardCache.set(`${d.id}:${pos.slot}`, c);
    } finally {
      client.close();
    }
  }
  return { ifIndex: i, onuId: o, card, pon };
}

function defaultTrafficOf(opt: ZteRegisterOptions | undefined): number | null {
  return opt?.trafficProfiles.find((p) => p.name.toLowerCase() === 'default')?.index ?? null;
}

/** Konfigurasi satu ONU (T-CONT, GEM, service-port, service, WAN) dibaca langsung dari OLT. */
export async function zteOnuConfig(d: MonitorDevice, key: string): Promise<ZteOnuConfig & { pon: string }> {
  assertZteC3(d);
  const x = await onuCtx(d, key);
  const opt = await zteRegisterOptions(d, x.ifIndex, x.pon);
  const client = readClient(d);
  try {
    const cfg = await withTimeout(readZteOnuConfig(client, x, defaultTrafficOf(opt)), 90_000);
    return { ...cfg, pon: x.pon };
  } finally {
    client.close();
  }
}

export interface ZteItemChangeRequest {
  kind: ZteItemKind | 'identity';
  op: ZteItemOp;
  /** ID item lama (update/delete). */
  id?: number;
  item?: any;
}

/**
 * Ubah satu item konfigurasi ONU. Kondisi terkini dibaca ulang dari OLT (bukan dari klien), lalu
 * konfigurasi hasil perubahan divalidasi silang (referensi T-CONT/GEM/VLAN) sebelum SET.
 */
export async function zteChangeOnuItem(
  d: MonitorDevice,
  key: string,
  r: ZteItemChangeRequest
): Promise<ZteItemChangeResult & { config: ZteOnuConfig; label: string }> {
  assertZteC3(d);
  needWrite(d);
  const x = await onuCtx(d, key);
  const opt = await zteRegisterOptions(d, x.ifIndex, x.pon);
  const ctx: ZteOnuCtx = { ...x, defaultTraffic: defaultTrafficOf(opt) };
  const rc = readClient(d);
  let cur: ZteOnuConfig;
  try {
    cur = await withTimeout(readZteOnuConfig(rc, ctx, ctx.defaultTraffic ?? null), 90_000);
  } finally {
    rc.close();
  }
  const wc = writeClient(d);
  try {
    if (r.kind === 'identity') {
      if (r.op !== 'update') throw badRequest('Identitas ONU hanya bisa diubah.');
      const name = String(r.item?.name || '');
      const description = String(r.item?.description || '');
      if (!name || name.length > 64 || !/^[A-Za-z0-9_.\-:/@#]+$/.test(name)) throw badRequest('Nama ONU wajib, maks 64 karakter, tanpa spasi.');
      if (description && (description.length > 64 || !/^[\x21-\x7e]+$/.test(description)))
        throw badRequest('Deskripsi maks 64 karakter, tanpa spasi.');
      const vbs = identityUpdate(ctx, cur.identity, { name, description });
      if (vbs.length) await wc.set(vbs);
      const config = { ...cur, identity: { ...cur.identity, name, description } };
      return { ok: true, method: vbs.length ? 'inplace' : 'none', message: vbs.length ? 'Identitas ONU diperbarui.' : 'Tidak ada perubahan.', config, label: `name ${name}` };
    }
    const listKey = { tcont: 'tconts', gem: 'gems', servicePort: 'servicePorts', service: 'services', wan: 'wans' }[r.kind] as
      | 'tconts'
      | 'gems'
      | 'servicePorts'
      | 'services'
      | 'wans';
    if (!listKey) throw badRequest('Jenis item tidak valid.');
    const list = cur[listKey] as { id: number }[];
    const before = r.op === 'create' ? null : list.find((it) => it.id === r.id);
    if (r.op !== 'create' && !before) throw badRequest('Item tidak ditemukan di OLT (mungkin sudah berubah). Muat ulang konfigurasi.');
    const after = r.op === 'delete' ? null : r.item;
    if (after) {
      if (r.op === 'create' && list.some((it) => it.id === after.id)) throw badRequest(`ID ${after.id} sudah dipakai.`);
      if (r.op === 'update' && after.id !== before!.id) throw badRequest('ID item tidak bisa diubah; hapus lalu tambah baru.');
    }
    // Konfigurasi hasil perubahan harus tetap konsisten.
    const next = { ...cur, [listKey]: [...list.filter((it) => it.id !== (before?.id ?? -1)), ...(after ? [after] : [])] } as ZteOnuConfig;
    const errs = validateZteConfigSet(next, {
      // WAN yang sudah ada di OLT: password kosong = tidak diubah. WAN baru wajib password.
      requirePasswordFor: (w) => !cur.wans.some((o) => o.id === w.id && o.hasPassword),
    });
    if (r.op === 'delete') {
      // Item lain yang masih memakai item ini membuat OLT menolak; beri pesan jelas lebih dulu.
      const refs: string[] = [];
      if (r.kind === 'tcont') cur.gems.filter((g) => g.tcont === before!.id).forEach((g) => refs.push(`GEM ${g.id}`));
      if (r.kind === 'gem') {
        cur.servicePorts.filter((s) => s.vport === before!.id).forEach((s) => refs.push(`service-port ${s.id}`));
        cur.services.filter((s) => s.gem === before!.id).forEach((s) => refs.push(`service ${s.name}`));
      }
      if (r.kind === 'servicePort') cur.services.filter((s) => s.vlan === (before as ZteServicePort).userVlan).forEach((s) => refs.push(`service ${s.name}`));
      if (refs.length) throw badRequest(`Masih dipakai oleh ${refs.join(', ')}. Hapus itu lebih dulu.`);
    } else if (errs.length) {
      throw badRequest(errs.join(' '));
    }
    if (after) checkProfiles(opt, { tconts: r.kind === 'tcont' ? [after] : [], gems: r.kind === 'gem' ? [after] : [], wans: r.kind === 'wan' ? [after] : [] });
    const wanTable = r.kind === 'wan' ? ((before as any)?.table ?? cur.wans[0]?.table ?? 'c6') : 'c6';
    let res: ZteItemChangeResult;
    try {
      res = await withTimeout(applyZteItemChange(wc, ctx, r.kind, r.op, before, after, wanTable), 60_000);
    } catch (err) {
      if (err instanceof ZteChangeRefused) throw badRequest(err.message);
      throw err;
    }
    const rc2 = readClient(d);
    try {
      await new Promise((ok) => setTimeout(ok, 1500));
      const config = await withTimeout(readZteOnuConfig(rc2, ctx, ctx.defaultTraffic ?? null), 90_000);
      const it = (after || before) as any;
      return { ...res, config, label: `${r.op} ${r.kind} ${it?.id ?? ''}` };
    } finally {
      rc2.close();
    }
  } finally {
    wc.close();
    staleCache(d.id);
  }
}

/* ------------------------------ polling latar belakang ------------------------------ */

/** Interval polling otomatis per OLT (menit). 0 = mati. */
const BG_INTERVAL_MS = Math.max(0, Number(process.env.OLT_MONITOR_POLL_MIN ?? 5)) * 60_000;
let bgTimer: NodeJS.Timeout | null = null;
let bgRunning = false;
let lastPrune = 0;

async function backgroundTick() {
  if (bgRunning) return;
  bgRunning = true;
  try {
    const devices = await listDevices();
    // Satu OLT per giliran: tidak membebani server & OLT.
    for (const d of devices) {
      const e = pollCache.get(d.id);
      if (e?.inflight || (e && Date.now() - e.at < BG_INTERVAL_MS)) continue;
      await pollDevice(d, false).catch((err) => logger.debug(`Polling latar OLT ${d.name} gagal: ${err?.message}`));
    }
    if (Date.now() - lastPrune > 6 * 3600_000) {
      lastPrune = Date.now();
      await pruneHistory().catch((err) => logger.warn(`Pruning riwayat OLT gagal: ${err?.message}`));
    }
  } catch (err: any) {
    logger.warn(`Polling latar Monitoring OLT gagal: ${err?.message || err}`);
  } finally {
    bgRunning = false;
  }
}

/** Mulai polling berkala (riwayat redaman & status tetap tercatat walau halaman tidak dibuka). */
export function startOltMonitorScheduler(): void {
  if (!BG_INTERVAL_MS || bgTimer) return;
  bgTimer = setInterval(() => void backgroundTick(), 60_000);
  bgTimer.unref();
  setTimeout(() => void backgroundTick(), 30_000).unref();
  // Pindahkan riwayat redaman format lama (bila masih ada) ke format ringkas.
  setTimeout(() => void migrateLegacyRxHistory(), 10_000).unref();
  logger.info(`Monitoring OLT: polling latar tiap ${BG_INTERVAL_MS / 60_000} menit aktif.`);
}

export function stopOltMonitorScheduler(): void {
  if (bgTimer) clearInterval(bgTimer);
  bgTimer = null;
}

/** Ringkasan polling terakhir (untuk kartu daftar OLT) tanpa memicu polling baru. */
export function lastSummary(id: string) {
  const e = pollCache.get(id);
  if (!e) return null;
  return {
    at: new Date(e.at).toISOString(),
    error: e.error || null,
    totals: e.result?.totals || null,
    sysName: e.result?.system.sysName || '',
    sysDescr: e.result?.system.sysDescr || '',
    uptimeSec: e.result?.system.uptimeSec ?? null,
    driver: e.result?.driver || null,
    polling: Boolean(e.inflight),
  };
}

/** Diagnosa SNMP: tabel ONU mana yang dijawab OLT. */
export async function diagnoseDevice(d: MonitorDevice) {
  const client = new SnmpClient({ host: d.host, port: d.port, community: d.community, version: d.version });
  try {
    return await withTimeout(diagnose(client, d.vendor), 110_000);
  } finally {
    client.close();
  }
}

/** Tes cepat: baca sysDescr/sysName saja. */
export async function testDevice(d: Pick<MonitorDevice, 'host' | 'port' | 'version' | 'community'>) {
  const client = new SnmpClient({ ...d, timeoutMs: 3000, retries: 0 });
  const start = Date.now();
  try {
    const sys = await readSystem(client);
    return { ok: true, latencyMs: Date.now() - start, system: sys };
  } finally {
    client.close();
  }
}
