import { SnmpClient, SnmpValue, asString, asInt, asFloatFromText, asMac, ticksToSec } from './snmp.js';

/* ------------------------------------------------------------------ *
 *  Driver monitoring per vendor (SNMP, hanya baca).
 *  OID diambil dari MIB di folder MIB/:
 *   - ZTE C3xx  : MIB/ZTEC3XX/MIB-ZTE-C3xx/ZXGPON-SERVICE-MIB & ZXGPON-ONTMGMT-MIB (enterprise 3902.1012)
 *   - ZTE C6xx  : MIB/ZTEC6XX/newmibs/ZTE-AN-GPON-SERVICE-MIB, ZTE-AN-GPON-REMOTE-ONU-MIB,
 *                 ZTE-AN-PON-BASE-MIB (enterprise 3902.1082, zxAnPon = 1082.500)
 *   - C-Data    : MIB/CDATA/CDATA-GPON-MIB (34592), NSCRTV-FTTX-GPON-MIB & NSCRTV-FTTX-EPON-MIB (17409)
 *   - VSOL      : MIB/VSOL/V1600D.txt (EPON, 37950.1.1.5.12) & pohon GPON V1600G (37950.1.1.6.1.1,
 *                 dipetakan dari Diagnosa SNMP pada OLT V1600G0B karena MIB resminya tidak tersedia)
 * ------------------------------------------------------------------ */

export type OltVendor = 'zte' | 'zte6' | 'cdata' | 'vsol';
export const OLT_VENDORS: OltVendor[] = ['zte', 'zte6', 'cdata', 'vsol'];
export const VENDOR_LABEL: Record<OltVendor, string> = {
  zte: 'ZTE C3xx (C300/C320, GPON)',
  zte6: 'ZTE C6xx (C600/C610/C620/C650, GPON)',
  cdata: 'C-Data (GPON / EPON seri FD)',
  vsol: 'VSOL (V1600G GPON / V1600D EPON)',
};

export type OnuStatus = 'online' | 'offline' | 'los' | 'dyinggasp' | 'authfail' | 'syncing' | 'unknown';

export interface OnuRow {
  /** Kunci unik di dalam OLT. */
  key: string;
  /** Nama port PON, mis. "gpon-olt_1/2/3". */
  pon: string;
  onuId: number;
  name: string;
  description: string;
  /** SN (GPON) atau MAC (EPON). */
  serial: string;
  type: string;
  status: OnuStatus;
  statusText: string;
  /** Daya terima ONU (dBm). */
  rxPower: number | null;
  txPower: number | null;
  /** Daya terima di sisi OLT dari ONU (upstream, dBm), bila tersedia. */
  oltRxPower: number | null;
  temperature: number | null;
  /** Jarak (m) bila tersedia. */
  distance: number | null;
  lastDown: string;
  /**
   * Waktu ONU terakhir menyala/diinisialisasi menurut OLT (ISO), dari uptime ONU yang dilaporkan OLT
   * (ZTE C3xx zxGponOnuSysUpTime). null/undefined = tidak tersedia (OLT melaporkan 0 / tidak didukung).
   */
  upSince?: string | null;
}

export interface PonSummary {
  pon: string;
  total: number;
  online: number;
  offline: number;
  los: number;
  dyinggasp: number;
  /** Rata-rata Rx (dBm) ONU online yang punya nilai. */
  avgRx: number | null;
  /** Jumlah ONU dengan Rx di bawah ambang (-27 dBm). */
  weak: number;
}

export interface SystemInfo {
  sysName: string;
  sysDescr: string;
  sysLocation: string;
  uptimeSec: number | null;
}

/**
 * Driver/profil MIB yang benar-benar dipakai saat polling. Menentukan aksi ONU yang tersedia.
 * zte | zte6 | cdata-34592 | cdata-nscrtv-gpon | cdata-nscrtv-epon | vsol-gpon | vsol-epon | none
 */
export type OnuDriver =
  | 'zte'
  | 'zte6'
  | 'cdata-34592'
  | 'cdata-nscrtv-gpon'
  | 'cdata-nscrtv-epon'
  | 'vsol-gpon'
  | 'vsol-epon'
  | 'none';

export interface PollResult {
  driver: OnuDriver;
  system: SystemInfo;
  onus: OnuRow[];
  pons: PonSummary[];
  totals: { total: number; online: number; offline: number; los: number; dyinggasp: number; weak: number };
  warnings: string[];
  polledAt: string;
  durationMs: number;
  /** false = polling ringan: kolom optik (Rx/Tx/suhu/jarak) tidak dibaca, nilai diambil dari polling sebelumnya. */
  optical: boolean;
  /** Waktu kolom optik terakhir benar-benar dibaca dari OLT. */
  opticalAt: string;
  /**
   * false = kolom deskriptif yang mahal & jarang berubah (nama/tipe ONU VSOL GPON) tidak dibaca;
   * nilainya diambil dari polling sebelumnya. undefined/true = dibaca.
   */
  detailed?: boolean;
  /** Waktu kolom deskriptif terakhir dibaca (kosong = belum di polling ini). */
  detailsAt?: string;
}

/** Konteks polling per vendor. */
interface PollCtx {
  driver: OnuDriver;
  /** Baca kolom optik (Rx/Tx/suhu/jarak)? Kolom ini paling berat; polling ringan melewatinya. */
  optical: boolean;
  /** Baca kolom deskriptif yang mahal (nama/tipe ONU VSOL GPON)? */
  details: boolean;
  /** Batas waktu polling (epoch ms): pembacaan panjang berhenti sebelumnya agar hasil parsial tetap terkirim. */
  deadline: number;
}
/** OID kolom optik: kosong (dilewati walkCols) pada polling ringan. */
const opt = (ctx: PollCtx, oid: string) => (ctx.optical ? oid : '');

/** Ambang sinyal lemah (dBm) dan kritis. */
export const RX_WEAK_DBM = -27;
export const RX_CRITICAL_DBM = -30;

/* ------------------------------ util ------------------------------ */

const SYS_OIDS = {
  descr: '1.3.6.1.2.1.1.1.0',
  uptime: '1.3.6.1.2.1.1.3.0',
  name: '1.3.6.1.2.1.1.5.0',
  location: '1.3.6.1.2.1.1.6.0',
};

export async function readSystem(c: SnmpClient): Promise<SystemInfo> {
  const r = await c.get(Object.values(SYS_OIDS));
  return {
    sysDescr: asString(r.get(SYS_OIDS.descr)),
    uptimeSec: ticksToSec(r.get(SYS_OIDS.uptime)),
    sysName: asString(r.get(SYS_OIDS.name)),
    sysLocation: asString(r.get(SYS_OIDS.location)),
  };
}

/**
 * OLT yang ketahuan hanya kuat dengan GETBULK kecil (mis. VSOL). Diingat per host agar polling
 * berikutnya tidak lagi membuang waktu menunggu timeout PDU besar dulu.
 */
const smallPduHosts = new Map<string, number>();
const SMALL_PDU_TTL_MS = 6 * 3600_000;

/** Walk satu kolom; kegagalan kolom opsional dicatat sebagai peringatan, bukan error fatal. */
async function walkCol(
  c: SnmpClient,
  oid: string,
  label: string,
  warnings: string[],
  required = false
): Promise<Map<string, SnmpValue>> {
  if (!oid) return new Map();
  const started = Date.now();
  try {
    let m: Map<string, SnmpValue>;
    const small = Date.now() - (smallPduHosts.get(c.id) || 0) < SMALL_PDU_TTL_MS;
    if (small) m = await c.walk(oid, 8);
    else {
      try {
        m = await c.walk(oid);
      } catch (first: any) {
        // Sebagian agen OLT (mis. VSOL) gagal/lambat dengan GETBULK besar: ulangi dengan PDU kecil.
        m = await c.walk(oid, 8).catch(() => {
          throw first;
        });
        smallPduHosts.set(c.id, Date.now());
      }
    }
    const sec = (Date.now() - started) / 1000;
    if (sec > 30) warnings.push(`${label}: lambat (${sec.toFixed(0)} detik, ${m.size} baris)`);
    return m;
  } catch (err: any) {
    if (required) throw err;
    warnings.push(`${label}: ${err?.message || err}`);
    return new Map();
  }
}

/**
 * OLT yang ketahuan timeout bila diberi beberapa walk sekaligus (agen SNMP lemah, mis. VSOL V1600G).
 * Diingat per host: polling berikutnya langsung membaca kolom satu per satu.
 */
const serialHosts = new Map<string, number>();
const isTimeout = (err: unknown) => /timeout|timed out/i.test(String((err as any)?.message || err));
const isGenErr = (err: unknown) => /GeneralError|genErr/i.test(String((err as any)?.message || err));

const cmpOidKey = (a: string, b: string) => {
  const x = a.split('.');
  const y = b.split('.');
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = Number(x[i] ?? -1) - Number(y[i] ?? -1);
    if (d) return d;
  }
  return 0;
};

/** ONU yang membuat agen gagal (genErr/timeout) saat kolomnya dibaca, per OLT+kolom; dilewati 30 menit. */
const badRows = new Map<string, Map<string, number>>();
const BAD_ROW_TTL_MS = 30 * 60_000;
/** Baris yang dilewati karena timeout (bukan genErr) bisa jadi hanya karena OLT sibuk: diingat lebih singkat. */
const BAD_ROW_TIMEOUT_TTL_MS = 5 * 60_000;

/**
 * Walk satu kolom yang tahan ONU bermasalah. Di ZTE C300 (V2.1) ada ONU online yang membuat agen
 * menjawab GeneralError setelah ±12 detik untuk setiap permintaan yang menyentuh baris Rx-nya; walk biasa
 * berhenti total di situ sehingga Rx semua ONU kosong. Di sini paket yang gagal dipersempit ke satu baris
 * (GETBULK 1), baris itu dilewati, lalu walk berlanjut. Baris bermasalah diingat agar polling berikutnya
 * langsung melompatinya. `rows` = index baris (mis. `ifIndex.onuId`) urut OID, dari kolom lain yang sudah dibaca.
 */
async function walkColSkipping(
  c: SnmpClient,
  col: string,
  rows: string[],
  label: string,
  warnings: string[],
  opts: { maxRep?: number; maxBad?: number; budgetMs?: number; deadline?: number; describe?: (row: string) => string } = {}
): Promise<Map<string, SnmpValue>> {
  // Refresh sebagian ONU: GET langsung per baris (lihat SnmpClient.scope), tanpa walk panjang.
  if (c.scope) return c.walk(col);
  const maxRep = opts.maxRep ?? 25;
  const maxBad = opts.maxBad ?? 25;
  const deadline = Math.min(Date.now() + (opts.budgetMs ?? 135_000), opts.deadline ?? Infinity);
  const cacheKey = `${c.id}|${col}`;
  const known = badRows.get(cacheKey) || new Map<string, number>();
  // Nilai negatif = ditandai karena timeout (TTL lebih pendek), positif = karena genErr.
  for (const [k, at] of known) {
    if (Date.now() - Math.abs(at) > (at < 0 ? BAD_ROW_TIMEOUT_TTL_MS : BAD_ROW_TTL_MS)) known.delete(k);
  }
  badRows.set(cacheKey, known);

  const sorted = [...new Set(rows)].sort(cmpOidKey);
  const prefix = col + '.';
  const out = new Map<string, SnmpValue>();
  // Timeout panjang: agen butuh ±12 detik untuk menjawab genErr; timeout pendek membuat permintaan menumpuk.
  const s = c.withOptions({ timeoutMs: 15_000, retries: 0 });
  let cursor = col;
  let idx = 0; // index `sorted` pertama yang belum terlewati cursor
  let probe = 0; // sisa baris yang dibaca satu per satu setelah paket gagal
  let timeoutStrike = ''; // baris yang baru sekali timeout: diulang sekali sebelum dilewati
  const skipped: string[] = [];
  const rowOf = (oid: string) => {
    const suffix = oid.slice(prefix.length);
    const r = sorted.find((k) => suffix === k || suffix.startsWith(k + '.'));
    return { suffix, row: r };
  };
  try {
    while (Date.now() < deadline) {
      while (idx < sorted.length && known.has(sorted[idx])) {
        // Baris bermasalah yang sudah diketahui: lompati semua sub-index-nya.
        skipped.push(sorted[idx]);
        cursor = `${prefix}${sorted[idx]}.4294967295`;
        idx++;
      }
      let rep = probe > 0 ? 1 : maxRep;
      const nextBad = sorted.findIndex((k, i) => i >= idx && known.has(k));
      if (nextBad >= idx) rep = Math.max(1, Math.min(rep, nextBad - idx));
      let vbs: Array<{ oid: string; value: SnmpValue }>;
      try {
        vbs = await s.bulkFrom(cursor, rep);
      } catch (err) {
        if (!isGenErr(err) && !isTimeout(err)) throw err;
        if (rep > 1) {
          probe = maxRep;
          continue;
        }
        const bad = sorted[idx];
        if (!bad) break;
        if (!isGenErr(err) && timeoutStrike !== bad) {
          // Timeout pertama di baris ini: bisa jadi OLT sedang sibuk, ulangi sekali.
          timeoutStrike = bad;
          continue;
        }
        timeoutStrike = '';
        known.set(bad, isGenErr(err) ? Date.now() : -Date.now());
        if (known.size > maxBad) {
          warnings.push(`${label}: terlalu banyak ONU gagal dibaca (${known.size}), pembacaan dihentikan.`);
          break;
        }
        continue;
      }
      const inCol = vbs.filter((v) => v.oid.startsWith(prefix));
      for (const v of inCol) out.set(v.oid.slice(prefix.length), v.value);
      if (!inCol.length || inCol.length < vbs.length) break;
      cursor = inCol[inCol.length - 1].oid;
      const { suffix, row } = rowOf(cursor);
      while (idx < sorted.length && cmpOidKey(sorted[idx], row ?? suffix) <= 0) idx++;
      if (probe > 0) probe = Math.max(0, probe - inCol.length);
    }
    if (Date.now() >= deadline) warnings.push(`${label}: dihentikan karena melebihi batas waktu (${out.size} baris terbaca).`);
  } finally {
    s.close();
  }
  const bads = [...new Set([...skipped, ...known.keys()])];
  if (bads.length) {
    warnings.push(
      `${label}: ${bads.length} ONU dilewati karena OLT gagal membacanya (GeneralError/timeout; dicoba lagi 5–30 menit): ` +
        `${bads.slice(0, 10).map(opts.describe ?? ((x) => x)).join(', ')}${bads.length > 10 ? ', …' : ''}.`
    );
  }
  return out;
}

/** Walk beberapa kolom sekaligus (paralel terbatas) — jauh lebih cepat pada agen SNMP yang lambat. */
type ColSpec = { oid: string; label: string; required?: boolean };
export async function walkCols<K extends string>(
  c: SnmpClient,
  cols: Record<K, ColSpec>,
  warnings: string[],
  concurrency = 4
): Promise<Record<K, Map<string, SnmpValue>>> {
  // Kolom wajib & kolom pertama dikerjakan lebih dulu (urutan objek dipertahankan).
  const entries = (Object.entries(cols) as Array<[K, ColSpec]>).filter(([, col]) => !!col.oid);
  const out = {} as Record<K, Map<string, SnmpValue>>;
  for (const k of Object.keys(cols) as K[]) out[k] = new Map();
  const serial = Date.now() - (serialHosts.get(c.id) || 0) < SMALL_PDU_TTL_MS;
  const conc = serial ? 1 : Math.max(1, Math.min(concurrency, entries.length));
  const deferred: Array<[K, ColSpec]> = [];
  let next = 0;
  let fatal: unknown = null;
  const worker = async () => {
    while (next < entries.length && !fatal) {
      const [key, col] = entries[next++];
      try {
        out[key] = await walkCol(c, col.oid, col.label, warnings, true);
      } catch (err: any) {
        // Timeout saat paralel: kemungkinan agen kewalahan, ulangi nanti satu per satu.
        if (conc > 1 && isTimeout(err)) deferred.push([key, col]);
        else if (col.required) fatal = err;
        else warnings.push(`${col.label}: ${err?.message || err}`);
      }
    }
  };
  await Promise.all(Array.from({ length: conc }, worker));
  if (fatal) throw fatal;
  if (deferred.length) {
    serialHosts.set(c.id, Date.now());
    smallPduHosts.set(c.id, Date.now());
    warnings.push('OLT tidak kuat menerima pembacaan SNMP paralel: kolom dibaca berurutan (diingat 6 jam).');
    let dead = false;
    for (const [key, col] of deferred.sort((a, b) => entries.indexOf(a) - entries.indexOf(b))) {
      if (dead) {
        if (col.required) throw new Error(`${col.label}: SNMP timeout`);
        warnings.push(`${col.label}: dilewati (OLT tidak merespons)`);
        continue;
      }
      try {
        out[key] = await walkCol(c, col.oid, col.label, warnings, true);
      } catch (err: any) {
        if (col.required) throw err;
        warnings.push(`${col.label}: ${err?.message || err}`);
        // OLT benar-benar tidak menjawab: jangan habiskan waktu menunggu timeout kolom lain.
        if (isTimeout(err)) dead = true;
      }
    }
  }
  return out;
}

/** Jumlah kolom yang dibaca paralel. ZTE & C-Data kuat. */
const CONCURRENCY = Math.min(8, Math.max(1, Number(process.env.OLT_MONITOR_SNMP_PARALLEL) || 6));
/** Agen SNMP VSOL (V1600G/V1600D) timeout bila diberi walk paralel: bawaan berurutan. */
const VSOL_CONCURRENCY = Math.min(8, Math.max(1, Number(process.env.OLT_MONITOR_VSOL_PARALLEL) || 1));

/** Kunci index "a.b.c" pertama n bagian. */
const headKey = (suffix: string, n: number) => suffix.split('.').slice(0, n).join('.');

const sane = (dbm: number | null, min = -50, max = 10) =>
  dbm === null || !Number.isFinite(dbm) || dbm < min || dbm > max ? null : Math.round(dbm * 100) / 100;

/* ------------------------------ ZTE C3xx ------------------------------ */

const ZTE = {
  // zxGponOntDevMgmtTable (zxGponRootMib 28.1.1), index { ponIfIndex, onuId }
  type: '1.3.6.1.4.1.3902.1012.3.28.1.1.1',
  name: '1.3.6.1.4.1.3902.1012.3.28.1.1.2',
  desc: '1.3.6.1.4.1.3902.1012.3.28.1.1.3',
  sn: '1.3.6.1.4.1.3902.1012.3.28.1.1.5',
  // zxGponOntStateTable.zxGponOntPhaseState
  phase: '1.3.6.1.4.1.3902.1012.3.28.2.1.4',
  // zxGponPonTable.zxGponPonRxOpticalLevel (ANI-G), index { ponIfIndex, onuId, aniIndex }
  rx: '1.3.6.1.4.1.3902.1012.3.50.12.1.1.10',
  // zxGponONTTable.zxGponOnuSysUpTime (ONU2-G): TimeTicks (10 ms) sejak ONU terakhir diinisialisasi; 0 = tidak tersedia
  upTime: '1.3.6.1.4.1.3902.1012.3.50.11.2.1.20',
};

/** ifIndex PON ZTE (C3xx & C6xx sama): bit31~28 tipe, 27~24 shelf, 23~16 slot, 15~8 port. */
function ztePonFromIfIndex(idx: number, prefix = 'gpon-olt_'): string {
  const shelf = ((idx >>> 24) & 0x0f) + 1;
  const slot = (idx >>> 16) & 0xff;
  const port = (idx >>> 8) & 0xff;
  return `${prefix}${shelf}/${slot}/${port}`;
}

/**
 * Level optik ANI-G (G.988): 16-bit 2s complement, 0.002 dB, satuan dBuW -> dBm = dBuW - 30.
 * 0xFFFF = tidak tersedia (ONU offline).
 */
function aniLevelToDbm(v: SnmpValue | undefined): number | null {
  let n = asInt(v);
  if (n === null || n === 65535 || n === -1) return null;
  if (n > 32767 && n < 65535) n -= 65536;
  return sane(n * 0.002 - 30);
}

/** Nama port PON dari IF-MIB ifName (lebih akurat dari decode bit), fallback ke decode ifIndex. */
async function zteResolvePonNames(c: SnmpClient, ifIndexes: string[], prefix: string): Promise<Map<string, string>> {
  const oid = '1.3.6.1.2.1.31.1.1.1.1';
  const names = await c.getMany(ifIndexes.map((i) => `${oid}.${i}`)).catch(() => new Map<string, SnmpValue>());
  const out = new Map<string, string>();
  for (const i of ifIndexes) {
    const n = asString(names.get(`${oid}.${i}`));
    out.set(i, n && /pon|olt/i.test(n) ? n : ztePonFromIfIndex(Number(i), prefix));
  }
  return out;
}

/** OntSerialNumber 8 byte: 4 huruf vendor + 4 byte hex -> "ZTEGC0FFEE12". */
function zteSerial(v: SnmpValue | undefined): string {
  if (Buffer.isBuffer(v)) {
    if (v.length === 8 && /^[A-Za-z0-9]{4}$/.test(v.subarray(0, 4).toString('latin1'))) {
      return v.subarray(0, 4).toString('latin1') + v.subarray(4).toString('hex').toUpperCase();
    }
    const s = asString(v);
    if (/^[\x20-\x7e]+$/.test(s)) return s.replace(/^\d+,/, '');
    return v.toString('hex').toUpperCase();
  }
  return asString(v);
}

/** Opsi tambahan per OLT ZTE: basis nilai phase state (MIB = mulai 0; sebagian firmware mulai 1). */
export type ZtePhaseBase = 'auto' | '0' | '1';

/**
 * Basis phase state yang terdeteksi (mode auto) saat polling penuh, per OLT. Refresh sebagian ONU memakainya,
 * karena dari segelintir ONU basisnya tidak bisa ditebak dengan andal.
 */
const ztePhaseDetected = new Map<string, number>();

function ztePhaseMapper(
  values: number[],
  base: ZtePhaseBase,
  hostId?: string,
  scoped = false
): (v: number | null) => { status: OnuStatus; text: string } {
  let b = base === '1' ? 1 : base === '0' ? 0 : -1;
  if (b < 0 && scoped && hostId && ztePhaseDetected.has(hostId)) b = ztePhaseDetected.get(hostId)!;
  if (b < 0) {
    // auto: 7 hanya ada di skema mulai-1, 0 hanya ada di skema mulai-0;
    // selain itu nilai terbanyak diasumsikan "working" (3 = mulai-0, 4 = mulai-1).
    if (values.includes(7)) b = 1;
    else if (values.includes(0)) b = 0;
    else {
      const count = new Map<number, number>();
      values.forEach((v) => count.set(v, (count.get(v) || 0) + 1));
      const top = [...count.entries()].sort((a, c) => c[1] - a[1])[0]?.[0];
      b = top === 4 ? 1 : 0;
    }
    if (hostId && !scoped && values.length) ztePhaseDetected.set(hostId, b);
  }
  const names: Array<[OnuStatus, string]> = [
    ['syncing', 'logging'],
    ['los', 'LOS'],
    ['syncing', 'syncMib'],
    ['online', 'working'],
    ['dyinggasp', 'DyingGasp'],
    ['authfail', 'authFailed'],
    ['offline', 'offline'],
  ];
  return (v) => {
    if (v === null) return { status: 'unknown', text: '-' };
    const e = names[v - b];
    return e ? { status: e[0], text: e[1] } : { status: 'unknown', text: String(v) };
  };
}

async function pollZte(
  c: SnmpClient,
  warnings: string[],
  opts: { ztePhaseBase?: ZtePhaseBase },
  ctx: PollCtx
): Promise<OnuRow[]> {
  const { sn, name, desc, type, phase } = await walkCols(
    c,
    {
      sn: { oid: ZTE.sn, label: 'SN ONU', required: true },
      phase: { oid: ZTE.phase, label: 'Status ONU' },
      name: { oid: ZTE.name, label: 'Nama ONU' },
      desc: { oid: ZTE.desc, label: 'Deskripsi ONU' },
      type: { oid: ZTE.type, label: 'Tipe ONU' },
    },
    warnings,
    CONCURRENCY
  );

  const keys = new Set<string>([...sn.keys(), ...name.keys(), ...phase.keys()].map((k) => headKey(k, 2)));
  const ponIdx = [...new Set([...keys].map((k) => k.split('.')[0]))];
  const ponName = await zteResolvePonNames(c, ponIdx, 'gpon-olt_');

  // Rx dibaca setelah daftar ONU diketahui: walk yang bisa melompati ONU yang membuat agen genErr.
  const rxRaw = ctx.optical
    ? await walkColSkipping(c, ZTE.rx, [...keys], 'Rx Power ONU', warnings, {
        deadline: ctx.deadline,
        describe: (k) => {
          const [i, o] = k.split('.');
          return `${ponName.get(i) || ztePonFromIfIndex(Number(i))}:${o}`;
        },
      })
    : new Map<string, SnmpValue>();
  const rx = new Map<string, number | null>();
  for (const [suffix, v] of rxRaw) {
    rx.set(headKey(suffix, 2), aniLevelToDbm(v));
  }

  // Uptime ONU dari OLT (ikut siklus optik). Banyak ONU melaporkan 0 (atribut tidak didukung) → diabaikan.
  const upRaw = ctx.optical
    ? await walkColSkipping(c, ZTE.upTime, [...keys], 'Uptime ONU', warnings, { deadline: ctx.deadline })
    : new Map<string, SnmpValue>();
  const readAt = Date.now();
  const upSince = new Map<string, string>();
  for (const [suffix, v] of upRaw) {
    const ticks = Number(v);
    if (Number.isFinite(ticks) && ticks > 0) upSince.set(headKey(suffix, 2), new Date(readAt - ticks * 10).toISOString());
  }

  const phaseVals = [...phase.values()].map(asInt).filter((x): x is number => x !== null);
  const mapPhase = ztePhaseMapper(phaseVals, opts.ztePhaseBase || 'auto', c.id, !!c.scope);

  const rows: OnuRow[] = [];
  for (const k of keys) {
    const [ifIdx, onu] = k.split('.');
    const st = mapPhase(asInt(phase.get(k)));
    rows.push({
      key: k,
      pon: ponName.get(ifIdx) || ztePonFromIfIndex(Number(ifIdx)),
      onuId: Number(onu),
      name: asString(name.get(k)),
      description: asString(desc.get(k)),
      serial: zteSerial(sn.get(k)),
      type: asString(type.get(k)),
      status: st.status,
      statusText: st.text,
      rxPower: st.status === 'online' ? rx.get(k) ?? null : null,
      txPower: null,
      oltRxPower: null,
      temperature: null,
      distance: null,
      lastDown: '',
      upSince: st.status === 'online' && ctx.optical ? (upSince.get(k) ?? null) : undefined,
    });
  }
  return rows;
}

/* ------------------------------ ZTE C6xx ------------------------------ */

const ZXANPON = '1.3.6.1.4.1.3902.1082.500';
const ZTE6 = {
  // zxAnGponSrvOnuMgmtTable (zxAnPon 10 . 2 . 3 . 3), index { ifIndex, zxAnPonOnuIndex }
  type: `${ZXANPON}.10.2.3.3.1.1`,
  name: `${ZXANPON}.10.2.3.3.1.2`,
  desc: `${ZXANPON}.10.2.3.3.1.3`,
  sn: `${ZXANPON}.10.2.3.3.1.6`,
  // zxAnGponSrvOnuStatusTable (… 3 . 8): phase 1=logging … 4=working … 7=offline
  phase: `${ZXANPON}.10.2.3.8.1.4`,
  lastOffline: `${ZXANPON}.10.2.3.8.1.6`,
  offlineReason: `${ZXANPON}.10.2.3.8.1.7`,
  // zxAnGponSrvOnuDistanceTable.zxAnGponSrvOnuFiberLen (meter)
  fiberLen: `${ZXANPON}.10.2.3.10.1.2`,
  // zxAnGponRmAniTable (zxAnPon 20 . 2 . 2 . 2), index { ifIndex, onuIndex, aniIndex }
  aniRx: `${ZXANPON}.20.2.2.2.1.10`,
  aniTx: `${ZXANPON}.20.2.2.2.1.14`,
  aniTemp: `${ZXANPON}.20.2.2.2.1.19`,
  // zxAnPonRxOpticalPowerTable (zxAnPon 1 . 2 . 4 . 2): Rx di OLT, 0.001 dBm
  oltRx: `${ZXANPON}.1.2.4.2.1.2`,
};

const ZTE6_OFFLINE_REASON: Record<number, string> = {
  1: 'unknown',
  2: 'LOS',
  3: 'LOSi',
  4: 'LOFi',
  5: 'SFi',
  6: 'LOAi',
  7: 'LOAMi',
  8: 'AuthFail',
  9: 'DyingGasp',
  10: 'Deactive',
  11: 'DeactiveFail',
  12: 'Reboot',
  13: 'Shutdown',
  14: 'Unauthorized',
  15: 'SnDisabled',
  16: 'RogueDyingGasp',
  17: 'PLOAM flood',
  18: 'OMCI flood',
  19: 'OLT troubleshooting',
  20: 'ONU troubleshooting',
  21: 'Rx abnormal',
};

/** DateAndTime SNMP (8/11 byte) atau teks "yyyy-mm-dd HH:MM:SS". */
function dateAndTime(v: SnmpValue | undefined): string {
  if (Buffer.isBuffer(v) && (v.length === 8 || v.length === 11)) {
    const y = v.readUInt16BE(0);
    if (y < 1990) return '';
    const p = (n: number) => String(n).padStart(2, '0');
    return `${y}-${p(v[2])}-${p(v[3])} ${p(v[4])}:${p(v[5])}:${p(v[6])}`;
  }
  const s = asString(v);
  return /^0000|^1970/.test(s) ? '' : s;
}

/** ZxAnPonOnuIndex: 4 bit atas = tipe (0 = ONU biasa, 3 = ONU virtual profil), 16 bit bawah = nomor ONU. */
const zte6OnuNo = (onuIndex: number) => ({ normal: onuIndex >>> 28 === 0, no: onuIndex & 0xffff });

async function pollZte6(c: SnmpClient, warnings: string[], ctx: PollCtx): Promise<OnuRow[]> {
  const { sn, name, desc, type, phase, lastOffline, reason, fiber, aniRx, aniTx, aniTemp, oltRx } = await walkCols(
    c,
    {
      sn: { oid: ZTE6.sn, label: 'SN ONU', required: true },
      phase: { oid: ZTE6.phase, label: 'Status ONU' },
      aniRx: { oid: opt(ctx, ZTE6.aniRx), label: 'Rx Power ONU' },
      oltRx: { oid: opt(ctx, ZTE6.oltRx), label: 'Rx di OLT' },
      name: { oid: ZTE6.name, label: 'Nama ONU' },
      desc: { oid: ZTE6.desc, label: 'Deskripsi ONU' },
      type: { oid: ZTE6.type, label: 'Tipe ONU' },
      lastOffline: { oid: ZTE6.lastOffline, label: 'Last offline ONU' },
      reason: { oid: ZTE6.offlineReason, label: 'Alasan offline ONU' },
      fiber: { oid: opt(ctx, ZTE6.fiberLen), label: 'Jarak ONU' },
      aniTx: { oid: opt(ctx, ZTE6.aniTx), label: 'Tx Power ONU' },
      aniTemp: { oid: opt(ctx, ZTE6.aniTemp), label: 'Suhu ONU' },
    },
    warnings,
    CONCURRENCY
  );

  // Kolom ANI ber-index 3 bagian (ifIndex.onu.ani): ambil ANI pertama per ONU.
  const firstAni = (m: Map<string, SnmpValue>) => {
    const out = new Map<string, SnmpValue>();
    for (const [k, v] of m) {
      const key = headKey(k, 2);
      if (!out.has(key)) out.set(key, v);
    }
    return out;
  };
  const rx = firstAni(aniRx);
  const tx = firstAni(aniTx);
  const temp = firstAni(aniTemp);

  const keys = new Set<string>(
    [...sn.keys(), ...name.keys(), ...phase.keys()]
      .map((k) => headKey(k, 2))
      .filter((k) => zte6OnuNo(Number(k.split('.')[1])).normal)
  );
  const ponIdx = [...new Set([...keys].map((k) => k.split('.')[0]))];
  const ponName = await zteResolvePonNames(c, ponIdx, 'gpon_olt-');

  const phaseNames: Array<[OnuStatus, string]> = [
    ['syncing', 'logging'],
    ['los', 'LOS'],
    ['syncing', 'syncMib'],
    ['online', 'working'],
    ['dyinggasp', 'DyingGasp'],
    ['authfail', 'authFailed'],
    ['offline', 'offline'],
  ];

  const rows: OnuRow[] = [];
  for (const k of keys) {
    const [ifIdx, onuIdx] = k.split('.');
    const ph = asInt(phase.get(k));
    const e = ph !== null ? phaseNames[ph - 1] : undefined; // MIB C6xx: mulai 1
    const status: OnuStatus = e ? e[0] : 'unknown';
    const online = status === 'online';
    const oRx = asInt(oltRx.get(k));
    const t = asInt(temp.get(k));
    const fl = asInt(fiber.get(k));
    const why = asInt(reason.get(k));
    const off = dateAndTime(lastOffline.get(k));
    rows.push({
      key: k,
      pon: ponName.get(ifIdx) || ztePonFromIfIndex(Number(ifIdx), 'gpon_olt-'),
      onuId: zte6OnuNo(Number(onuIdx)).no,
      name: asString(name.get(k)),
      description: asString(desc.get(k)),
      serial: zteSerial(sn.get(k)),
      type: asString(type.get(k)),
      status,
      statusText: e ? e[1] : ph === null ? '-' : String(ph),
      rxPower: online ? aniLevelToDbm(rx.get(k)) : null,
      txPower: online ? aniLevelToDbm(tx.get(k)) : null,
      // 0.001 dBm; 65535000 = N/A, -80000 = tidak ada sinyal.
      oltRxPower: online && oRx !== null && oRx !== 65535000 && oRx > -80000 ? sane(oRx / 1000) : null,
      temperature: online && t !== null && t !== 65535 ? Math.round((t / 256) * 10) / 10 : null,
      distance: fl !== null && fl > 0 && fl < 100000 ? fl : null,
      lastDown: [off, !online && why ? ZTE6_OFFLINE_REASON[why] || String(why) : ''].filter(Boolean).join(' · '),
    });
  }
  return rows;
}

/* ------------------------------ C-Data ------------------------------ */
/*
 * OLT C-Data memakai beberapa pohon MIB tergantung seri/firmware. Dicoba berurutan, pertama yang berisi dipakai:
 *  1. CDATA-GPON-MIB (enterprise 34592)            — GPON firmware baru
 *  2. NSCRTV-FTTX-GPON-MIB (enterprise 17409.2.8)  — GPON seri FD16xx / FD18xx
 *  3. NSCRTV-FTTX-EPON-MIB (enterprise 17409.2.3)  — EPON seri FD11xx / FD12xx / FD16xx
 */

const CDATA_BASE = '1.3.6.1.4.1.34592.1.5.1.1.2';
const CDATA = {
  // gponOnuConfigTable, index { deviceId, cardId, portId, onuId }
  sn: `${CDATA_BASE}.18.1.1.4`,
  desc: `${CDATA_BASE}.18.1.1.8`,
  // gponOnuInfoTable
  run: `${CDATA_BASE}.18.2.1.1`,
  distance: `${CDATA_BASE}.18.2.1.4`,
  infoDesc: `${CDATA_BASE}.18.2.1.5`,
  lastDown: `${CDATA_BASE}.18.2.1.7`,
  // gponOnuOpticalInfoTable (DisplayString)
  tx: `${CDATA_BASE}.18.6.1.2`,
  rx: `${CDATA_BASE}.18.6.1.4`,
  temp: `${CDATA_BASE}.18.6.1.6`,
};

/** Profil NSCRTV (GPON 17409.2.8 / EPON 17409.2.3): kolom onuInfoTable & tabel optik ONU. */
interface NscrtvProfile {
  label: string;
  pon: 'gpon' | 'epon';
  name: string;
  serial: string;
  serialIsMac: boolean;
  model: string;
  oper: string;
  distance: string;
  rx: string;
  tx: string;
  temp: string;
  /** Opsional: waktu & alasan offline terakhir (firmware FD16xx GPON). */
  lastDownTime?: string;
  lastDownCause?: string;
  /** Opsional: Rx ONU terukur di OLT (centi-dBm), index = deviceIndex ONU. */
  oltRx?: string;
}
const NS_GPON = '1.3.6.1.4.1.17409.2.8.4';
const NS_EPON = '1.3.6.1.4.1.17409.2.3.4';
const NSCRTV_PROFILES: NscrtvProfile[] = [
  {
    label: 'NSCRTV GPON',
    pon: 'gpon',
    name: `${NS_GPON}.1.1.2`,
    serial: `${NS_GPON}.1.1.3`,
    serialIsMac: false,
    model: `${NS_GPON}.1.1.6`,
    oper: `${NS_GPON}.1.1.7`,
    distance: `${NS_GPON}.1.1.9`,
    lastDownTime: `${NS_GPON}.1.1.102`,
    lastDownCause: `${NS_GPON}.1.1.103`,
    oltRx: '1.3.6.1.4.1.17409.2.3.3.6.1.2',
    rx: `${NS_GPON}.4.1.4`,
    tx: `${NS_GPON}.4.1.5`,
    temp: `${NS_GPON}.4.1.8`,
  },
  {
    label: 'NSCRTV EPON',
    pon: 'epon',
    name: `${NS_EPON}.1.1.2`,
    serial: `${NS_EPON}.1.1.7`, // onuMacAddress
    serialIsMac: true,
    model: `${NS_EPON}.1.1.26`,
    oper: `${NS_EPON}.1.1.8`,
    distance: `${NS_EPON}.1.1.15`,
    rx: `${NS_EPON}.2.1.4`,
    tx: `${NS_EPON}.2.1.5`,
    temp: `${NS_EPON}.2.1.8`,
  },
];

/** Daftar OID yang dicoba (untuk Diagnosa SNMP). */
export const VENDOR_PROBES: Record<OltVendor, Array<{ label: string; oid: string }>> = {
  zte: [
    { label: 'ZTE C3xx zxGponOntDevMgmtTable (SN)', oid: '1.3.6.1.4.1.3902.1012.3.28.1.1.5' },
    { label: 'ZTE C3xx zxGponOntPhaseState', oid: '1.3.6.1.4.1.3902.1012.3.28.2.1.4' },
    { label: 'ZTE C3xx Rx ONU (ANI-G)', oid: '1.3.6.1.4.1.3902.1012.3.50.12.1.1.10' },
  ],
  zte6: [
    { label: 'ZTE C6xx zxAnGponSrvOnuMgmtTable (SN)', oid: '1.3.6.1.4.1.3902.1082.500.10.2.3.3.1.6' },
    { label: 'ZTE C6xx zxAnGponSrvOnuPhaseStatus', oid: '1.3.6.1.4.1.3902.1082.500.10.2.3.8.1.4' },
    { label: 'ZTE C6xx Rx ONU (ANI-G)', oid: '1.3.6.1.4.1.3902.1082.500.20.2.2.2.1.10' },
  ],
  cdata: [
    { label: 'CDATA-GPON gponOnuRunState (34592)', oid: CDATA.run },
    { label: 'CDATA-GPON gponOnuOpticalRxPower', oid: CDATA.rx },
    { label: 'NSCRTV GPON onuOperationStatus (17409.2.8)', oid: NSCRTV_PROFILES[0].oper },
    { label: 'NSCRTV GPON onuReceivedOpticalPower', oid: NSCRTV_PROFILES[0].rx },
    { label: 'NSCRTV EPON onuOperationStatus (17409.2.3)', oid: NSCRTV_PROFILES[1].oper },
    { label: 'NSCRTV EPON onuReceivedOpticalPower', oid: NSCRTV_PROFILES[1].rx },
  ],
  vsol: [],
};

/**
 * Index ONU C-Data. Dua format yang dikenal:
 *  - Standar MIB NSCRTV (GponDeviceIndex): device(8) card(8) port(8) onu(8), device ≠ 0.
 *  - Firmware FD16xx (mis. FD1604S V3.3.x): tipe(13 bit, 9 = ONU) | slot(4) | pon-1(4) | onu(12).
 *    Contoh dari OLT nyata: 0x480001 = gpon 0/0/1 ONU 1, 0x481001 = gpon 0/0/2 ONU 1,
 *    0x483030 = gpon 0/0/4 ONU 48 (cocok dengan tabel 34592…19.5.1.2 index .0.<pon>.<onu>).
 */
const nsDecode = (idx: number): { pon: string; onu: number } | null => {
  const dev = (idx >>> 24) & 0xff;
  if (dev === 0) {
    if (idx >>> 19 !== 9) return null; // bukan ONU (port GE/PON/perangkat)
    const slot = (idx >>> 16) & 0x7;
    const pon = ((idx >>> 12) & 0xf) + 1;
    const onu = idx & 0xfff;
    return onu ? { pon: `0/${slot}/${pon}`, onu } : null;
  }
  const onu = idx & 0xff;
  return onu ? { pon: `${dev}/${(idx >>> 16) & 0xff}/${(idx >>> 8) & 0xff}`, onu } : null;
};

/** Alasan offline terakhir (teks dari OLT) → status. */
const causeStatus = (cause: string): OnuStatus | null => {
  const c = cause.toLowerCase();
  if (c.includes('dying') || c.includes('power')) return 'dyinggasp';
  if (c.includes('los') || c.includes('lof') || c.includes('fiber')) return 'los';
  return null;
};

/** centi-dBm -> dBm (nilai sentinel seperti -65535/0x7FFFFFFF dibuang oleh sane()). */
const centi = (v: SnmpValue | undefined): number | null => {
  const n = asInt(v);
  return n === null ? null : sane(n / 100);
};

async function pollCdata34592(c: SnmpClient, warnings: string[], ctx: PollCtx): Promise<OnuRow[]> {
  // Cek cepat 1 baris: OLT dengan profil MIB lain tidak menunggu walk penuh.
  const [p1, p2] = await Promise.all(
    [CDATA.run, CDATA.sn].map((o) => c.walk(o, 1, 1).catch(() => new Map<string, SnmpValue>()))
  );
  if (!p1.size && !p2.size) return [];
  const { run, sn, desc, infoDesc, distance, lastDown, rx, tx, temp } = await walkCols(
    c,
    {
      run: { oid: CDATA.run, label: 'Status ONU' },
      sn: { oid: CDATA.sn, label: 'SN ONU' },
      rx: { oid: opt(ctx, CDATA.rx), label: 'Rx Power ONU' },
      desc: { oid: CDATA.desc, label: 'Deskripsi ONU' },
      infoDesc: { oid: CDATA.infoDesc, label: 'Info ONU' },
      lastDown: { oid: CDATA.lastDown, label: 'Last down ONU' },
      distance: { oid: opt(ctx, CDATA.distance), label: 'Jarak ONU' },
      tx: { oid: opt(ctx, CDATA.tx), label: 'Tx Power ONU' },
      temp: { oid: opt(ctx, CDATA.temp), label: 'Suhu ONU' },
    },
    warnings,
    CONCURRENCY
  );
  if (!run.size && !sn.size) return [];

  const keys = new Set<string>([...run.keys(), ...sn.keys()].map((k) => headKey(k, 4)));
  const rows: OnuRow[] = [];
  for (const k of keys) {
    const [dev, card, port, onu] = k.split('.');
    const r = asInt(run.get(k));
    const status: OnuStatus = r === 1 ? 'online' : r === 2 ? 'offline' : 'unknown';
    const d = asString(desc.get(k)) || asString(infoDesc.get(k));
    const dist = asInt(distance.get(k));
    rows.push({
      key: k,
      pon: `gpon${dev}/${card}/${port}`,
      onuId: Number(onu),
      name: d,
      description: asString(infoDesc.get(k)) !== d ? asString(infoDesc.get(k)) : '',
      serial: asString(sn.get(k)),
      type: '',
      status,
      statusText: status === 'online' ? 'online' : status === 'offline' ? 'offline' : String(r ?? '-'),
      rxPower: status === 'online' ? sane(asFloatFromText(rx.get(k))) : null,
      txPower: status === 'online' ? sane(asFloatFromText(tx.get(k))) : null,
      oltRxPower: null,
      temperature: status === 'online' ? asFloatFromText(temp.get(k)) : null,
      distance: dist !== null && dist > 0 ? dist : null,
      lastDown: asString(lastDown.get(k)),
    });
  }
  return rows;
}

async function pollNscrtv(c: SnmpClient, warnings: string[], p: NscrtvProfile, ctx: PollCtx): Promise<OnuRow[]> {
  const probe = await c.walk(p.oper, 1, 1).catch(() => new Map<string, SnmpValue>());
  if (!probe.size) return [];
  const none = { oid: '', label: '' };
  const cols = await walkCols(
    c,
    {
      oper: { oid: p.oper, label: `${p.label} status ONU` },
      name: { oid: p.name, label: `${p.label} nama ONU` },
      serial: { oid: p.serial, label: `${p.label} SN/MAC ONU` },
      rx: { oid: opt(ctx, p.rx), label: `${p.label} Rx ONU` },
      model: { oid: p.model, label: `${p.label} model ONU` },
      distance: { oid: opt(ctx, p.distance), label: `${p.label} jarak ONU` },
      tx: { oid: opt(ctx, p.tx), label: `${p.label} Tx ONU` },
      temp: { oid: opt(ctx, p.temp), label: `${p.label} suhu ONU` },
      downTime: p.lastDownTime ? { oid: p.lastDownTime, label: `${p.label} waktu offline` } : none,
      downCause: p.lastDownCause ? { oid: p.lastDownCause, label: `${p.label} alasan offline` } : none,
      oltRx: p.oltRx ? { oid: opt(ctx, p.oltRx), label: `${p.label} Rx di OLT` } : none,
    },
    warnings,
    CONCURRENCY
  );
  // Tabel optik ber-index { deviceIndex, card, port }: ambil baris pertama per ONU.
  const firstByDev = (m: Map<string, SnmpValue>) => {
    const out = new Map<string, SnmpValue>();
    for (const [k, v] of m) {
      const d = k.split('.')[0];
      if (!out.has(d)) out.set(d, v);
    }
    return out;
  };
  const rx = firstByDev(cols.rx);
  const tx = firstByDev(cols.tx);
  const temp = firstByDev(cols.temp);
  const oltRx = firstByDev(cols.oltRx);
  const { oper, name, serial, model, distance, downTime, downCause } = cols;

  const rows: OnuRow[] = [];
  for (const [k, v] of oper) {
    const dec = nsDecode(Number(k.split('.')[0]));
    if (!dec) continue; // baris port/perangkat, bukan ONU
    const o = asInt(v);
    let status: OnuStatus = o === 1 ? 'online' : o === 2 ? 'offline' : 'unknown';
    const cause = asString(downCause.get(k));
    if (status === 'offline') status = causeStatus(cause) ?? status;
    const online = status === 'online';
    const t = asInt(temp.get(k));
    const tc = t !== null ? t / 100 : null;
    const dist = asInt(distance.get(k));
    const sv = serial.get(k);
    const dt = asString(downTime.get(k));
    rows.push({
      key: k,
      pon: `${p.pon === 'gpon' ? 'GPON' : 'EPON'}${dec.pon}`,
      onuId: dec.onu,
      name: asString(name.get(k)),
      description: '',
      serial: p.serialIsMac ? asMac(sv) : zteSerial(sv),
      type: asString(model.get(k)),
      status,
      statusText: online
        ? 'online'
        : status === 'unknown'
          ? o === 3 ? 'testing' : String(o ?? '-')
          : cause || status,
      rxPower: online ? centi(rx.get(k)) : null,
      txPower: online ? centi(tx.get(k)) : null,
      oltRxPower: online ? centi(oltRx.get(k)) : null,
      temperature: online && tc !== null && tc > -40 && tc < 120 && tc !== 0 ? tc : null,
      distance: dist !== null && dist > 0 && dist < 100000 ? dist : null,
      lastDown: dt && !dt.startsWith('0000') ? (cause ? `${dt} (${cause})` : dt) : '',
    });
  }
  return rows;
}

async function pollCdata(c: SnmpClient, warnings: string[], ctx: PollCtx, known: OnuDriver): Promise<OnuRow[]> {
  const tried: string[] = [];
  const local: string[] = [];
  // Profil MIB yang berhasil pada polling sebelumnya dicoba lebih dulu (tanpa menebak ulang dari awal).
  const order: Array<'34592' | NscrtvProfile> = ['34592', ...NSCRTV_PROFILES];
  const knownIdx =
    known === 'cdata-34592' ? 0 : known === 'cdata-nscrtv-gpon' ? 1 : known === 'cdata-nscrtv-epon' ? 2 : -1;
  if (knownIdx > 0) order.unshift(...order.splice(knownIdx, 1));
  let rows: OnuRow[] = [];
  for (const p of order) {
    if (rows.length) break;
    if (p === '34592') {
      rows = await pollCdata34592(c, local, ctx);
      tried.push('CDATA-GPON (34592)');
      if (rows.length) ctx.driver = 'cdata-34592';
      continue;
    }
    rows = await pollNscrtv(c, local, p, ctx);
    tried.push(p.label);
    if (rows.length) ctx.driver = p.pon === 'gpon' ? 'cdata-nscrtv-gpon' : 'cdata-nscrtv-epon';
  }
  warnings.push(...local);
  if (rows.length) warnings.unshift(`Profil MIB C-Data terpakai: ${tried[tried.length - 1]}`);
  else warnings.push(`MIB C-Data yang dicoba: ${tried.join(', ')} — semuanya kosong.`);
  return rows;
}

/* ------------------------------ VSOL V1600D (EPON) ------------------------------ */

const VSOL_AUTH = '1.3.6.1.4.1.37950.1.1.5.12.1.12.1';
const VSOL_OPM = '1.3.6.1.4.1.37950.1.1.5.12.2.1.13.1';
const VSOL_LIST = '1.3.6.1.4.1.37950.1.1.5.12.1.9.1';
const VSOL_RXPWR = '1.3.6.1.4.1.37950.1.1.5.12.1.28.1';
const VSOL = {
  // onuAuthInfoTable, index { authInfoIndex }
  pon: `${VSOL_AUTH}.2`,
  onu: `${VSOL_AUTH}.3`,
  status: `${VSOL_AUTH}.5`,
  mac: `${VSOL_AUTH}.6`,
  type: `${VSOL_AUTH}.7`,
  desc: `${VSOL_AUTH}.10`,
  loid: `${VSOL_AUTH}.11`,
  // onuOpmDiagTable, index { ponId, onuId } (DisplayString)
  temp: `${VSOL_OPM}.3`,
  tx: `${VSOL_OPM}.6`,
  rx: `${VSOL_OPM}.7`,
  // onuListTable (cadangan), index { onuIndex }: ponId, llid, status (teks), mac
  listPon: `${VSOL_LIST}.2`,
  listLlid: `${VSOL_LIST}.3`,
  listStatus: `${VSOL_LIST}.4`,
  listMac: `${VSOL_LIST}.5`,
  // onuRecievePowerTable (cadangan Rx), index { onuid }: mac, power (teks)
  rpMac: `${VSOL_RXPWR}.2`,
  rpPower: `${VSOL_RXPWR}.3`,
};
/*
 * VSOL GPON (V1600G/V2800G): pohon 37950.1.1.6.1.1, index { pon, onu }.
 * Tidak ada MIB resmi di folder; kolom dipetakan dari hasil pindai OLT V1600G0B:
 *   .1.1.4  status 1=online 2=offline     .2.1.3 profil   .2.1.5 SN   .2.1.6 tipe
 *   .3.1.3  suhu  .3.1.4 tegangan  .3.1.5 bias  .3.1.6 Tx (dBm)  .3.1.7 Rx (dBm)   ("0.00" = tidak ada)
 *   .4.1.3  vendor  .4.1.14 model  .4.1.24 nama/deskripsi ONU
 */
const VG = '1.3.6.1.4.1.37950.1.1.6.1.1';
const VSOL_G = {
  status: `${VG}.1.1.4`,
  phase: `${VG}.1.1.5`,
  profile: `${VG}.2.1.3`,
  sn: `${VG}.2.1.5`,
  type: `${VG}.2.1.6`,
  temp: `${VG}.3.1.3`,
  tx: `${VG}.3.1.6`,
  rx: `${VG}.3.1.7`,
  vendor: `${VG}.4.1.3`,
  model: `${VG}.4.1.14`,
  name: `${VG}.4.1.24`,
};

VENDOR_PROBES.vsol = [
  { label: 'VSOL GPON status ONU (37950.1.1.6)', oid: VSOL_G.status },
  { label: 'VSOL GPON Rx ONU', oid: VSOL_G.rx },
  { label: 'VSOL onuAuthInfoTable', oid: VSOL.pon },
  { label: 'VSOL onuOpmDiagTable (Rx)', oid: VSOL.rx },
  { label: 'VSOL onuListTable', oid: VSOL.listPon },
  { label: 'VSOL onuRecievePowerTable', oid: VSOL.rpPower },
];

/** Status teks onuListTable, mis. "online", "Up", "offline", "Down". */
function vsolTextStatus(s: string): OnuStatus {
  if (/online|up|reg/i.test(s) && !/offline|down|unreg/i.test(s)) return 'online';
  if (/offline|down|deregister|unreg|power/i.test(s)) return 'offline';
  return 'unknown';
}

/** Nilai optik teks VSOL GPON; "0.00" / "N/A" berarti tidak ada pembacaan. */
const vsolOptic = (v: SnmpValue | undefined) => {
  const n = asFloatFromText(v);
  return n === null || n === 0 ? null : sane(n);
};

/**
 * Jumlah PON VSOL yang dibaca bersamaan. Diukur di V1600G (310 ONU): agen memproses semua permintaan
 * berurutan, paralel tidak mempercepat (59,6 vs 59,9 dtk) — bawaan 1 agar tidak membebani OLT.
 */
const VSOL_PON_PARALLEL = Math.min(8, Math.max(1, Number(process.env.OLT_MONITOR_VSOL_PON_PARALLEL) || 1));
/** ONU per PDU GET: tiap ONU ±100–350 ms di agen VSOL, jaga di bawah timeout SNMP. */
const VSOL_GET_BATCH = 4;

/**
 * GET per ONU, dikelompokkan per PON: PON berbeda dibaca paralel, ONU dalam satu PON berurutan.
 * Diukur di V1600G: kolom optik dibaca agen langsung dari ONU (±160 ms/ONU/kolom bila di-walk),
 * tetapi Rx+Tx+suhu satu ONU dalam satu PDU biayanya sama dengan satu kolom — jauh lebih cepat dari walk.
 */
async function vsolPerPonGet(
  c: SnmpClient,
  items: Array<{ pon: string; oids: string[] }>,
  warnings: string[],
  label: string
): Promise<Map<string, SnmpValue>> {
  const out = new Map<string, SnmpValue>();
  const byPon = new Map<string, string[][]>();
  for (const it of items) {
    const list = byPon.get(it.pon) || [];
    list.push(it.oids);
    byPon.set(it.pon, list);
  }
  let failed = 0;
  const fetch = async (oids: string[], split = true): Promise<void> => {
    try {
      for (const [k, v] of await c.get(oids)) out.set(k, v);
    } catch (err) {
      // PDU terlalu lama diproses: pecah dua lalu ulangi sekali.
      if (split && oids.length > 1 && isTimeout(err)) {
        const mid = Math.ceil(oids.length / 2);
        await fetch(oids.slice(0, mid), false);
        await fetch(oids.slice(mid), false);
      } else failed += oids.length;
    }
  };
  const queues = [...byPon.values()];
  let next = 0;
  const worker = async () => {
    while (next < queues.length) {
      const q = queues[next++];
      for (let i = 0; i < q.length; i += VSOL_GET_BATCH) await fetch(q.slice(i, i + VSOL_GET_BATCH).flat());
    }
  };
  await Promise.all(Array.from({ length: Math.min(VSOL_PON_PARALLEL, queues.length) }, worker));
  if (failed) warnings.push(`${label}: ${failed} nilai tidak terbaca (timeout).`);
  return out;
}

/** VSOL `ponPortTable` (kolom 1 = nomor PON), dipakai untuk mengetahui PON mana saja yang ada. */
const VSOL_PON_NO = '1.3.6.1.4.1.37950.1.1.5.10.1.2.1.1.1';
const vsolPonList = new Map<string, { at: number; pons: number[] }>();

async function vsolPonNumbers(c: SnmpClient): Promise<number[]> {
  const hit = vsolPonList.get(c.id);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.pons;
  const m = await c.walk(VSOL_PON_NO, 16, 64).catch(() => new Map<string, SnmpValue>());
  const pons = [...m.values()].map((v) => asInt(v)).filter((n): n is number => n !== null && n >= 1 && n <= 64);
  vsolPonList.set(c.id, { at: Date.now(), pons });
  return pons;
}

/**
 * Agen V1600GT (index `slot.pon.onu`) menghentikan walk di akhir PON pertama: GETNEXT tidak melompat
 * dari `0.1.x` ke `0.2.x`, padahal PON berikutnya ada. Walk dilanjutkan per PON untuk PON yang terlewat.
 * Daftar PON dari `ponPortTable`; bila tidak ada, PON berikutnya dicoba sampai 2 berturut-turut kosong.
 */
async function vsolWalkMissingPons(
  c: SnmpClient,
  cols: Record<string, { oid: string; map: Map<string, SnmpValue>; label: string }>,
  warnings: string[]
): Promise<void> {
  if (c.scope) return; // refresh sebagian: baris dibaca langsung per index, tidak ada walk yang terputus
  const status = cols.status.map;
  const first = status.keys().next().value as string | undefined;
  if (!first || first.split('.').length !== 3) return;
  const slot = first.split('.')[0];
  const seen = new Set([...status.keys()].map((k) => Number(k.split('.')[1])));
  const walkPon = async (p: number): Promise<boolean> => {
    let found = false;
    for (const col of Object.values(cols)) {
      if (!col.oid) continue;
      try {
        const m = await c.walk(`${col.oid}.${slot}.${p}`);
        for (const [k, v] of m) col.map.set(`${slot}.${p}.${k}`, v);
        if (col === cols.status) {
          found = m.size > 0;
          if (!found) return false;
        }
      } catch (err: any) {
        warnings.push(`${col.label} PON ${p}: ${err?.message || err}`);
        if (col === cols.status) return false;
      }
    }
    return found;
  };
  const listed = await vsolPonNumbers(c);
  if (listed.length) {
    for (const p of listed) if (!seen.has(p)) await walkPon(p);
    return;
  }
  let empty = 0;
  for (let p = Math.max(...seen) + 1; p <= 64 && empty < 2; p++) empty = (await walkPon(p)) ? 0 : empty + 1;
}

async function pollVsolGpon(c: SnmpClient, warnings: string[], ctx: PollCtx): Promise<OnuRow[]> {
  // Cek cepat: pohon GPON ada? (1 baris saja, agar OLT EPON tidak menunggu walk penuh.)
  const probe = await c.walk(VSOL_G.status, 1, 1).catch(() => new Map<string, SnmpValue>());
  if (!probe.size) return [];
  // Status, SN, tipe & nama di-walk (nama ±60 ms/ONU: walk lebih cepat dari GET per ONU).
  // Optik dibaca per ONU (lihat vsolPerPonGet): ±240 ms/ONU untuk Rx+Tx+suhu, vs ±480 ms bila 3 kolom di-walk.
  const { status, sn, type, name } = await walkCols(
    c,
    {
      status: { oid: VSOL_G.status, label: 'Status ONU (GPON)' },
      sn: { oid: VSOL_G.sn, label: 'SN ONU' },
      name: { oid: ctx.details ? VSOL_G.name : '', label: 'Nama ONU' },
      // Tipe (murah, ±5 dtk) ikut polling optik; polling pertama dibiarkan secepat mungkin.
      type: { oid: ctx.optical ? VSOL_G.type : '', label: 'Tipe ONU' },
    },
    warnings,
    VSOL_CONCURRENCY
  );
  if (!status.size) {
    warnings.push('Status ONU GPON VSOL tidak terbaca (lihat peringatan lain).');
    return [];
  }
  await vsolWalkMissingPons(
    c,
    {
      status: { oid: VSOL_G.status, map: status, label: 'Status ONU (GPON)' },
      sn: { oid: VSOL_G.sn, map: sn, label: 'SN ONU' },
      name: { oid: ctx.details ? VSOL_G.name : '', map: name, label: 'Nama ONU' },
      type: { oid: ctx.optical ? VSOL_G.type : '', map: type, label: 'Tipe ONU' },
    },
    warnings
  );
  // Index ONU: `pon.onu` (V1600G/V1600G0B) atau `slot.pon.onu` (V1600GT, mis. 0.1.3).
  const keys = [...status.keys()].filter((k) => /^\d+(\.\d+){1,2}$/.test(k));
  const ponOf = (k: string) => k.slice(0, k.lastIndexOf('.'));
  const isOnline = (k: string) => asInt(status.get(k)) === 1;

  let vals = new Map<string, SnmpValue>();
  const items: Array<{ pon: string; oids: string[] }> = [];
  for (const k of keys) {
    const oids: string[] = [];
    if (ctx.optical && isOnline(k)) oids.push(`${VSOL_G.rx}.${k}`, `${VSOL_G.tx}.${k}`, `${VSOL_G.temp}.${k}`);
    if (oids.length) items.push({ pon: ponOf(k), oids });
  }
  if (items.length) vals = await vsolPerPonGet(c, items, warnings, 'Redaman ONU');
  const val = (col: string, k: string) => vals.get(`${col}.${k}`);

  // Cadangan: agen menolak GET per ONU -> walk kolom seperti biasa.
  const anyOnline = keys.some(isOnline);
  if (ctx.optical && anyOnline && !keys.some((k) => val(VSOL_G.rx, k) != null)) {
    const rx = await walkCol(c, VSOL_G.rx, 'Rx Power ONU', warnings);
    for (const [k, v] of rx) vals.set(`${VSOL_G.rx}.${k}`, v);
  }

  const rows: OnuRow[] = [];
  for (const k of keys) {
    const parts = k.split('.');
    const o = parts[parts.length - 1];
    const p = parts[parts.length - 2];
    const slot = parts.length === 3 ? parts[0] : '0';
    const s = asInt(status.get(k));
    const st: OnuStatus = s === 1 ? 'online' : s === 2 ? 'offline' : 'unknown';
    const online = st === 'online';
    const tRaw = asFloatFromText(val(VSOL_G.temp, k));
    const t = tRaw === null || tRaw === 0 || tRaw < -40 || tRaw > 120 ? null : tRaw;
    const typ = asString(type.get(k));
    rows.push({
      key: k,
      pon: `GPON${slot}/${p}`,
      onuId: Number(o),
      name: asString(name.get(k)),
      description: '',
      serial: asString(sn.get(k)),
      type: typ && typ !== 'unknown' ? typ : '',
      status: st,
      statusText: online ? 'online' : st === 'offline' ? 'offline' : String(s ?? '-'),
      rxPower: online ? vsolOptic(val(VSOL_G.rx, k)) : null,
      txPower: online ? vsolOptic(val(VSOL_G.tx, k)) : null,
      oltRxPower: null,
      temperature: online ? t : null,
      distance: null,
      lastDown: '',
    });
  }
  return rows;
}

async function pollVsol(c: SnmpClient, warnings: string[], ctx: PollCtx, known: OnuDriver): Promise<OnuRow[]> {
  // V1600G / GPON dulu (kecuali polling sebelumnya sudah tahu ini EPON); bila kosong, pakai tabel EPON V1600D.
  if (known !== 'vsol-epon') {
    const gpon = await pollVsolGpon(c, warnings, ctx);
    if (gpon.length) {
      ctx.driver = 'vsol-gpon';
      return gpon;
    }
  }
  ctx.driver = 'vsol-epon';
  const { pon, onu, status, mac, type, desc, loid, rx, tx, temp } = await walkCols(
    c,
    {
      pon: { oid: VSOL.pon, label: 'PON ONU' },
      status: { oid: VSOL.status, label: 'Status ONU' },
      onu: { oid: VSOL.onu, label: 'ID ONU' },
      mac: { oid: VSOL.mac, label: 'MAC ONU' },
      rx: { oid: opt(ctx, VSOL.rx), label: 'Rx Power ONU' },
      type: { oid: VSOL.type, label: 'Tipe ONU' },
      desc: { oid: VSOL.desc, label: 'Deskripsi ONU' },
      loid: { oid: VSOL.loid, label: 'LOID ONU' },
      tx: { oid: opt(ctx, VSOL.tx), label: 'Tx Power ONU' },
      temp: { oid: opt(ctx, VSOL.temp), label: 'Suhu ONU' },
    },
    warnings,
    VSOL_CONCURRENCY
  );
  if (!pon.size && known === 'vsol-epon') {
    // Profil tersimpan ternyata salah (mis. firmware diganti): coba GPON juga.
    const gpon = await pollVsolGpon(c, warnings, ctx);
    if (gpon.length) {
      ctx.driver = 'vsol-gpon';
      return gpon;
    }
  }

  // Rx cadangan per MAC dari onuRecievePowerTable (dipakai bila onuOpmDiagTable kosong).
  let rxByMac = new Map<string, number | null>();
  if (!rx.size && ctx.optical) {
    const rpMac = await walkCol(c, VSOL.rpMac, 'MAC tabel Rx', warnings);
    const rpPower = await walkCol(c, VSOL.rpPower, 'Rx Power (onuRecievePowerTable)', warnings);
    for (const [k, m] of rpMac) rxByMac.set(asMac(m).toLowerCase(), sane(asFloatFromText(rpPower.get(k))));
  }
  const rxOf = (opmKey: string, mac: string) =>
    rx.size ? sane(asFloatFromText(rx.get(opmKey))) : rxByMac.get(mac.toLowerCase()) ?? null;

  const rows: OnuRow[] = [];
  if (pon.size) {
    for (const [idx, ponV] of pon) {
      const p = asInt(ponV) ?? 0;
      const o = asInt(onu.get(idx)) ?? Number(idx);
      const s = asInt(status.get(idx));
      const st: OnuStatus = s === 1 ? 'online' : s === 0 ? 'offline' : 'unknown';
      const opmKey = `${p}.${o}`;
      const m = asMac(mac.get(idx));
      rows.push({
        key: idx,
        pon: `EPON0/${p}`,
        onuId: o,
        name: asString(desc.get(idx)),
        description: asString(loid.get(idx)) ? `LOID: ${asString(loid.get(idx))}` : '',
        serial: m,
        type: asString(type.get(idx)),
        status: st,
        statusText: st === 'online' ? 'online' : st === 'offline' ? 'offline' : String(s ?? '-'),
        rxPower: st === 'online' ? rxOf(opmKey, m) : null,
        txPower: st === 'online' ? sane(asFloatFromText(tx.get(opmKey))) : null,
        oltRxPower: null,
        temperature: st === 'online' ? asFloatFromText(temp.get(opmKey)) : null,
        distance: null,
        lastDown: '',
      });
    }
    return rows;
  }

  // Cadangan: onuListTable.
  const lPon = await walkCol(c, VSOL.listPon, 'PON ONU (onuListTable)', warnings);
  if (!lPon.size) {
    warnings.push('Tabel VSOL yang dicoba: GPON (37950.1.1.6.1.1), onuAuthInfoTable, onuListTable — semuanya kosong.');
    return rows;
  }
  const { lLlid, lStatus, lMac } = await walkCols(
    c,
    {
      lLlid: { oid: VSOL.listLlid, label: 'LLID ONU' },
      lStatus: { oid: VSOL.listStatus, label: 'Status ONU' },
      lMac: { oid: VSOL.listMac, label: 'MAC ONU' },
    },
    warnings,
    VSOL_CONCURRENCY
  );
  for (const [idx, ponV] of lPon) {
    const p = asInt(ponV) ?? 0;
    const o = asInt(lLlid.get(idx)) ?? Number(idx);
    const sText = asString(lStatus.get(idx));
    const st = vsolTextStatus(sText);
    const m = asMac(lMac.get(idx));
    rows.push({
      key: idx,
      pon: `EPON0/${p}`,
      onuId: o,
      name: '',
      description: '',
      serial: m,
      type: '',
      status: st,
      statusText: sText || '-',
      rxPower: st === 'online' ? rxOf(`${p}.${o}`, m) : null,
      txPower: st === 'online' ? sane(asFloatFromText(tx.get(`${p}.${o}`))) : null,
      oltRxPower: null,
      temperature: st === 'online' ? asFloatFromText(temp.get(`${p}.${o}`)) : null,
      distance: null,
      lastDown: '',
    });
  }
  return rows;
}

/* ------------------------------ agregasi ------------------------------ */

const ponSortKey = (p: string) => p.replace(/\d+/g, (d) => d.padStart(5, '0'));

export function summarize(onus: OnuRow[]): Pick<PollResult, 'pons' | 'totals'> {
  const byPon = new Map<string, OnuRow[]>();
  for (const o of onus) {
    if (!byPon.has(o.pon)) byPon.set(o.pon, []);
    byPon.get(o.pon)!.push(o);
  }
  const pons: PonSummary[] = [...byPon.entries()]
    .sort((a, b) => ponSortKey(a[0]).localeCompare(ponSortKey(b[0])))
    .map(([pon, list]) => {
      const rxs = list.map((o) => o.rxPower).filter((x): x is number => x !== null);
      return {
        pon,
        total: list.length,
        online: list.filter((o) => o.status === 'online').length,
        offline: list.filter((o) => o.status !== 'online').length,
        los: list.filter((o) => o.status === 'los').length,
        dyinggasp: list.filter((o) => o.status === 'dyinggasp').length,
        avgRx: rxs.length ? Math.round((rxs.reduce((a, b) => a + b, 0) / rxs.length) * 100) / 100 : null,
        weak: rxs.filter((x) => x < RX_WEAK_DBM).length,
      };
    });
  const totals = {
    total: onus.length,
    online: onus.filter((o) => o.status === 'online').length,
    offline: onus.filter((o) => o.status !== 'online').length,
    los: onus.filter((o) => o.status === 'los').length,
    dyinggasp: onus.filter((o) => o.status === 'dyinggasp').length,
    weak: onus.filter((o) => o.rxPower !== null && o.rxPower < RX_WEAK_DBM).length,
  };
  return { pons, totals };
}

export async function pollVendor(
  c: SnmpClient,
  vendor: OltVendor,
  opts: { ztePhaseBase?: ZtePhaseBase; optical?: boolean; details?: boolean; knownDriver?: OnuDriver; deadline?: number } = {}
): Promise<PollResult> {
  const started = Date.now();
  const warnings: string[] = [];
  const optical = opts.optical !== false;
  const ctx: PollCtx = {
    driver: vendor === 'zte' || vendor === 'zte6' ? vendor : 'none',
    optical,
    details: opts.details ?? optical,
    deadline: opts.deadline ?? Date.now() + 140_000,
  };
  const known = opts.knownDriver || 'none';
  // Info sistem dibaca bersamaan dengan tabel ONU, kecuali agen yang tidak kuat permintaan paralel (VSOL).
  const serialAgent =
    (vendor === 'vsol' && VSOL_CONCURRENCY === 1) || Date.now() - (serialHosts.get(c.id) || 0) < SMALL_PDU_TTL_MS;
  const sysP = serialAgent ? Promise.resolve(await readSystem(c)) : readSystem(c);
  sysP.catch(() => undefined);
  let onus: OnuRow[];
  if (vendor === 'zte') onus = await pollZte(c, warnings, opts, ctx);
  else if (vendor === 'zte6') onus = await pollZte6(c, warnings, ctx);
  else if (vendor === 'cdata') onus = await pollCdata(c, warnings, ctx, known);
  else onus = await pollVsol(c, warnings, ctx, known);
  const system = await sysP;
  if (!onus.length) ctx.driver = 'none';

  onus.sort((a, b) => ponSortKey(a.pon).localeCompare(ponSortKey(b.pon)) || a.onuId - b.onuId);
  if (!onus.length) {
    warnings.push(
      'Tidak ada data ONU dari OID vendor. Pastikan tipe vendor benar dan view SNMP community mengizinkan MIB privat vendor.'
    );
  }
  return {
    driver: ctx.driver,
    system,
    onus,
    ...summarize(onus),
    warnings,
    polledAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    optical: ctx.optical,
    // Kosong = optik belum dibaca di polling ini (polling ringan menyalin nilai & waktunya dari hasil sebelumnya).
    opticalAt: ctx.optical ? new Date().toISOString() : '',
    // Hanya VSOL GPON yang melewati kolom deskriptif; vendor lain selalu membacanya.
    detailed: ctx.driver === 'vsol-gpon' ? ctx.details : true,
    detailsAt: ctx.driver !== 'vsol-gpon' || ctx.details ? new Date().toISOString() : '',
  };
}

/* ------------------------------ ONU belum teregister ------------------------------ */

/** ONU yang terdeteksi di port PON tetapi belum diotorisasi/didaftarkan (autofind / unconfigured). */
export interface UnregisteredOnu {
  key: string;
  pon: string;
  /** SN (GPON) atau MAC (EPON). */
  serial: string;
  type: string;
  loid: string;
  version: string;
  /** Waktu terdeteksi menurut OLT (teks), kosong bila tidak ada. */
  foundAt: string;
  info: string;
}

export interface UnregisteredResult {
  supported: boolean;
  source: string;
  onus: UnregisteredOnu[];
  warnings: string[];
  readAt: string;
}

const ZTE_UNCFG = '1.3.6.1.4.1.3902.1012.3.13.3.1'; // zxGponUnCfgSnOntInfoTable { oltId, idx }
const ZTE6_UNCFG = `${ZXANPON}.10.2.2.5.1`; // zxAnGponSrvUnConfOnuTable { ifIndex, idx }
const CDATA_AUTOFIND = `${CDATA_BASE}.18.5.1`; // gponOnuAutofindInfoTable { dev, card, port, id }
const NS_GPON_AUTOFIND = `${NS_GPON}.7.1`; // onuAutoFindTable { onuIndex }
const NS_EPON_AUTOFIND = `${NS_EPON}.6.1`; // onuAutoFindTable { onuIndex }
const VSOL_AUTOFIND = '1.3.6.1.4.1.37950.1.1.5.12.1.13.1'; // onuAutoFindTable { idx }

const ZTE_UNCFG_STATE: Record<number, string> = {
  1: 'initial',
  2: 'standby',
  3: 'power-setup',
  4: 'serial-number',
  5: 'ranging',
  6: 'operation',
  7: 'popup',
};

async function unregZte(c: SnmpClient, w: string[], six: boolean): Promise<UnregisteredOnu[]> {
  const base = six ? ZTE6_UNCFG : ZTE_UNCFG;
  const col = await walkCols(
    c,
    six
      ? {
          sn: { oid: `${base}.2`, label: 'SN ONU belum terdaftar' },
          loid: { oid: `${base}.4`, label: 'LOID' },
          type: { oid: `${base}.7`, label: 'Tipe' },
          ver: { oid: `${base}.8`, label: 'Versi software' },
          time: { oid: `${base}.9`, label: 'Waktu terdeteksi' },
          state: { oid: '', label: '' },
        }
      : {
          sn: { oid: `${base}.2`, label: 'SN ONU belum terdaftar' },
          loid: { oid: '', label: '' },
          type: { oid: '', label: '' },
          ver: { oid: '', label: '' },
          time: { oid: `${base}.7`, label: 'Waktu terdeteksi' },
          state: { oid: `${base}.6`, label: 'Status' },
        },
    w
  );
  if (!col.sn.size) return [];
  const ifIdx = [...new Set([...col.sn.keys()].map((k) => k.split('.')[0]))];
  const ponName = await zteResolvePonNames(c, ifIdx, six ? 'gpon_olt-' : 'gpon-olt_');
  return [...col.sn].map(([k, v]) => {
    const st = asInt(col.state.get(k));
    return {
      key: k,
      pon: ponName.get(k.split('.')[0]) || k.split('.')[0],
      serial: zteSerial(v),
      type: asString(col.type.get(k)),
      loid: asString(col.loid.get(k)),
      version: asString(col.ver.get(k)),
      foundAt: dateAndTime(col.time.get(k)),
      info: st !== null ? ZTE_UNCFG_STATE[st] || String(st) : '',
    };
  });
}

async function unregCdata34592(c: SnmpClient, w: string[]): Promise<UnregisteredOnu[]> {
  const col = await walkCols(
    c,
    {
      sn: { oid: `${CDATA_AUTOFIND}.3`, label: 'SN autofind' },
      vendor: { oid: `${CDATA_AUTOFIND}.5`, label: 'Vendor ID' },
      equip: { oid: `${CDATA_AUTOFIND}.7`, label: 'Equipment ID' },
      ver: { oid: `${CDATA_AUTOFIND}.8`, label: 'Versi software' },
      time: { oid: `${CDATA_AUTOFIND}.9`, label: 'Waktu terdeteksi' },
    },
    w
  );
  return [...col.sn].map(([k, v]) => {
    const [dev, card, port] = k.split('.');
    return {
      key: k,
      pon: `gpon${dev}/${card}/${port}`,
      serial: zteSerial(v),
      type: asString(col.equip.get(k)),
      loid: '',
      version: asString(col.ver.get(k)),
      foundAt: dateAndTime(col.time.get(k)),
      info: asString(col.vendor.get(k)),
    };
  });
}

/** NSCRTV: onuAutoFindOnuIndex memakai format index ONU yang sama (nomor ONU = urutan autofind). */
const nsAutofindPon = (k: string, prefix: string): string => {
  const idx = Number(k.split('.')[0]);
  const d = nsDecode(idx);
  if (d) return `${prefix}${d.pon}`;
  const dev = (idx >>> 24) & 0xff;
  if (dev === 0 && idx >>> 19 === 9) return `${prefix}0/${(idx >>> 16) & 0x7}/${((idx >>> 12) & 0xf) + 1}`;
  return `${prefix}?/${idx}`;
};

async function unregNsGpon(c: SnmpClient, w: string[]): Promise<UnregisteredOnu[]> {
  const col = await walkCols(
    c,
    {
      sn: { oid: `${NS_GPON_AUTOFIND}.3`, label: 'SN autofind' },
      type: { oid: `${NS_GPON_AUTOFIND}.2`, label: 'Tipe' },
      loid: { oid: `${NS_GPON_AUTOFIND}.5`, label: 'LOID' },
      time: { oid: `${NS_GPON_AUTOFIND}.7`, label: 'Waktu terdeteksi' },
      ver: { oid: `${NS_GPON_AUTOFIND}.8`, label: 'Versi software' },
      hw: { oid: `${NS_GPON_AUTOFIND}.9`, label: 'Versi hardware' },
    },
    w
  );
  return [...col.sn].map(([k, v]) => ({
    key: k,
    pon: nsAutofindPon(k, 'GPON'),
    serial: zteSerial(v),
    type: asString(col.type.get(k)),
    loid: asString(col.loid.get(k)),
    version: asString(col.ver.get(k)),
    foundAt: dateAndTime(col.time.get(k)),
    info: asString(col.hw.get(k)) ? `HW ${asString(col.hw.get(k))}` : '',
  }));
}

async function unregNsEpon(c: SnmpClient, w: string[]): Promise<UnregisteredOnu[]> {
  const col = await walkCols(
    c,
    {
      mac: { oid: `${NS_EPON_AUTOFIND}.2`, label: 'MAC autofind' },
      time: { oid: `${NS_EPON_AUTOFIND}.3`, label: 'Waktu terdeteksi' },
      loid: { oid: `${NS_EPON_AUTOFIND}.4`, label: 'LOID' },
    },
    w
  );
  return [...col.mac].map(([k, v]) => {
    const up = ticksToSec(col.time.get(k));
    return {
      key: k,
      pon: nsAutofindPon(k, 'EPON'),
      serial: asMac(v),
      type: '',
      loid: asString(col.loid.get(k)),
      version: '',
      foundAt: '',
      info: up !== null ? `terdeteksi saat uptime OLT ${Math.floor(up / 3600)} jam ${Math.floor((up % 3600) / 60)} mnt` : '',
    };
  });
}

async function unregVsolEpon(c: SnmpClient, w: string[]): Promise<UnregisteredOnu[]> {
  const col = await walkCols(
    c,
    {
      pon: { oid: `${VSOL_AUTOFIND}.2`, label: 'PON autofind' },
      mac: { oid: `${VSOL_AUTOFIND}.3`, label: 'MAC autofind' },
      timeout: { oid: `${VSOL_AUTOFIND}.4`, label: 'Timeout' },
      loid: { oid: `${VSOL_AUTOFIND}.5`, label: 'LOID' },
    },
    w,
    VSOL_CONCURRENCY
  );
  return [...col.mac].map(([k, v]) => {
    const t = asInt(col.timeout.get(k));
    return {
      key: k,
      pon: `EPON0/${asInt(col.pon.get(k)) ?? '?'}`,
      serial: asMac(v),
      type: '',
      loid: asString(col.loid.get(k)),
      version: '',
      foundAt: '',
      info: t !== null ? `hilang dari daftar dalam ${t} dtk` : '',
    };
  });
}

/**
 * Baca ONU yang belum teregister. `driver` = profil MIB hasil polling terakhir; bila belum
 * diketahui ('none'), semua tabel vendor itu dicoba berurutan.
 */
export async function readUnregistered(c: SnmpClient, vendor: OltVendor, driver: OnuDriver): Promise<UnregisteredResult> {
  const warnings: string[] = [];
  type Src = { id: OnuDriver; label: string; run: () => Promise<UnregisteredOnu[]> };
  const all: Src[] = [
    { id: 'zte', label: 'ZTE C3xx zxGponUnCfgSnOntInfoTable', run: () => unregZte(c, warnings, false) },
    { id: 'zte6', label: 'ZTE C6xx zxAnGponSrvUnConfOnuTable', run: () => unregZte(c, warnings, true) },
    { id: 'cdata-nscrtv-gpon', label: 'C-Data NSCRTV GPON onuAutoFindTable', run: () => unregNsGpon(c, warnings) },
    { id: 'cdata-34592', label: 'C-Data gponOnuAutofindInfoTable', run: () => unregCdata34592(c, warnings) },
    { id: 'cdata-nscrtv-epon', label: 'C-Data NSCRTV EPON onuAutoFindTable', run: () => unregNsEpon(c, warnings) },
    { id: 'vsol-epon', label: 'VSOL EPON onuAutoFindTable', run: () => unregVsolEpon(c, warnings) },
  ];
  const forVendor: Record<OltVendor, OnuDriver[]> = {
    zte: ['zte'],
    zte6: ['zte6'],
    cdata: ['cdata-nscrtv-gpon', 'cdata-34592', 'cdata-nscrtv-epon'],
    vsol: ['vsol-epon'],
  };
  const readAt = new Date().toISOString();
  if (driver === 'vsol-gpon') {
    return {
      supported: false,
      source: 'VSOL GPON',
      onus: [],
      warnings: ['MIB VSOL GPON (V1600G) yang tersedia tidak memuat tabel ONU belum teregister. Cek lewat CLI: show onu auto-find / show gpon onu uncfg.'],
      readAt,
    };
  }
  const ids = driver !== 'none' && forVendor[vendor].includes(driver) ? [driver] : forVendor[vendor];
  const tried: string[] = [];
  for (const id of ids) {
    const src = all.find((x) => x.id === id)!;
    tried.push(src.label);
    const onus = await src.run();
    if (onus.length) {
      onus.sort((a, b) => ponSortKey(a.pon).localeCompare(ponSortKey(b.pon)) || a.key.localeCompare(b.key, undefined, { numeric: true }));
      return { supported: true, source: src.label, onus, warnings, readAt };
    }
  }
  return { supported: true, source: tried.join(', '), onus: [], warnings, readAt };
}

/* ------------------------------ diagnosa ------------------------------ */

export interface ScannedColumn {
  /** OID kolom (OID tanpa komponen index terakhir). */
  oid: string;
  sample: string;
  /** Tebakan isi: SN GPON, MAC, dBm, teks status, dll. */
  tag: string;
}

export interface DiagnoseResult {
  sysObjectID: string;
  sysDescr: string;
  scan?: { root: string; columns: ScannedColumn[]; steps: number; truncated: boolean };
  probes: Array<{ label: string; oid: string; rows: number; sample: string[]; error?: string }>;
  enterprises: Array<{ label: string; oid: string; sample: string[]; error?: string }>;
}

const ENTERPRISE_ROOTS = [
  { label: 'ZTE C3xx (3902.1012)', oid: '1.3.6.1.4.1.3902.1012' },
  { label: 'ZTE C6xx (3902.1082)', oid: '1.3.6.1.4.1.3902.1082' },
  { label: 'C-Data (34592)', oid: '1.3.6.1.4.1.34592' },
  { label: 'C-Data FD / NSCRTV (17409)', oid: '1.3.6.1.4.1.17409' },
  { label: 'VSOL (37950)', oid: '1.3.6.1.4.1.37950' },
];

const fmtSample = (prefix: string, m: Map<string, SnmpValue>, n: number) =>
  [...m.entries()].slice(0, n).map(([k, v]) => {
    const val = Buffer.isBuffer(v)
      ? /^[\x20-\x7e]*$/.test(v.toString('latin1'))
        ? JSON.stringify(v.toString('latin1'))
        : `0x${v.toString('hex')}`
      : String(v);
    return `${prefix}.${k} = ${val.slice(0, 80)}`;
  });

const showValue = (v: SnmpValue) => {
  if (Buffer.isBuffer(v)) {
    const t = v.toString('latin1');
    return /^[\x20-\x7e]*$/.test(t) ? JSON.stringify(t) : `0x${v.toString('hex')}`;
  }
  return String(v);
};

function tagValue(v: SnmpValue): string {
  if (Buffer.isBuffer(v)) {
    const t = v.toString('latin1').trim();
    if (v.length === 8 && /^[A-Za-z]{4}$/.test(t.slice(0, 4)) && !/^[\x20-\x7e]{8}$/.test(t)) return 'SN-GPON(biner)';
    if (/^[A-Za-z]{4}[0-9A-Fa-f]{8}$/.test(t) || /^[A-Za-z]{4}-?[0-9A-Fa-f]{8}$/.test(t)) return 'SN-GPON';
    if (v.length === 6 && !/^[\x20-\x7e]{6}$/.test(t)) return 'MAC';
    if (/^([0-9a-f]{2}[:-]){5}[0-9a-f]{2}$/i.test(t)) return 'MAC';
    if (/^-?\d{1,2}(\.\d+)?\s*(\(?dbm\)?)?$/i.test(t) && /-/.test(t)) return 'dBm?';
    if (/dbm/i.test(t)) return 'dBm';
    if (/^(online|offline|up|down|working|los|dying|active|inactive)/i.test(t)) return 'STATUS';
    if (/^gpon|^epon|^pon/i.test(t)) return 'PON';
  }
  return '';
}

/**
 * Pindai pohon MIB dengan melompat antar-kolom (GETNEXT lalu lompat ke kolom berikutnya), jadi hanya
 * satu baris per kolom yang dibaca. Dipakai untuk menemukan tabel ONU pada firmware yang MIB-nya tidak ada.
 */
export async function scanColumns(
  c: SnmpClient,
  start: string,
  within: string,
  opts: { maxSteps?: number; budgetMs?: number; skip?: string[] } = {}
): Promise<NonNullable<DiagnoseResult['scan']>> {
  const maxSteps = opts.maxSteps ?? 1500;
  const deadline = Date.now() + (opts.budgetMs ?? 45_000);
  const columns: ScannedColumn[] = [];
  let cursor = start;
  let steps = 0;
  let truncated = false;
  const cmp = (a: string, b: string) => {
    const x = a.split('.').map(Number);
    const y = b.split('.').map(Number);
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      const d = (x[i] ?? -1) - (y[i] ?? -1);
      if (d) return d;
    }
    return 0;
  };
  while (true) {
    if (steps >= maxSteps || Date.now() > deadline) {
      truncated = true;
      break;
    }
    steps++;
    const next = await c.getNext(cursor).catch(() => null);
    if (!next || !next.oid.startsWith(within + '.') || cmp(next.oid, cursor) <= 0) break;
    const skip = opts.skip?.find((p) => next.oid.startsWith(p + '.'));
    if (skip) {
      const parts = skip.split('.');
      parts[parts.length - 1] = String(Number(parts[parts.length - 1]) + 1);
      cursor = parts.join('.');
      continue;
    }
    const parts = next.oid.split('.');
    const col = parts.slice(0, -1).join('.');
    columns.push({ oid: col, sample: `${next.oid} = ${showValue(next.value).slice(0, 60)}`, tag: tagValue(next.value) });
    // Lompat ke kolom berikutnya: naikkan komponen terakhir OID kolom.
    const colParts = col.split('.');
    colParts[colParts.length - 1] = String(Number(colParts[colParts.length - 1]) + 1);
    cursor = colParts.join('.');
  }
  return { root: within, columns, steps, truncated };
}

/**
 * Diagnosa: OID tabel ONU mana yang benar-benar dijawab OLT, plus beberapa OID pertama di bawah
 * tiap enterprise vendor (menunjukkan pohon MIB yang dipakai firmware).
 */
export async function diagnose(c: SnmpClient, vendor: OltVendor): Promise<DiagnoseResult> {
  const sys = await c.get(['1.3.6.1.2.1.1.2.0', '1.3.6.1.2.1.1.1.0']);
  const probes: DiagnoseResult['probes'] = [];
  for (const p of VENDOR_PROBES[vendor]) {
    try {
      const m = await c.walk(p.oid, 10, 2000);
      probes.push({ ...p, rows: m.size, sample: fmtSample(p.oid, m, 3) });
    } catch (err: any) {
      probes.push({ ...p, rows: 0, sample: [], error: err?.message || String(err) });
    }
  }
  const enterprises: DiagnoseResult['enterprises'] = [];
  for (const e of ENTERPRISE_ROOTS) {
    try {
      const m = await c.walk(e.oid, 8, 8);
      enterprises.push({ ...e, sample: fmtSample(e.oid, m, 8) });
    } catch (err: any) {
      enterprises.push({ ...e, sample: [], error: err?.message || String(err) });
    }
  }
  // Pindai pohon vendor (kecuali cabang konfigurasi switch yang besar) untuk menemukan tabel ONU.
  let scan: DiagnoseResult['scan'];
  if (vendor === 'vsol') {
    scan = await scanColumns(c, '1.3.6.1.4.1.37950', '1.3.6.1.4.1.37950', {
      skip: ['1.3.6.1.4.1.37950.1.1.5.10'],
    }).catch(() => undefined);
  } else if (vendor === 'cdata') {
    const a = await scanColumns(c, '1.3.6.1.4.1.17409', '1.3.6.1.4.1.17409', { budgetMs: 20_000, maxSteps: 700 }).catch(() => undefined);
    const b = await scanColumns(c, '1.3.6.1.4.1.34592', '1.3.6.1.4.1.34592', { budgetMs: 20_000, maxSteps: 700 }).catch(() => undefined);
    if (a || b) {
      scan = {
        root: '1.3.6.1.4.1.17409 + 1.3.6.1.4.1.34592',
        columns: [...(a?.columns || []), ...(b?.columns || [])],
        steps: (a?.steps || 0) + (b?.steps || 0),
        truncated: Boolean(a?.truncated || b?.truncated),
      };
    }
  }
  return {
    sysObjectID: asString(sys.get('1.3.6.1.2.1.1.2.0')),
    sysDescr: asString(sys.get('1.3.6.1.2.1.1.1.0')),
    scan,
    probes,
    enterprises,
  };
}
