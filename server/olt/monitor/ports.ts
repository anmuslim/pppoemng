import { SnmpClient, SnmpValue, asInt, asString, ticksToSec } from './snmp.js';
import type { PonSummary } from './vendors.js';

/* ------------------------------------------------------------------ *
 *  Port Manager & Informasi OLT (MIB standar, berlaku untuk semua vendor):
 *   - IF-MIB ifTable/ifXTable: nama, status, kecepatan, counter 64-bit → traffic (bps).
 *   - HOST-RESOURCES-MIB hrProcessorLoad / hrStorage: CPU & memori bila didukung agen.
 *  Traffic dihitung dari selisih counter antar pembacaan (disimpan di memori server).
 * ------------------------------------------------------------------ */

const IF = {
  descr: '1.3.6.1.2.1.2.2.1.2',
  type: '1.3.6.1.2.1.2.2.1.3',
  speed: '1.3.6.1.2.1.2.2.1.5',
  admin: '1.3.6.1.2.1.2.2.1.7',
  oper: '1.3.6.1.2.1.2.2.1.8',
  lastChange: '1.3.6.1.2.1.2.2.1.9',
  inOctets: '1.3.6.1.2.1.2.2.1.10',
  outOctets: '1.3.6.1.2.1.2.2.1.16',
  name: '1.3.6.1.2.1.31.1.1.1.1',
  hcIn: '1.3.6.1.2.1.31.1.1.1.6',
  hcOut: '1.3.6.1.2.1.31.1.1.1.10',
  highSpeed: '1.3.6.1.2.1.31.1.1.1.15',
  alias: '1.3.6.1.2.1.31.1.1.1.18',
};
const SYS_EXTRA = {
  objectId: '1.3.6.1.2.1.1.2.0',
  contact: '1.3.6.1.2.1.1.4.0',
  descr: '1.3.6.1.2.1.1.1.0',
  uptime: '1.3.6.1.2.1.1.3.0',
  name: '1.3.6.1.2.1.1.5.0',
  location: '1.3.6.1.2.1.1.6.0',
};
const HR_CPU = '1.3.6.1.2.1.25.3.3.1.2';
const HR_STORAGE = '1.3.6.1.2.1.25.2.3.1'; // .2 type, .4 unit, .5 size, .6 used
const HR_RAM_TYPE = '1.3.6.1.2.1.25.2.1.2';

/** Batas interface yang dibaca (ifTable ZTE bisa berisi ribuan interface ONU virtual). */
const MAX_IF_ROWS = 6000;

export type PortKind = 'pon' | 'uplink';

export interface PortRow {
  ifIndex: number;
  name: string;
  alias: string;
  kind: PortKind;
  admin: 'up' | 'down' | 'testing' | 'unknown';
  oper: 'up' | 'down' | 'unknown';
  speedMbps: number | null;
  inBps: number | null;
  outBps: number | null;
  /** Ringkasan ONU di port PON ini (dari polling terakhir). */
  onu: PonSummary | null;
}

export interface OltInfo {
  sysName: string;
  sysDescr: string;
  sysLocation: string;
  sysContact: string;
  sysObjectID: string;
  uptimeSec: number | null;
  cpuPercent: number | null;
  memPercent: number | null;
}

const prevCounters = new Map<string, { at: number; c: Map<number, { i: bigint; o: bigint }> }>();

const big = (v: SnmpValue | undefined): bigint | null => {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return BigInt(Math.max(0, Math.floor(v)));
  if (Buffer.isBuffer(v)) {
    // Counter64 dari net-snmp: Buffer big-endian.
    let n = 0n;
    for (const b of v) n = (n << 8n) | BigInt(b);
    return n;
  }
  const s = String(v).trim();
  return /^\d+$/.test(s) ? BigInt(s) : null;
};

/** Kunci normalisasi untuk mencocokkan nama ifName dengan nama PON dari polling ONU. */
export const ponMatchKey = (s: string) =>
  s
    .toLowerCase()
    .replace(/[-_ ]?olt[-_ ]?/g, '')
    .replace(/[^a-z0-9/]/g, '');

const PON_RE = /(^|[^a-z])(gpon|epon|xgpon|xgspon|pon)[^a-z]?.*\d/i;
const ONU_IF_RE = /onu|vport|ont|\d+:\d+/i;
const UPLINK_RE = /^(x?ge|gei|xgei|xe|eth|ethernet|gigabit|tengig|10ge|25ge|40ge|100ge|smartgroup|trunk|lag|sfp|uplink|ge-|xg)/i;
const SKIP_RE = /vlan|loopback|null|^lo\b|mng|mgmt|console|tunnel|vif|bridge|cpu|dummy|inband|outband/i;

function classify(name: string, ifType: number | null): PortKind | null {
  const n = name.trim();
  if (!n || SKIP_RE.test(n) || ONU_IF_RE.test(n)) return null;
  if (PON_RE.test(n)) return 'pon';
  if (UPLINK_RE.test(n) || ifType === 6 || ifType === 117 || ifType === 62) return 'uplink';
  return null;
}

/** Nama interface (ifIndex -> ifName) per OLT, dipakai ulang oleh VLAN & detail port. */
const ifNameCache = new Map<string, { at: number; names: Map<number, string> }>();
const IF_NAME_TTL_MS = 10 * 60_000;

function rememberIfNames(deviceId: string, raw: Map<string, SnmpValue>) {
  const names = new Map<number, string>();
  for (const [k, v] of raw) {
    const n = asString(v);
    if (n) names.set(Number(k), n);
  }
  ifNameCache.set(deviceId, { at: Date.now(), names });
  return names;
}

export async function ifNamesFor(deviceId: string, c: SnmpClient): Promise<Map<number, string>> {
  const hit = ifNameCache.get(deviceId);
  if (hit && Date.now() - hit.at < IF_NAME_TTL_MS) return hit.names;
  let raw = await walkSafe(c, IF.name);
  if (!raw.size) raw = await walkSafe(c, IF.descr);
  return rememberIfNames(deviceId, raw);
}

const statusOf = (v: SnmpValue | undefined, map: Record<number, string>) => (map[asInt(v) ?? -1] || 'unknown') as any;

async function walkSafe(c: SnmpClient, oid: string, max = MAX_IF_ROWS) {
  return c.walk(oid, 25, max).catch(() => new Map<string, SnmpValue>());
}

export async function readPorts(
  deviceId: string,
  c: SnmpClient,
  pons: PonSummary[]
): Promise<{ ports: PortRow[]; warnings: string[] }> {
  const warnings: string[] = [];
  let names = await walkSafe(c, IF.name);
  if (!names.size) names = await walkSafe(c, IF.descr);
  if (!names.size) {
    warnings.push('IF-MIB (ifName/ifDescr) tidak dijawab OLT: daftar port tidak tersedia.');
    return { ports: [], warnings };
  }
  rememberIfNames(deviceId, names);
  if (names.size >= MAX_IF_ROWS) warnings.push(`Interface dibatasi ${MAX_IF_ROWS} baris pertama.`);

  const kinds = new Map<number, PortKind>();
  const types = await walkSafe(c, IF.type);
  for (const [k, v] of names) {
    const idx = Number(k);
    const kind = classify(asString(v), asInt(types.get(k)));
    if (kind) kinds.set(idx, kind);
  }
  // Hanya baca kolom lain untuk port yang relevan (GET per index, jauh lebih ringan dari walk penuh).
  const idxs = [...kinds.keys()].sort((a, b) => a - b).slice(0, 512);
  const cols = ['admin', 'oper', 'highSpeed', 'speed', 'hcIn', 'hcOut', 'inOctets', 'outOctets', 'alias'] as const;
  const oids = idxs.flatMap((i) => cols.map((col) => `${IF[col]}.${i}`));
  const vals = await c.getMany(oids, 30);
  const at = Date.now();
  const prev = prevCounters.get(deviceId);
  const cur = new Map<number, { i: bigint; o: bigint }>();

  const ponByKey = new Map(pons.map((p) => [ponMatchKey(p.pon), p]));
  const ports: PortRow[] = [];
  for (const i of idxs) {
    const g = (col: (typeof cols)[number]) => vals.get(`${IF[col]}.${i}`);
    const hs = asInt(g('highSpeed'));
    const sp = asInt(g('speed'));
    const inC = big(g('hcIn')) ?? big(g('inOctets'));
    const outC = big(g('hcOut')) ?? big(g('outOctets'));
    let inBps: number | null = null;
    let outBps: number | null = null;
    if (inC !== null && outC !== null) {
      cur.set(i, { i: inC, o: outC });
      const p = prev?.c.get(i);
      const dt = prev ? (at - prev.at) / 1000 : 0;
      if (p && dt >= 5 && dt <= 3600) {
        const di = inC - p.i;
        const dout = outC - p.o;
        if (di >= 0n) inBps = Math.round((Number(di) * 8) / dt);
        if (dout >= 0n) outBps = Math.round((Number(dout) * 8) / dt);
      }
    }
    const name = asString(names.get(String(i)));
    const kind = kinds.get(i)!;
    ports.push({
      ifIndex: i,
      name,
      alias: asString(g('alias')),
      kind,
      admin: statusOf(g('admin'), { 1: 'up', 2: 'down', 3: 'testing' }),
      oper: statusOf(g('oper'), { 1: 'up', 2: 'down' }),
      speedMbps: hs ? hs : sp ? Math.round(sp / 1e6) : null,
      inBps,
      outBps,
      onu: kind === 'pon' ? ponByKey.get(ponMatchKey(name)) ?? null : null,
    });
  }
  if (cur.size) prevCounters.set(deviceId, { at, c: cur });
  if (!prev && ports.length) warnings.push('Traffic tampil mulai pembacaan berikutnya (butuh dua sampel counter).');

  // Port PON dari polling ONU yang tidak ada di IF-MIB tetap ditampilkan.
  const matched = new Set(ports.filter((p) => p.onu).map((p) => ponMatchKey(p.onu!.pon)));
  for (const p of pons) {
    if (matched.has(ponMatchKey(p.pon))) continue;
    ports.push({
      ifIndex: 0,
      name: p.pon,
      alias: '',
      kind: 'pon',
      admin: 'unknown',
      oper: p.online > 0 ? 'up' : 'unknown',
      speedMbps: null,
      inBps: null,
      outBps: null,
      onu: p,
    });
  }
  const sortKey = (s: string) => s.replace(/\d+/g, (d) => d.padStart(5, '0'));
  ports.sort((a, b) => a.kind.localeCompare(b.kind) || sortKey(a.name).localeCompare(sortKey(b.name)));
  return { ports, warnings };
}

export async function readInfo(c: SnmpClient): Promise<OltInfo> {
  const r = await c.get(Object.values(SYS_EXTRA));
  const cpu = await walkSafe(c, HR_CPU, 256);
  const loads = [...cpu.values()].map((v) => asInt(v)).filter((v): v is number => v !== null && v >= 0 && v <= 100);
  let memPercent: number | null = null;
  const stType = await walkSafe(c, `${HR_STORAGE}.2`, 256);
  for (const [k, v] of stType) {
    if (asString(v) !== HR_RAM_TYPE && String(v) !== HR_RAM_TYPE) continue;
    const m = await c.get([`${HR_STORAGE}.5.${k}`, `${HR_STORAGE}.6.${k}`]).catch(() => new Map<string, SnmpValue>());
    const size = asInt(m.get(`${HR_STORAGE}.5.${k}`));
    const used = asInt(m.get(`${HR_STORAGE}.6.${k}`));
    if (size && used !== null) memPercent = Math.round((used / size) * 1000) / 10;
    break;
  }
  return {
    sysName: asString(r.get(SYS_EXTRA.name)),
    sysDescr: asString(r.get(SYS_EXTRA.descr)),
    sysLocation: asString(r.get(SYS_EXTRA.location)),
    sysContact: asString(r.get(SYS_EXTRA.contact)),
    sysObjectID: asString(r.get(SYS_EXTRA.objectId)),
    uptimeSec: ticksToSec(r.get(SYS_EXTRA.uptime)),
    cpuPercent: loads.length ? Math.round(loads.reduce((a, b) => a + b, 0) / loads.length) : null,
    memPercent,
  };
}
