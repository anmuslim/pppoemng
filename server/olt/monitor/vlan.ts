import { SnmpClient, SnmpValue, asInt, asString } from './snmp.js';
import { walkCols } from './vendors.js';
import type { OltVendor } from './vendors.js';
import { ifNamesFor } from './ports.js';

/* ------------------------------------------------------------------ *
 *  Database VLAN OLT: daftar VLAN + port mana saja yang membawanya (tagged / untagged).
 *  Sumber per vendor (dari MIB di folder MIB/), dicoba berurutan sampai ada yang menjawab:
 *   - ZTE C6xx / C3xx (firmware baru): ZTE-AN-VLAN-MIB 1.3.6.1.4.1.3902.1082.40.50
 *       zxAnVlanTable (.2.1.2) nama/deskripsi, zxAnVlanIfConfTable (.2.1.4) per ifIndex: mode, PVID,
 *       daftar VLAN untagged/tagged (teks, mis. "100,200-210").
 *   - ZTE C3xx (firmware lama): ZTE-AN-VLAN-MIB 1.3.6.1.4.1.3902.1015.20 (zxAnVlanTable .2, zxAnVlanPortTable .3).
 *   - VSOL V1600D: vlanTable 37950.1.1.5.10.2.6 + vlanPortModeTable 37950.1.1.5.10.2.13.2 (teks per port).
 *   - C-Data EPON (NSCRTV): oltVlanConfigTable 17409.2.3.7.2.1 (anggota 4 byte: device, slot, port, 0)
 *       + oltPortVlanTable 17409.2.3.7.3.5 (PVID & mode).
 *   - C-Data FD (34592): qVlanTable 34592.1.3.2.4.3 (PortList bitmap).
 *   - Semua vendor (cadangan): Q-BRIDGE-MIB dot1qVlanStaticTable / dot1qVlanCurrentTable.
 * ------------------------------------------------------------------ */

export interface VlanEntry {
  vid: number;
  name: string;
  desc: string;
  tagged: string[];
  untagged: string[];
}

export interface VlanPortEntry {
  port: string;
  ifIndex: number | null;
  mode: string;
  pvid: number | null;
  /** Daftar VLAN apa adanya dari OLT (mis. "100,200-300"). */
  tagged: string;
  untagged: string;
}

export interface VlanResult {
  supported: boolean;
  source: string;
  vlans: VlanEntry[];
  ports: VlanPortEntry[];
  warnings: string[];
  readAt: string;
}

/** Rentang yang lebih lebar dari ini hanya dipetakan ke VLAN yang memang ada di database VLAN. */
const WIDE_RANGE = 256;

/** "1,3,5-10" / "1 3 5-10" -> daftar rentang [awal, akhir]. Token tidak valid diabaikan. */
export function parseVlanRanges(s: string): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const tok of s.split(/[,;\s]+/)) {
    const m = /^(\d{1,4})(?:\s*[-~]\s*(\d{1,4}))?$/.exec(tok.trim());
    if (!m) continue;
    let a = Number(m[1]);
    let b = m[2] ? Number(m[2]) : a;
    if (a > b) [a, b] = [b, a];
    a = Math.max(1, a);
    b = Math.min(4094, b);
    if (a <= b) out.push([a, b]);
  }
  return out;
}

/** Bit PortList (bit paling kiri byte pertama = port 1) -> nomor port 1-based. */
export function portListBits(v: SnmpValue | undefined): number[] {
  if (!Buffer.isBuffer(v)) return [];
  const out: number[] = [];
  for (let i = 0; i < v.length; i++) {
    for (let b = 0; b < 8; b++) if (v[i] & (0x80 >> b)) out.push(i * 8 + b + 1);
  }
  return out;
}

const isText = (v: SnmpValue | undefined) =>
  typeof v === 'string' ||
  (Buffer.isBuffer(v) && v.length > 0 && [...v].every((b) => b === 0 || (b >= 0x20 && b < 0x7f)));

const MODE: Record<string, Record<number, string>> = {
  zte6: { 1: 'access', 2: 'trunk', 3: 'hybrid' },
  zte3: { 1: 'access', 2: 'trunk', 3: 'hybrid', 4: 'transparent' },
  nscrtv: { 1: 'trunk', 2: 'access', 3: 'hybrid' },
};

const sortKey = (s: string) => s.replace(/\d+/g, (d) => d.padStart(5, '0'));

/** Kumpulkan VLAN DB + daftar per port menjadi hasil akhir (VLAN -> port tagged/untagged). */
class Builder {
  vlans = new Map<number, VlanEntry>();
  ports: VlanPortEntry[] = [];

  vlan(vid: number): VlanEntry | null {
    if (!Number.isInteger(vid) || vid < 1 || vid > 4094) return null;
    let v = this.vlans.get(vid);
    if (!v) this.vlans.set(vid, (v = { vid, name: '', desc: '', tagged: [], untagged: [] }));
    return v;
  }

  member(vid: number, port: string, kind: 'tagged' | 'untagged') {
    const v = this.vlan(vid);
    if (v && !v[kind].includes(port)) v[kind].push(port);
  }

  /** Tambahkan daftar VLAN berbentuk teks milik satu port. */
  portLists(port: string, tagged: string, untagged: string, known: Set<number>) {
    for (const [kind, text] of [
      ['tagged', tagged],
      ['untagged', untagged],
    ] as const) {
      for (const [a, b] of parseVlanRanges(text)) {
        if (b - a + 1 > WIDE_RANGE) {
          for (const vid of known) if (vid >= a && vid <= b) this.member(vid, port, kind);
        } else for (let vid = a; vid <= b; vid++) this.member(vid, port, kind);
      }
    }
  }

  result(source: string, warnings: string[]): VlanResult {
    const vlans = [...this.vlans.values()].sort((a, b) => a.vid - b.vid);
    for (const v of vlans) {
      v.tagged.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
      v.untagged.sort((a, b) => sortKey(a).localeCompare(sortKey(b)));
    }
    const ports = this.ports.sort((a, b) => sortKey(a.port).localeCompare(sortKey(b.port)));
    return { supported: true, source, vlans, ports, warnings, readAt: new Date().toISOString() };
  }
}

type Reader = (c: SnmpClient, deviceId: string, warnings: string[]) => Promise<VlanResult | null>;

/** ZTE: VLAN DB (nama) + tabel konfigurasi VLAN per interface. */
function zteReader(layout: 'c6' | 'c3'): Reader {
  const base = layout === 'c6' ? '1.3.6.1.4.1.3902.1082.40.50.2.1' : '1.3.6.1.4.1.3902.1015.20';
  const cols =
    layout === 'c6'
      ? {
          name: `${base}.2.1.2`,
          desc: `${base}.2.1.3`,
          mode: `${base}.4.1.1`,
          pvid: `${base}.4.1.4`,
          untag: `${base}.4.1.6`,
          tag: `${base}.4.1.7`,
        }
      : {
          name: `${base}.2.1.2`,
          desc: `${base}.2.1.6`,
          mode: `${base}.3.1.2`,
          pvid: `${base}.3.1.5`,
          untag: `${base}.3.1.7`,
          tag: `${base}.3.1.8`,
        };
  const label = layout === 'c6' ? 'ZTE-AN-VLAN-MIB (3902.1082)' : 'ZTE-AN-VLAN-MIB (3902.1015)';
  return async (c, deviceId, warnings) => {
    const w: string[] = [];
    const m = await walkCols(
      c,
      {
        name: { oid: cols.name, label: 'nama VLAN' },
        desc: { oid: cols.desc, label: 'deskripsi VLAN' },
        tag: { oid: cols.tag, label: 'VLAN tagged per port' },
        untag: { oid: cols.untag, label: 'VLAN untagged per port' },
        mode: { oid: cols.mode, label: 'mode VLAN port' },
        pvid: { oid: cols.pvid, label: 'PVID' },
      },
      w,
      4
    );
    if (!m.name.size && !m.tag.size && !m.untag.size) return null;
    warnings.push(...w);
    const b = new Builder();
    for (const [k, v] of m.name) {
      const e = b.vlan(Number(k));
      if (e) e.name = asString(v);
    }
    for (const [k, v] of m.desc) {
      const e = b.vlan(Number(k));
      if (e) e.desc = asString(v);
    }
    const known = new Set(b.vlans.keys());
    const names = await ifNamesFor(deviceId, c);
    const keys = new Set([...m.tag.keys(), ...m.untag.keys(), ...m.pvid.keys()]);
    for (const k of keys) {
      const ifIndex = Number(k.split('.')[0]);
      const sub = k.split('.')[1];
      const tagged = asString(m.tag.get(k));
      const untagged = asString(m.untag.get(k));
      if (!tagged && !untagged) continue;
      let port = names.get(ifIndex) || `ifIndex ${ifIndex}`;
      if (sub && sub !== '0') port += `.${sub}`;
      b.portLists(port, tagged, untagged, known);
      const pvid = asInt(m.pvid.get(k));
      b.ports.push({
        port,
        ifIndex,
        mode: MODE[layout === 'c6' ? 'zte6' : 'zte3'][asInt(m.mode.get(k)) ?? -1] || '',
        pvid: pvid || null,
        tagged,
        untagged,
      });
    }
    return b.result(label, warnings);
  };
}

/** VSOL V1600D: nama VLAN + daftar VLAN per port (teks). */
const vsolReader: Reader = async (c, _deviceId, warnings) => {
  const base = '1.3.6.1.4.1.37950.1.1.5.10.2';
  const w: string[] = [];
  const m = await walkCols(
    c,
    {
      name: { oid: `${base}.6.1.2`, label: 'nama VLAN' },
      vtag: { oid: `${base}.6.1.3`, label: 'port tagged per VLAN' },
      vuntag: { oid: `${base}.6.1.4`, label: 'port untagged per VLAN' },
      desc: { oid: `${base}.6.1.6`, label: 'deskripsi VLAN' },
      pname: { oid: `${base}.13.2.1.2`, label: 'nama port' },
      mode: { oid: `${base}.13.2.1.3`, label: 'mode VLAN port' },
      pvid: { oid: `${base}.13.2.1.4`, label: 'PVID' },
      tag: { oid: `${base}.13.2.1.5`, label: 'VLAN tagged per port' },
      untag: { oid: `${base}.13.2.1.6`, label: 'VLAN untagged per port' },
    },
    w,
    1
  );
  if (!m.name.size && !m.pname.size && !m.vtag.size) return null;
  warnings.push(...w);
  const b = new Builder();
  for (const [k, v] of m.name) {
    const e = b.vlan(Number(k));
    if (e) e.name = asString(v);
  }
  for (const [k, v] of m.desc) {
    const e = b.vlan(Number(k));
    if (e) e.desc = asString(v);
  }
  const known = new Set(b.vlans.keys());
  const portName = (k: string) => asString(m.pname.get(k)) || `port ${k}`;
  for (const k of m.pname.keys()) {
    const tagged = asString(m.tag.get(k));
    const untagged = asString(m.untag.get(k));
    b.portLists(portName(k), tagged, untagged, known);
    b.ports.push({
      port: portName(k),
      ifIndex: null,
      mode: asString(m.mode.get(k)),
      pvid: asInt(m.pvid.get(k)) || null,
      tagged,
      untagged,
    });
  }
  // Tabel per port tidak dijawab: pakai kolom anggota di vlanTable (teks nama port atau bitmap).
  if (!m.pname.size) {
    for (const [kind, col] of [
      ['tagged', m.vtag],
      ['untagged', m.vuntag],
    ] as const) {
      for (const [k, v] of col) {
        const vid = Number(k);
        if (isText(v))
          for (const p of asString(v)
            .split(/[,;\s]+/)
            .filter(Boolean))
            b.member(vid, p, kind);
        else for (const n of portListBits(v)) b.member(vid, `port ${n}`, kind);
      }
    }
  }
  return b.result('VSOL V1600D vlanTable / vlanPortModeTable', warnings);
};

/** C-Data EPON (NSCRTV): anggota VLAN berbentuk deret 4 byte {device, slot, port, 0}. */
const nscrtvReader: Reader = async (c, deviceId, warnings) => {
  const base = '1.3.6.1.4.1.17409.2.3.7';
  const w: string[] = [];
  const m = await walkCols(
    c,
    {
      name: { oid: `${base}.2.1.1.3`, label: 'nama VLAN' },
      tag: { oid: `${base}.2.1.1.4`, label: 'port tagged' },
      untag: { oid: `${base}.2.1.1.5`, label: 'port untagged' },
      pvid: { oid: `${base}.3.5.1.3`, label: 'PVID port' },
      mode: { oid: `${base}.3.5.1.4`, label: 'mode VLAN port' },
    },
    w,
    4
  );
  if (!m.name.size && !m.tag.size && !m.untag.size) return null;
  warnings.push(...w);
  const names = [...(await ifNamesFor(deviceId, c)).values()];
  // "slot/port" -> nama interface bila tepat satu ifName berakhiran sama.
  const resolve = (slot: number, port: number) => {
    const suffix = `${slot}/${port}`;
    const hits = names.filter((n) => new RegExp(`(^|[^0-9])${slot}/${port}$`).test(n.trim()));
    return hits.length === 1 ? hits[0] : suffix;
  };
  const b = new Builder();
  const members = (v: SnmpValue | undefined) => {
    if (!Buffer.isBuffer(v)) return [];
    const out: string[] = [];
    for (let i = 0; i + 3 < v.length; i += 4) if (v[i] || v[i + 1] || v[i + 2]) out.push(resolve(v[i + 1], v[i + 2]));
    return out;
  };
  for (const [k, v] of m.name) {
    const e = b.vlan(Number(k.split('.')[0]));
    if (e) e.name = asString(v);
  }
  const perPort = new Map<string, { tagged: number[]; untagged: number[] }>();
  for (const [kind, col] of [
    ['tagged', m.tag],
    ['untagged', m.untag],
  ] as const) {
    for (const [k, v] of col) {
      const vid = Number(k.split('.')[0]);
      for (const p of members(v)) {
        b.member(vid, p, kind);
        const e = perPort.get(p) || { tagged: [], untagged: [] };
        e[kind].push(vid);
        perPort.set(p, e);
      }
    }
  }
  const portInfo = new Map<string, { pvid: number | null; mode: string }>();
  for (const [k, v] of m.pvid) {
    const n = Number(k);
    const p = resolve((n >>> 16) & 0xff, (n >>> 8) & 0xff);
    portInfo.set(p, { pvid: asInt(v) || null, mode: MODE.nscrtv[asInt(m.mode.get(k)) ?? -1] || '' });
  }
  for (const p of new Set([...perPort.keys(), ...portInfo.keys()])) {
    const e = perPort.get(p);
    b.ports.push({
      port: p,
      ifIndex: null,
      mode: portInfo.get(p)?.mode || '',
      pvid: portInfo.get(p)?.pvid ?? null,
      tagged: compactVids(e?.tagged || []),
      untagged: compactVids(e?.untagged || []),
    });
  }
  return b.result('NSCRTV-FTTX-EPON-MIB oltVlanConfigTable', warnings);
};

/** Tabel VLAN ber-bitmap PortList (Q-BRIDGE-MIB & C-Data 34592). */
function bitmapReader(opts: {
  label: string;
  name?: string;
  egress: string;
  untag: string;
  /** Index baris -> VLAN ID (dot1qVlanCurrentTable ber-index timeMark.vid). */
  vidOf?: (k: string) => number;
  portMap?: boolean;
}): Reader {
  return async (c, deviceId, warnings) => {
    const w: string[] = [];
    const m = await walkCols(
      c,
      {
        egress: { oid: opts.egress, label: 'port anggota VLAN' },
        untag: { oid: opts.untag, label: 'port untagged VLAN' },
        name: { oid: opts.name || '', label: 'nama VLAN' },
        base: { oid: opts.portMap ? '1.3.6.1.2.1.17.1.4.1.2' : '', label: 'dot1dBasePortIfIndex' },
        pvid: { oid: opts.portMap ? '1.3.6.1.2.1.17.7.1.4.5.1.1' : '', label: 'dot1qPvid' },
      },
      w,
      4
    );
    if (!m.egress.size && !m.name.size) return null;
    warnings.push(...w);
    const names = opts.portMap ? await ifNamesFor(deviceId, c) : new Map<number, string>();
    const portName = (n: number) => {
      const ifIndex = asInt(m.base.get(String(n))) ?? (opts.portMap ? n : null);
      return { name: (ifIndex !== null && names.get(ifIndex)) || `port ${n}`, ifIndex };
    };
    const vidOf = opts.vidOf || ((k: string) => Number(k));
    const b = new Builder();
    for (const [k, v] of m.name) {
      const e = b.vlan(vidOf(k));
      if (e) e.name = asString(v);
    }
    const perPort = new Map<string, { ifIndex: number | null; tagged: number[]; untagged: number[] }>();
    for (const [k, v] of m.egress) {
      const vid = vidOf(k);
      b.vlan(vid);
      const untagged = new Set(portListBits(m.untag.get(k)));
      for (const n of portListBits(v)) {
        const { name, ifIndex } = portName(n);
        const kind = untagged.has(n) ? 'untagged' : 'tagged';
        b.member(vid, name, kind);
        const e = perPort.get(name) || { ifIndex, tagged: [], untagged: [] };
        e[kind].push(vid);
        perPort.set(name, e);
      }
    }
    for (const [port, e] of perPort) {
      const basePort = [...m.base.entries()].find(([, v]) => asInt(v) === e.ifIndex)?.[0];
      b.ports.push({
        port,
        ifIndex: e.ifIndex,
        mode: '',
        pvid: basePort ? asInt(m.pvid.get(basePort)) || null : null,
        tagged: compactVids(e.tagged),
        untagged: compactVids(e.untagged),
      });
    }
    return b.result(opts.label, warnings);
  };
}

/** [100,101,102,200] -> "100-102,200". */
export function compactVids(vids: number[]): string {
  const s = [...new Set(vids)].sort((a, b) => a - b);
  const out: string[] = [];
  for (let i = 0; i < s.length; i++) {
    let j = i;
    while (j + 1 < s.length && s[j + 1] === s[j] + 1) j++;
    out.push(j > i ? `${s[i]}-${s[j]}` : String(s[i]));
    i = j;
  }
  return out.join(',');
}

const qStatic = bitmapReader({
  label: 'Q-BRIDGE-MIB dot1qVlanStaticTable',
  name: '1.3.6.1.2.1.17.7.1.4.3.1.1',
  egress: '1.3.6.1.2.1.17.7.1.4.3.1.2',
  untag: '1.3.6.1.2.1.17.7.1.4.3.1.4',
  portMap: true,
});
const qCurrent = bitmapReader({
  label: 'Q-BRIDGE-MIB dot1qVlanCurrentTable',
  egress: '1.3.6.1.2.1.17.7.1.4.2.1.4',
  untag: '1.3.6.1.2.1.17.7.1.4.2.1.5',
  vidOf: (k) => Number(k.split('.')[1]),
  portMap: true,
});
const cdataFd = bitmapReader({
  label: 'FD-SWITCH-MIB qVlanTable (C-Data)',
  egress: '1.3.6.1.4.1.34592.1.3.2.4.3.1.2',
  untag: '1.3.6.1.4.1.34592.1.3.2.4.3.1.3',
});

const READERS: Record<OltVendor, Reader[]> = {
  zte: [zteReader('c6'), zteReader('c3'), qStatic, qCurrent],
  zte6: [zteReader('c6'), zteReader('c3'), qStatic, qCurrent],
  vsol: [vsolReader, qStatic, qCurrent],
  cdata: [nscrtvReader, cdataFd, qStatic, qCurrent],
};

export async function readVlans(c: SnmpClient, deviceId: string, vendor: OltVendor): Promise<VlanResult> {
  const warnings: string[] = [];
  const errors: string[] = [];
  for (const reader of READERS[vendor] || [qStatic]) {
    try {
      const r = await reader(c, deviceId, warnings);
      if (r && (r.vlans.length || r.ports.length)) return r;
    } catch (err: any) {
      errors.push(err?.message || String(err));
      // Timeout total: OLT tidak menjawab sama sekali, tidak perlu mencoba sumber lain.
      if (/timeout/i.test(err?.message || '')) break;
    }
  }
  return {
    supported: false,
    source: '',
    vlans: [],
    ports: [],
    warnings: [
      'OLT tidak menjawab tabel VLAN yang dikenal (MIB vendor maupun Q-BRIDGE-MIB). Firmware mungkin tidak membuka VLAN lewat SNMP.',
      ...errors.slice(0, 2),
    ],
    readAt: new Date().toISOString(),
  };
}
