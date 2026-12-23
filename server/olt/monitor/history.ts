import { getMySQLPool as realPool } from '../../mysql.js';
import { logger } from '../../logger.js';
import type { OnuRow, OnuStatus, PollResult } from './vendors.js';

/* ------------------------------------------------------------------ *
 *  Riwayat Monitoring OLT (MySQL):
 *   - olt_onu_state      : status terakhir per ONU → ONU baru / hilang, terakhir online/offline.
 *   - olt_onu_events     : perubahan status (online → LOS, dsb.) → "Riwayat status".
 *   - olt_onu_rx_history : sampel Rx/Tx tiap ONU online → grafik "Riwayat redaman".
 *  Waktu disimpan UTC ('YYYY-MM-DD HH:MM:SS'), dikirim ke klien sebagai ISO.
 * ------------------------------------------------------------------ */

/** Jarak minimal antar sampel redaman per OLT. */
const RX_SAMPLE_MS = Math.max(5, Number(process.env.OLT_MONITOR_RX_SAMPLE_MIN) || 30) * 60_000;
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
const num = (v: unknown): number | null => (v === null || v === undefined || v === '' ? null : Number(v));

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
    const lastOnline = online ? nowSql : p?.last_online ?? null;
    const lastOffline = !online && (wasOnline || !p) ? nowSql : p?.last_offline ?? null;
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
         (device_id, onu_key, pon, onu_id, name, serial, status, rx, first_seen, last_seen, last_online, last_offline)
       VALUES ?
       ON DUPLICATE KEY UPDATE pon=VALUES(pon), onu_id=VALUES(onu_id), name=VALUES(name), serial=VALUES(serial),
         status=VALUES(status), rx=VALUES(rx), last_seen=VALUES(last_seen),
         last_online=VALUES(last_online), last_offline=VALUES(last_offline)`,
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
    await pool.query(
      'INSERT INTO olt_onu_events (device_id, onu_key, ts, from_status, to_status, detail) VALUES ?',
      [events.slice(i, i + CHUNK)]
    );
  }

  // Sampel redaman berkala (hanya ONU online yang punya nilai Rx).
  const last = lastRxSample.get(deviceId) || 0;
  // Polling ringan membawa nilai Rx lama (disalin): sampel hanya dari polling yang membaca optik.
  if (result.optical !== false && now.getTime() - last >= RX_SAMPLE_MS) {
    const samples = result.onus
      .filter((o) => o.status === 'online' && (o.rxPower !== null || o.oltRxPower !== null))
      .map((o) => [deviceId, o.key.slice(0, 96), nowSql, o.rxPower, o.txPower, o.oltRxPower]);
    for (let i = 0; i < samples.length; i += CHUNK) {
      await pool.query('INSERT INTO olt_onu_rx_history (device_id, onu_key, ts, rx, tx, olt_rx) VALUES ?', [
        samples.slice(i, i + CHUNK),
      ]);
    }
    lastRxSample.set(deviceId, now.getTime());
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
  const firsts = (rows as StateRow[]).map((r) => Date.parse(fromSql(r.first_seen) || '')).filter((t) => !Number.isNaN(t));
  const baseline = firsts.length ? Math.min(...firsts) : now;
  for (const r of rows as StateRow[]) {
    const firstSeen = fromSql(r.first_seen);
    if (present.has(r.onu_key)) {
      state[r.onu_key] = {
        firstSeen,
        lastSeen: fromSql(r.last_seen),
        lastOnline: fromSql(r.last_online),
        lastOffline: fromSql(r.last_offline),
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
  const [rx] = await pool.query(
    `SELECT ts, rx, tx, olt_rx FROM olt_onu_rx_history
     WHERE device_id = ? AND onu_key = ? AND ts >= ? ORDER BY ts LIMIT 20000`,
    [deviceId, key, since]
  );
  const [ev] = await pool.query(
    `SELECT ts, from_status, to_status, detail FROM olt_onu_events
     WHERE device_id = ? AND onu_key = ? AND ts >= ? ORDER BY ts DESC LIMIT 500`,
    [deviceId, key, since]
  );
  return {
    days: d,
    rx: (rx as any[]).map((r) => ({ ts: fromSql(r.ts), rx: num(r.rx), tx: num(r.tx), oltRx: num(r.olt_rx) })),
    events: (ev as any[]).map((r) => ({ ts: fromSql(r.ts), from: r.from_status, to: r.to_status, detail: r.detail || '' })),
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
  for (const t of ['olt_onu_state', 'olt_onu_events', 'olt_onu_rx_history']) {
    await pool.query(`DELETE FROM \`${t}\` WHERE device_id = ?`, [deviceId]);
  }
}

/** Buang riwayat yang lebih lama dari HISTORY_DAYS (bertahap agar tidak mengunci tabel lama). */
export async function pruneHistory(): Promise<void> {
  const pool = getMySQLPool();
  const cutoff = toSql(new Date(Date.now() - HISTORY_DAYS * 86400_000));
  for (const t of ['olt_onu_rx_history', 'olt_onu_events']) {
    for (let i = 0; i < 200; i++) {
      const [r]: any = await pool.query(`DELETE FROM \`${t}\` WHERE ts < ? LIMIT 10000`, [cutoff]);
      if (!r?.affectedRows || r.affectedRows < 10000) break;
    }
  }
}
