import { getMySQLPool as realPool } from '../../mysql.js';
import { logger } from '../../logger.js';
import type { OnuRow, OnuStatus, PollResult } from './vendors.js';
import { compactSeries, fromCenti, isGap, stepRx, toCenti, type RxPoint, type RxTrack } from './rxSampler.js';

/* ------------------------------------------------------------------ *
 *  Riwayat Monitoring OLT (MySQL):
 *   - olt_onu_state      : status terakhir per ONU → ONU baru / hilang, terakhir online/offline.
 *   - olt_onu_events     : perubahan status (online → LOS, dsb.) → "Riwayat status".
 *   - olt_onu_rx_ref     : nomor ringkas per ONU (device_id + onu_key → id).
 *   - olt_onu_rx_samples : sampel Rx/Tx (dBm×100) → grafik "Riwayat redaman". Hanya disimpan
 *                          bila nilai berubah / heartbeat / ONU offline (lihat rxSampler.ts).
 *  Waktu disimpan UTC ('YYYY-MM-DD HH:MM:SS'), dikirim ke klien sebagai ISO.
 * ------------------------------------------------------------------ */

/** Jarak minimal antar siklus sampel redaman per OLT. */
const RX_SAMPLE_MS = Math.max(5, Number(process.env.OLT_MONITOR_RX_SAMPLE_MIN) || 30) * 60_000;
/** Perubahan minimal (dB) agar sampel baru disimpan. */
const RX_DELTA_DB = Math.min(5, Math.max(0.05, Number(process.env.OLT_MONITOR_RX_DELTA_DB) || 0.5));
/** Sampel tetap disimpan tiap rentang ini walau nilai tidak berubah. */
const RX_HEARTBEAT_MS = Math.max(RX_SAMPLE_MS, (Number(process.env.OLT_MONITOR_RX_HEARTBEAT_MIN) || 360) * 60_000);
const SAMPLER = { deltaDb: RX_DELTA_DB, heartbeatMs: RX_HEARTBEAT_MS };
/** Tabel lama (sebelum format ringkas): dipindahkan otomatis lalu dihapus. */
const LEGACY_RX_TABLE = 'olt_onu_rx_history';
/** Lama penyimpanan riwayat (hari). */
export const HISTORY_DAYS = Math.min(365, Math.max(7, Number(process.env.OLT_MONITOR_HISTORY_DAYS) || 90));
/** ONU dianggap "baru" bila pertama terlihat dalam rentang ini. */
const NEW_WINDOW_MS = 24 * 3600_000;
/** ONU yang terlihat dalam rentang ini sejak pencatatan pertama OLT dianggap bagian data awal. */
const BASELINE_GRACE_MS = 15 * 60_000;
const CHUNK = 400;

export type TrackedStatus = OnuStatus | 'missing';

export interface OnuStateInfo {
  firstSeen: string | null;
  lastSeen: string | null;
  lastOnline: string | null;
  lastOffline: string | null;
  /** Awal sesi online sekarang (uptime ONU). null = offline, atau online sejak sebelum dipantau (pakai firstSeen). */
  onlineSince: string | null;
  isNew: boolean;
}

export interface MissingOnu {
  key: string;
  pon: string;
  onuId: number;
  name: string;
  serial: string;
  lastStatus: string;
  lastSeen: string | null;
  lastOnline: string | null;
}

/** Hanya untuk test: ganti pool MySQL dengan tiruan. */
let poolOverride: any = null;
export function __setHistoryPoolForTests(p: any) {
  poolOverride = p;
}
const getMySQLPool = (): any => poolOverride || realPool();

const toSql = (d: Date) => d.toISOString().slice(0, 19).replace('T', ' ');
const fromSql = (s: unknown): string | null => (s ? `${String(s).replace(' ', 'T')}Z` : null);

interface StateRow {
  onu_key: string;
  pon: string;
  onu_id: number;
  name: string;
  serial: string;
  status: string;
  first_seen: string;
  last_seen: string;
  last_online: string | null;
  last_offline: string | null;
  online_since: string | null;
}

const lastRxSample = new Map<string, number>();
/** Perekaman per OLT dijalankan berurutan agar status tidak saling timpa. */
const chains = new Map<string, Promise<void>>();

/** Simpan hasil polling ke riwayat. Tidak pernah melempar (riwayat bukan jalur kritis). */
export function recordPoll(deviceId: string, result: PollResult): Promise<void> {
  const prev = chains.get(deviceId) || Promise.resolve();
  const next = prev
    .then(() => doRecord(deviceId, result))
    .catch((err) => logger.warn(`Riwayat OLT ${deviceId} gagal disimpan: ${err?.message || err}`));
  chains.set(deviceId, next);
  return next;
}

async function doRecord(deviceId: string, result: PollResult): Promise<void> {
  // OLT tidak mengembalikan ONU (mis. SNMP view salah) → jangan tandai semua ONU "hilang".
  if (!result.onus.length) return;
  const pool = getMySQLPool();
  const now = new Date(result.polledAt);
  const nowSql = toSql(now);
  const [rows] = await pool.query('SELECT * FROM olt_onu_state WHERE device_id = ?', [deviceId]);
  const state = new Map<string, StateRow>((rows as StateRow[]).map((r) => [r.onu_key, r]));

  const upserts: any[][] = [];
  const events: any[][] = [];
  const seen = new Set<string>();
  for (const o of result.onus) {
    seen.add(o.key);
    const p = state.get(o.key);
    const online = o.status === 'online';
    const wasOnline = p?.status === 'online';
    const lastOnline = online ? nowSql : (p?.last_online ?? null);
    const lastOffline = !online && (wasOnline || !p) ? nowSql : (p?.last_offline ?? null);
    // Awal sesi online: saat terlihat berpindah ke online (ketelitian = jarak polling). ONU yang sudah online
    // pada pencatatan pertama OLT tidak diketahui kapan mulai online → NULL.
    const onlineSince = !online ? null : wasOnline ? (p?.online_since ?? null) : p || state.size > 0 ? nowSql : null;
    upserts.push([
      deviceId,
      o.key.slice(0, 96),
      o.pon.slice(0, 48),
      o.onuId,
      (o.name || '').slice(0, 128),
      (o.serial || '').slice(0, 64),
      o.status,
      o.rxPower,
      p?.first_seen ?? nowSql,
      nowSql,
      lastOnline,
      lastOffline,
      onlineSince,
    ]);
    if (p && p.status !== o.status) {
      const detail = o.status !== 'online' && o.lastDown ? `Terakhir down: ${o.lastDown}` : null;
      events.push([deviceId, o.key.slice(0, 96), nowSql, p.status, o.status, detail?.slice(0, 255) ?? null]);
    } else if (!p) {
      events.push([deviceId, o.key.slice(0, 96), nowSql, 'new', o.status, 'ONU pertama kali terlihat']);
    }
  }
  // ONU yang sebelumnya ada tapi tidak muncul lagi di OLT.
  const gone: string[] = [];
  for (const [k, p] of state) {
    if (seen.has(k) || p.status === 'missing') continue;
    gone.push(k);
    events.push([deviceId, k, nowSql, p.status, 'missing', 'ONU tidak lagi terdaftar di OLT']);
  }

  for (let i = 0; i < upserts.length; i += CHUNK) {
    await pool.query(
      `INSERT INTO olt_onu_state
         (device_id, onu_key, pon, onu_id, name, serial, status, rx, first_seen, last_seen, last_online, last_offline,
          online_since)
       VALUES ?
       ON DUPLICATE KEY UPDATE pon=VALUES(pon), onu_id=VALUES(onu_id), name=VALUES(name), serial=VALUES(serial),
         status=VALUES(status), rx=VALUES(rx), last_seen=VALUES(last_seen),
         last_online=VALUES(last_online), last_offline=VALUES(last_offline), online_since=VALUES(online_since)`,
      [upserts.slice(i, i + CHUNK)]
    );
  }
  for (let i = 0; i < gone.length; i += CHUNK) {
    await pool.query("UPDATE olt_onu_state SET status = 'missing' WHERE device_id = ? AND onu_key IN (?)", [
      deviceId,
      gone.slice(i, i + CHUNK),
    ]);
  }
  for (let i = 0; i < events.length; i += CHUNK) {
    await pool.query('INSERT INTO olt_onu_events (device_id, onu_key, ts, from_status, to_status, detail) VALUES ?', [
      events.slice(i, i + CHUNK),
    ]);
  }

  // Siklus sampel redaman. Polling ringan membawa nilai Rx lama (disalin): hanya dari polling yang membaca optik.
  const last = lastRxSample.get(deviceId) || 0;
  if (result.optical !== false && now.getTime() - last >= RX_SAMPLE_MS) {
    await recordRxCycle(deviceId, result.onus, now.getTime());
    lastRxSample.set(deviceId, now.getTime());
  }
}

/* ---------------- Riwayat redaman (format ringkas) ---------------- */

/** device → (onu_key → id ringkas). */
const refCache = new Map<string, Map<string, number>>();
/** device → (onu_key → jejak penyaring). Dimuat dari DB saat pertama dipakai. */
const rxTracks = new Map<string, Map<string, RxTrack>>();

async function loadRefs(deviceId: string): Promise<Map<string, number>> {
  let m = refCache.get(deviceId);
  if (m) return m;
  const [rows] = await getMySQLPool().query('SELECT id, onu_key FROM olt_onu_rx_ref WHERE device_id = ?', [deviceId]);
  m = new Map((rows as any[]).map((r) => [String(r.onu_key), Number(r.id)]));
  refCache.set(deviceId, m);
  return m;
}

async function ensureRefs(deviceId: string, keys: string[]): Promise<Map<string, number>> {
  const m = await loadRefs(deviceId);
  const missing = [...new Set(keys)].filter((k) => !m.has(k));
  const pool = getMySQLPool();
  for (let i = 0; i < missing.length; i += CHUNK) {
    const part = missing.slice(i, i + CHUNK);
    await pool.query('INSERT IGNORE INTO olt_onu_rx_ref (device_id, onu_key) VALUES ?', [
      part.map((k) => [deviceId, k]),
    ]);
    const [rows] = await pool.query('SELECT id, onu_key FROM olt_onu_rx_ref WHERE device_id = ? AND onu_key IN (?)', [
      deviceId,
      part,
    ]);
    for (const r of rows as any[]) m.set(String(r.onu_key), Number(r.id));
  }
  return m;
}

const rowToPoint = (r: any): RxPoint => ({
  t: Date.parse(fromSql(r.ts) || ''),
  rx: fromCenti(r.rx),
  tx: fromCenti(r.tx),
  oltRx: fromCenti(r.olt_rx),
});

/** Jejak per ONU: titik tersimpan terakhir dari DB (agar restart server tidak menulis ulang semua ONU). */
async function loadTracks(deviceId: string): Promise<Map<string, RxTrack>> {
  let m = rxTracks.get(deviceId);
  if (m) return m;
  m = new Map();
  const refs = await loadRefs(deviceId);
  const byId = new Map([...refs].map(([k, id]) => [id, k]));
  const ids = [...byId.keys()];
  const pool = getMySQLPool();
  for (let i = 0; i < ids.length; i += 1000) {
    const part = ids.slice(i, i + 1000);
    const [rows] = await pool.query(
      `SELECT s.ref, s.ts, s.rx, s.tx, s.olt_rx FROM olt_onu_rx_samples s
       JOIN (SELECT ref, MAX(ts) AS mts FROM olt_onu_rx_samples WHERE ref IN (?) GROUP BY ref) x
         ON x.ref = s.ref AND x.mts = s.ts`,
      [part]
    );
    for (const r of rows as any[]) {
      const k = byId.get(Number(r.ref));
      if (k) m.set(k, { last: rowToPoint(r), prev: null });
    }
  }
  rxTracks.set(deviceId, m);
  return m;
}

async function insertSamples(rows: any[][]): Promise<void> {
  const pool = getMySQLPool();
  for (let i = 0; i < rows.length; i += 2000) {
    await pool.query('INSERT IGNORE INTO olt_onu_rx_samples (ref, ts, rx, tx, olt_rx) VALUES ?', [
      rows.slice(i, i + 2000),
    ]);
  }
}

const sampleRow = (ref: number, p: RxPoint) => [
  ref,
  toSql(new Date(p.t)),
  toCenti(p.rx),
  toCenti(p.tx),
  toCenti(p.oltRx),
];

async function recordRxCycle(deviceId: string, onus: OnuRow[], t: number): Promise<void> {
  const tracks = await loadTracks(deviceId);
  const next = new Map<string, RxTrack>();
  const pending: Array<[string, RxPoint]> = [];
  const step = (key: string, cur: RxPoint | null) => {
    const r = stepRx(tracks.get(key), cur, t, SAMPLER);
    next.set(key, r.track);
    for (const p of r.out) pending.push([key, p]);
  };
  for (const o of onus) {
    const key = o.key.slice(0, 96);
    if (next.has(key)) continue;
    const has = o.status === 'online' && (o.rxPower !== null || o.oltRxPower !== null);
    step(key, has ? { t, rx: o.rxPower, tx: o.txPower, oltRx: o.oltRxPower } : null);
  }
  // ONU yang tidak lagi muncul di OLT: tutup garisnya.
  for (const key of tracks.keys()) if (!next.has(key)) step(key, null);
  if (pending.length) {
    const refs = await ensureRefs(
      deviceId,
      pending.map(([k]) => k)
    );
    await insertSamples(pending.filter(([k]) => refs.has(k)).map(([k, p]) => sampleRow(refs.get(k)!, p)));
  }
  // Jejak ONU yang sudah hilang dari OLT dan garisnya sudah ditutup tidak perlu disimpan di memori.
  const present = new Set(onus.map((o) => o.key.slice(0, 96)));
  for (const [k, tr] of next) if (!present.has(k) && !tr.prev && (!tr.last || isGap(tr.last))) next.delete(k);
  rxTracks.set(deviceId, next);
}

/* ---------------- Migrasi dari tabel lama ---------------- */

let migrating = false;

/**
 * Pindahkan isi tabel lama olt_onu_rx_history ke format ringkas (dipadatkan dengan aturan yang sama),
 * per OLT, lalu hapus tabel lama. Aman diulang: sisipan memakai INSERT IGNORE pada (ref, ts).
 * Riwayat milik OLT yang sudah tidak terdaftar ikut dibuang.
 */
export async function migrateLegacyRxHistory(): Promise<void> {
  if (migrating) return;
  migrating = true;
  const pool = getMySQLPool();
  try {
    const [t] = await pool.query('SHOW TABLES LIKE ?', [LEGACY_RX_TABLE]);
    if (!(t as any[]).length) return;
    const started = Date.now();
    const [devs] = await pool.query(`SELECT DISTINCT device_id FROM \`${LEGACY_RX_TABLE}\``);
    const [reg] = await pool.query('SELECT id FROM olt_monitor_devices');
    const registered = new Set((reg as any[]).map((r) => String(r.id)));
    let moved = 0;
    let kept = 0;
    for (const { device_id } of devs as any[]) {
      const deviceId = String(device_id);
      if (registered.has(deviceId)) {
        const [rows] = await pool.query(
          `SELECT onu_key, ts, rx, tx, olt_rx FROM \`${LEGACY_RX_TABLE}\` WHERE device_id = ? ORDER BY onu_key, ts`,
          [deviceId]
        );
        const series = new Map<string, RxPoint[]>();
        for (const r of rows as any[]) {
          const k = String(r.onu_key);
          const num0 = (v: unknown) => (v === null || v === undefined ? null : Number(v));
          let s = series.get(k);
          if (!s) series.set(k, (s = []));
          s.push({ t: Date.parse(fromSql(r.ts) || ''), rx: num0(r.rx), tx: num0(r.tx), oltRx: num0(r.olt_rx) });
        }
        const refs = await ensureRefs(deviceId, [...series.keys()]);
        const out: any[][] = [];
        for (const [k, pts] of series) {
          const ref = refs.get(k);
          if (!ref) continue;
          for (const p of compactSeries(pts, { ...SAMPLER, gapMs: RX_SAMPLE_MS * 2.5, sampleMs: RX_SAMPLE_MS })) {
            out.push(sampleRow(ref, p));
          }
        }
        await insertSamples(out);
        moved += (rows as any[]).length;
        kept += out.length;
        rxTracks.delete(deviceId);
      }
      for (let i = 0; i < 1000; i++) {
        const [r]: any = await pool.query(`DELETE FROM \`${LEGACY_RX_TABLE}\` WHERE device_id = ? LIMIT 10000`, [
          deviceId,
        ]);
        if (!r?.affectedRows || r.affectedRows < 10000) break;
      }
    }
    const [left] = await pool.query(`SELECT 1 FROM \`${LEGACY_RX_TABLE}\` LIMIT 1`);
    if (!(left as any[]).length) await pool.query(`DROP TABLE \`${LEGACY_RX_TABLE}\``);
    logger.info(
      `Riwayat redaman dipindahkan ke format ringkas: ${moved} sampel lama → ${kept} sampel (${Math.round(
        (Date.now() - started) / 1000
      )} dtk).`
    );
  } catch (err: any) {
    logger.warn(`Migrasi riwayat redaman gagal (dicoba lagi saat server dijalankan ulang): ${err?.message || err}`);
  } finally {
    migrating = false;
  }
}

/** Info riwayat per ONU + daftar ONU hilang, untuk digabung ke respons status. */
export async function stateFor(
  deviceId: string,
  onus: OnuRow[]
): Promise<{ state: Record<string, OnuStateInfo>; missing: MissingOnu[] }> {
  const [rows] = await getMySQLPool().query('SELECT * FROM olt_onu_state WHERE device_id = ?', [deviceId]);
  const present = new Set(onus.map((o) => o.key));
  const state: Record<string, OnuStateInfo> = {};
  const missing: MissingOnu[] = [];
  const now = Date.now();
  // ONU dari pencatatan pertama OLT ini bukan "baru": yang baru = muncul setelah pencatatan awal.
  const firsts = (rows as StateRow[])
    .map((r) => Date.parse(fromSql(r.first_seen) || ''))
    .filter((t) => !Number.isNaN(t));
  const baseline = firsts.length ? Math.min(...firsts) : now;
  for (const r of rows as StateRow[]) {
    const firstSeen = fromSql(r.first_seen);
    if (present.has(r.onu_key)) {
      state[r.onu_key] = {
        firstSeen,
        lastSeen: fromSql(r.last_seen),
        lastOnline: fromSql(r.last_online),
        lastOffline: fromSql(r.last_offline),
        onlineSince: fromSql(r.online_since),
        isNew:
          !!firstSeen &&
          Date.parse(firstSeen) - baseline > BASELINE_GRACE_MS &&
          now - Date.parse(firstSeen) < NEW_WINDOW_MS,
      };
    } else {
      missing.push({
        key: r.onu_key,
        pon: r.pon,
        onuId: Number(r.onu_id),
        name: r.name,
        serial: r.serial,
        lastStatus: r.status,
        lastSeen: fromSql(r.last_seen),
        lastOnline: fromSql(r.last_online),
      });
    }
  }
  missing.sort((a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen)));
  return { state, missing };
}

export async function onuHistory(deviceId: string, key: string, days: number) {
  const d = Math.min(HISTORY_DAYS, Math.max(1, Math.floor(days) || 7));
  const since = toSql(new Date(Date.now() - d * 86400_000));
  const pool = getMySQLPool();
  const [ref] = await pool.query('SELECT id FROM olt_onu_rx_ref WHERE device_id = ? AND onu_key = ?', [deviceId, key]);
  const refId = (ref as any[])[0]?.id;
  const [rx] = refId
    ? await pool.query(
        'SELECT ts, rx, tx, olt_rx FROM olt_onu_rx_samples WHERE ref = ? AND ts >= ? ORDER BY ts LIMIT 20000',
        [refId, since]
      )
    : [[]];
  const points = (rx as any[]).map(rowToPoint).filter((p) => !Number.isNaN(p.t));
  // Nilai terbaca terakhir (belum tersimpan karena tidak berubah) → ujung grafik sampai siklus terakhir.
  const tail = rxTracks.get(deviceId)?.get(key)?.prev;
  if (tail && (!points.length || tail.t > points[points.length - 1].t)) points.push(tail);
  const [ev] = await pool.query(
    `SELECT ts, from_status, to_status, detail FROM olt_onu_events
     WHERE device_id = ? AND onu_key = ? AND ts >= ? ORDER BY ts DESC LIMIT 500`,
    [deviceId, key, since]
  );
  return {
    days: d,
    rx: points.map((p) => ({ ts: new Date(p.t).toISOString(), rx: p.rx, tx: p.tx, oltRx: p.oltRx })),
    events: (ev as any[]).map((r) => ({
      ts: fromSql(r.ts),
      from: r.from_status,
      to: r.to_status,
      detail: r.detail || '',
    })),
  };
}

/** Kejadian terbaru se-OLT (untuk panel "Kejadian terbaru"). */
export async function recentEvents(deviceId: string, limit = 100) {
  const [ev] = await getMySQLPool().query(
    `SELECT e.ts, e.onu_key, e.from_status, e.to_status, e.detail, s.pon, s.onu_id, s.name
     FROM olt_onu_events e LEFT JOIN olt_onu_state s ON s.device_id = e.device_id AND s.onu_key = e.onu_key
     WHERE e.device_id = ? AND e.from_status <> 'new' ORDER BY e.ts DESC LIMIT ?`,
    [deviceId, Math.min(500, Math.max(1, limit))]
  );
  return (ev as any[]).map((r) => ({
    ts: fromSql(r.ts),
    key: r.onu_key,
    pon: r.pon || '',
    onuId: Number(r.onu_id) || 0,
    name: r.name || '',
    from: r.from_status,
    to: r.to_status,
    detail: r.detail || '',
  }));
}

/** Lupakan ONU hilang (mis. sudah dicabut permanen). */
export async function forgetOnu(deviceId: string, key: string): Promise<void> {
  await getMySQLPool().query("DELETE FROM olt_onu_state WHERE device_id = ? AND onu_key = ? AND status = 'missing'", [
    deviceId,
    key,
  ]);
}

export async function deleteDeviceHistory(deviceId: string): Promise<void> {
  const pool = getMySQLPool();
  lastRxSample.delete(deviceId);
  rxTracks.delete(deviceId);
  refCache.delete(deviceId);
  await pool.query('DELETE s FROM olt_onu_rx_samples s JOIN olt_onu_rx_ref r ON r.id = s.ref WHERE r.device_id = ?', [
    deviceId,
  ]);
  for (const t of ['olt_onu_rx_ref', 'olt_onu_state', 'olt_onu_events']) {
    await pool.query(`DELETE FROM \`${t}\` WHERE device_id = ?`, [deviceId]);
  }
}

/** Buang riwayat yang lebih lama dari HISTORY_DAYS (bertahap agar tidak mengunci tabel lama). */
export async function pruneHistory(): Promise<void> {
  const pool = getMySQLPool();
  const cutoff = toSql(new Date(Date.now() - HISTORY_DAYS * 86400_000));
  for (const t of ['olt_onu_rx_samples', 'olt_onu_events']) {
    for (let i = 0; i < 200; i++) {
      const [r]: any = await pool.query(`DELETE FROM \`${t}\` WHERE ts < ? LIMIT 10000`, [cutoff]);
      if (!r?.affectedRows || r.affectedRows < 10000) break;
    }
  }
}
