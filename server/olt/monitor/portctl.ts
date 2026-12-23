import { badRequest } from '../../errors.js';
import { SnmpClient, SnmpSetVarbind, SnmpValue, asInt, asMac, asString, ticksToSec } from './snmp.js';
import type { OltVendor } from './vendors.js';
import type { PortRow } from './ports.js';

/* ------------------------------------------------------------------ *
 *  Detail port (PON & uplink) + aktif/nonaktif port PON.
 *   - IF-MIB ifTable/ifXTable: status, MTU, MAC, kecepatan, counter paket & error.
 *   - EtherLike-MIB dot3StatsDuplexStatus: duplex (port Ethernet).
 *   - ZTE: ZTE-AN-OPTICAL-MODULE-MIB zxAnOpticalModuleInfoTable (3902.1082.30.40.2.4, index ifIndex):
 *     daya Tx/Rx modul optik, suhu, tegangan, bias, vendor & SN modul.
 *   - VSOL V1600D: ponPortConfigTable / ponPortLinkTable (37950.1.1.5.10.1.2).
 *  Aktif/nonaktif PON: VSOL ponPortAdminStatus (enable 1 / disable 0), selain itu IF-MIB ifAdminStatus.
 *  Port uplink sengaja tidak bisa dimatikan dari sini (risiko memutus akses manajemen OLT).
 * ------------------------------------------------------------------ */

const IFT = '1.3.6.1.2.1.2.2.1';
const IFX = '1.3.6.1.2.1.31.1.1.1';
const IF_COLS = {
  descr: `${IFT}.2`,
  type: `${IFT}.3`,
  mtu: `${IFT}.4`,
  speed: `${IFT}.5`,
  mac: `${IFT}.6`,
  admin: `${IFT}.7`,
  oper: `${IFT}.8`,
  lastChange: `${IFT}.9`,
  inOctets: `${IFT}.10`,
  inUcast: `${IFT}.11`,
  inDiscards: `${IFT}.13`,
  inErrors: `${IFT}.14`,
  inUnknown: `${IFT}.15`,
  outOctets: `${IFT}.16`,
  outUcast: `${IFT}.17`,
  outDiscards: `${IFT}.19`,
  outErrors: `${IFT}.20`,
  name: `${IFX}.1`,
  inMcast: `${IFX}.2`,
  inBcast: `${IFX}.3`,
  outMcast: `${IFX}.4`,
  outBcast: `${IFX}.5`,
  hcIn: `${IFX}.6`,
  hcInUcast: `${IFX}.7`,
  hcInMcast: `${IFX}.8`,
  hcInBcast: `${IFX}.9`,
  hcOut: `${IFX}.10`,
  hcOutUcast: `${IFX}.11`,
  hcOutMcast: `${IFX}.12`,
  hcOutBcast: `${IFX}.13`,
  highSpeed: `${IFX}.15`,
  alias: `${IFX}.18`,
  duplex: '1.3.6.1.2.1.10.7.2.1.19',
  fcs: '1.3.6.1.2.1.10.7.2.1.3',
} as const;
type IfCol = keyof typeof IF_COLS;

const SYS_UPTIME = '1.3.6.1.2.1.1.3.0';
const ZTE_OPT = '1.3.6.1.4.1.3902.1082.30.40.2.4.1';
const ZTE_OPT_COLS = {
  rx: 2,
  tx: 3,
  rate: 4,
  bias: 5,
  voltage: 6,
  wavelength: 7,
  temp: 8,
  vendorPn: 11,
  vendorName: 12,
  vendorSn: 13,
  moduleType: 15,
} as const;
const VSOL_PON = '1.3.6.1.4.1.37950.1.1.5.10.1.2';

const IF_TYPE: Record<number, string> = {
  1: 'other',
  6: 'ethernetCsmacd',
  24: 'softwareLoopback',
  53: 'propVirtual',
  117: 'gigabitEthernet',
  135: 'l2vlan',
  136: 'l3ipvlan',
  161: 'ieee8023adLag',
  250: 'gpon',
  251: 'vdsl2',
  300: 'xgpon',
};

export interface PortCounters {
  inOctets: string | null;
  outOctets: string | null;
  inUcast: string | null;
  outUcast: string | null;
  inMcast: string | null;
  outMcast: string | null;
  inBcast: string | null;
  outBcast: string | null;
  inErrors: number | null;
  outErrors: number | null;
  inDiscards: number | null;
  outDiscards: number | null;
  inUnknown: number | null;
  fcsErrors: number | null;
}

export interface PortOptical {
  rxDbm: number | null;
  txDbm: number | null;
  tempC: number | null;
  voltageV: number | null;
  biasMa: number | null;
  wavelengthNm: number | null;
  rateGbps: number | null;
  vendor: string;
  partNumber: string;
  serial: string;
  moduleType: string;
}

export interface PortDetail {
  ifIndex: number;
  name: string;
  descr: string;
  alias: string;
  type: string;
  mtu: number | null;
  mac: string;
  admin: PortRow['admin'];
  oper: PortRow['oper'];
  speedMbps: number | null;
  duplex: 'full' | 'half' | 'unknown' | null;
  /** Detik sejak status port terakhir berubah (ifLastChange relatif ke sysUpTime). */
  lastChangeAgoSec: number | null;
  counters: PortCounters;
  inBps: number | null;
  outBps: number | null;
  optical: PortOptical | null;
  /** Data khusus vendor (mis. status link PON VSOL). */
  extra: Array<{ label: string; value: string }>;
  readAt: string;
  warnings: string[];
}

const big = (v: SnmpValue | undefined): bigint | null => {
  if (v === null || v === undefined) return null;
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? BigInt(Math.max(0, Math.floor(v))) : null;
  if (Buffer.isBuffer(v)) {
    let n = 0n;
    for (const b of v) n = (n << 8n) | BigInt(b);
    return n;
  }
  const s = String(v).trim();
  return /^\d+$/.test(s) ? BigInt(s) : null;
};
const bigStr = (...vs: Array<SnmpValue | undefined>) => {
  for (const v of vs) {
    const b = big(v);
    if (b !== null) return b.toString();
  }
  return null;
};

const prevSample = new Map<string, { at: number; i: bigint; o: bigint }>();

/** Nomor port PON VSOL dari nama ("PON1", "EPON0/3", "pon 4") — angka terakhir di nama. */
export const vsolPonNo = (name: string): number | null => {
  if (!/pon/i.test(name)) return null;
  const n = Number(/(\d+)\D*$/.exec(name)?.[1]);
  return Number.isInteger(n) && n >= 1 && n <= 64 ? n : null;
};

export async function readPortDetail(
  c: SnmpClient,
  deviceId: string,
  vendor: OltVendor,
  port: Pick<PortRow, 'ifIndex' | 'name' | 'kind'>
): Promise<PortDetail> {
  const warnings: string[] = [];
  const i = port.ifIndex;
  const oids: string[] = [SYS_UPTIME];
  if (i > 0) for (const col of Object.values(IF_COLS)) oids.push(`${col}.${i}`);
  const zteOpt = (vendor === 'zte' || vendor === 'zte6') && i > 0;
  if (zteOpt) for (const n of Object.values(ZTE_OPT_COLS)) oids.push(`${ZTE_OPT}.${n}.${i}`);
  const vsolNo = vendor === 'vsol' && port.kind === 'pon' ? vsolPonNo(port.name) : null;
  if (vsolNo) oids.push(`${VSOL_PON}.1.1.3.${vsolNo}`, `${VSOL_PON}.3.1.2.${vsolNo}`, `${VSOL_PON}.3.1.3.${vsolNo}`);

  const vals = await c.getMany(oids, 16);
  if (![...vals.values()].some((v) => v !== null)) throw new Error('OLT tidak menjawab permintaan detail port.');
  const g = (col: IfCol) => vals.get(`${IF_COLS[col]}.${i}`);
  const at = Date.now();

  let inBps: number | null = null;
  let outBps: number | null = null;
  const inC = big(g('hcIn')) ?? big(g('inOctets'));
  const outC = big(g('hcOut')) ?? big(g('outOctets'));
  if (i > 0 && inC !== null && outC !== null) {
    const key = `${deviceId}:${i}`;
    const p = prevSample.get(key);
    const dt = p ? (at - p.at) / 1000 : 0;
    if (p && dt >= 2 && dt <= 3600) {
      if (inC >= p.i) inBps = Math.round((Number(inC - p.i) * 8) / dt);
      if (outC >= p.o) outBps = Math.round((Number(outC - p.o) * 8) / dt);
    }
    prevSample.set(key, { at, i: inC, o: outC });
    if (prevSample.size > 5000) prevSample.delete(prevSample.keys().next().value!);
  }

  const upSec = ticksToSec(vals.get(SYS_UPTIME));
  const lcSec = ticksToSec(g('lastChange'));
  const hs = asInt(g('highSpeed'));
  const sp = asInt(g('speed'));
  const duplex = asInt(g('duplex'));

  let optical: PortOptical | null = null;
  if (zteOpt) {
    const o = (k: keyof typeof ZTE_OPT_COLS) => vals.get(`${ZTE_OPT}.${ZTE_OPT_COLS[k]}.${i}`);
    const milli = (k: keyof typeof ZTE_OPT_COLS) => {
      const n = asInt(o(k));
      // Nilai sentinel (tanpa modul) biasanya sangat kecil/besar: abaikan.
      return n === null || Math.abs(n) >= 2_000_000 ? null : Math.round(n) / 1000;
    };
    const opt: PortOptical = {
      rxDbm: milli('rx'),
      txDbm: milli('tx'),
      tempC: milli('temp'),
      voltageV: milli('voltage'),
      biasMa: milli('bias'),
      wavelengthNm: asInt(o('wavelength')) || null,
      rateGbps: asInt(o('rate')) ? asInt(o('rate'))! / 10 : null,
      vendor: asString(o('vendorName')),
      partNumber: asString(o('vendorPn')),
      serial: asString(o('vendorSn')),
      moduleType: asString(o('moduleType')),
    };
    if (Object.values(opt).some((v) => v !== null && v !== '')) optical = opt;
  }

  const extra: PortDetail['extra'] = [];
  let admin: PortRow['admin'] = ({ 1: 'up', 2: 'down', 3: 'testing' } as const)[asInt(g('admin')) ?? -1] || 'unknown';
  let oper: PortRow['oper'] = ({ 1: 'up', 2: 'down' } as const)[asInt(g('oper')) ?? -1] || 'unknown';
  if (vsolNo) {
    const a = asInt(vals.get(`${VSOL_PON}.1.1.3.${vsolNo}`));
    const l = asInt(vals.get(`${VSOL_PON}.3.1.2.${vsolNo}`));
    const s = asString(vals.get(`${VSOL_PON}.3.1.3.${vsolNo}`));
    if (a !== null) admin = a === 1 ? 'up' : 'down';
    if (l !== null) oper = l === 1 ? 'up' : 'down';
    extra.push({ label: 'Nomor PON (VSOL)', value: String(vsolNo) });
    if (s) extra.push({ label: 'Kecepatan link PON', value: s });
  }
  if (i <= 0) warnings.push('Port ini tidak ditemukan di IF-MIB: hanya ringkasan ONU yang tersedia.');

  const num = (col: IfCol) => asInt(g(col));
  return {
    ifIndex: i,
    name: asString(g('name')) || port.name,
    descr: asString(g('descr')),
    alias: asString(g('alias')),
    type: IF_TYPE[asInt(g('type')) ?? -1] || (asInt(g('type')) ? `tipe ${asInt(g('type'))}` : ''),
    mtu: num('mtu'),
    mac: asMac(g('mac')),
    admin,
    oper,
    speedMbps: hs ? hs : sp ? Math.round(sp / 1e6) : null,
    duplex: duplex === 3 ? 'full' : duplex === 2 ? 'half' : duplex === 1 ? 'unknown' : null,
    lastChangeAgoSec: upSec !== null && lcSec !== null && lcSec > 0 && upSec >= lcSec ? upSec - lcSec : null,
    counters: {
      inOctets: bigStr(g('hcIn'), g('inOctets')),
      outOctets: bigStr(g('hcOut'), g('outOctets')),
      inUcast: bigStr(g('hcInUcast'), g('inUcast')),
      outUcast: bigStr(g('hcOutUcast'), g('outUcast')),
      inMcast: bigStr(g('hcInMcast'), g('inMcast')),
      outMcast: bigStr(g('hcOutMcast'), g('outMcast')),
      inBcast: bigStr(g('hcInBcast'), g('inBcast')),
      outBcast: bigStr(g('hcOutBcast'), g('outBcast')),
      inErrors: num('inErrors'),
      outErrors: num('outErrors'),
      inDiscards: num('inDiscards'),
      outDiscards: num('outDiscards'),
      inUnknown: num('inUnknown'),
      fcsErrors: num('fcs'),
    },
    inBps,
    outBps,
    optical,
    extra,
    readAt: new Date(at).toISOString(),
    warnings,
  };
}

export type PortAction = 'enable' | 'disable';

/** Cara SET admin port PON, berurutan: cara khusus vendor dulu, lalu IF-MIB. */
export function buildPortAdminPlans(
  vendor: OltVendor,
  port: Pick<PortRow, 'ifIndex' | 'name' | 'kind'>,
  action: PortAction
): Array<{ label: string; varbinds: SnmpSetVarbind[] }> {
  if (port.kind !== 'pon') throw badRequest('Hanya port PON yang bisa diaktifkan/nonaktifkan dari sini.');
  const on = action === 'enable';
  const plans: Array<{ label: string; varbinds: SnmpSetVarbind[] }> = [];
  const vsolNo = vendor === 'vsol' ? vsolPonNo(port.name) : null;
  if (vsolNo) {
    plans.push({
      label: 'VSOL ponPortAdminStatus',
      varbinds: [{ oid: `${VSOL_PON}.1.1.3.${vsolNo}`, type: 'int', value: on ? 1 : 0 }],
    });
  }
  if (port.ifIndex > 0) {
    plans.push({
      label: 'IF-MIB ifAdminStatus',
      varbinds: [{ oid: `${IFT}.7.${port.ifIndex}`, type: 'int', value: on ? 1 : 2 }],
    });
  }
  if (!plans.length) throw badRequest('Port PON ini tidak punya index SNMP yang bisa diubah (tidak ada di IF-MIB).');
  return plans;
}

export async function setPortAdmin(
  c: SnmpClient,
  vendor: OltVendor,
  port: Pick<PortRow, 'ifIndex' | 'name' | 'kind'>,
  action: PortAction
): Promise<string> {
  const plans = buildPortAdminPlans(vendor, port, action);
  let lastErr: unknown = null;
  for (const p of plans) {
    try {
      await c.set(p.varbinds);
      return p.label;
    } catch (err: any) {
      lastErr = err;
      if (/timeout/i.test(err?.message || '')) break;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(String(lastErr));
}
