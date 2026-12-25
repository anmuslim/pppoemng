/**
 * Registrasi & konfigurasi ONU ZTE C3xx (C300/C320) lewat SNMP: identitas (SN, tipe, nama, deskripsi),
 * T-CONT, GEM port, service-port, service ONU (pon-onu-mng), dan WAN (PPPoE/DHCP/static) via OMCI.
 *
 * Padanan CLI:
 *   interface gpon-olt_1/S/P           onu N type T sn SN                  -> zxGponOntDevMgmtTable
 *   interface gpon-onu_1/S/P:N         name / description                  -> zxGponOntDevMgmtTable
 *                                      tcont T name X profile BW           -> zxOnuTrafficMgmtUnitTable
 *                                      gemport G name X tcont T            -> zxGponGemPortTable
 *                                        (traffic-limit upstream/downstream)
 *                                      service-port I vport V user-vlan U vlan C [svlan S]
 *                                                                          -> zxAnServicePortConfTable
 *   pon-onu-mng gpon-onu_1/S/P:N       service X gemport G vlan V          -> zxGponServiceTable
 *                                      wan-ip W mode pppoe|dhcp|static ... -> zxAnGponRmWanIpConfTable (pohon C6xx)
 *                                                                             cadangan: zxGponRmWanIpConfTable (C3xx)
 *   write                                                                  -> zxAnSysConfigSavingAction
 *
 * Indeks ONU = `ifIndex.onuId` (ifIndex PON 0x10SSPP00), sama dengan tabel monitoring.
 *
 * Teruji di C320 V2.1.0 (10.123.123.155), ONU uji F609:
 *  - Buat & hapus (RowStatus createAndGo/destroy) diterima untuk semua tabel di atas, termasuk item ke-2.
 *  - Bisa diubah langsung pada baris aktif: nama & profil T-CONT, profil trafik GEM, deskripsi service-port,
 *    username/password WAN. Ditolak (CommitFailed) → harus hapus + buat ulang: VLAN service-port, semua
 *    kolom service ONU.
 *  - Membuat baris WAN di tabel C3xx selalu CommitFailed; tabel C6xx 1082.500.20.2.17.2 (indeks
 *    0x1101SSPP.onu.wan) diterima dan PPPoE langsung terhubung.
 *  - WAN static ditolak CommitFailed bila IP tidak satu subnet dengan gateway ip-profile (dugaan; IP uji
 *    192.0.2.10 vs gateway 10.103.14.1). Contoh static yang berjalan di C300: IP satu subnet dengan gateway.
 *  - `wan 1 service internet host 1` (zxGponRmWanConfTable) tidak diperlukan agar PPPoE terhubung.
 *  - Jangan memakai PPPoE "classic" (zxGponPPPoEConfigDataTable) atau `onu-vlan iphost`: keduanya
 *    menghalangi wan-ip (CLI: "Operation is forbidden, other releated configuration exists").
 *  - Indeks service-port {bridgePort, servicePortId}: bridgePort = 0xA0000000 | kartu<<20 | (port-1)<<16 |
 *    (onu-1)<<8 | (vport-1). Di 3.176 baris data OLT, vport selalu sama dengan ID service-port.
 */
import type { SnmpClient, SnmpSetVarbind, SnmpValue } from './snmp.js';
import { asInt, asString } from './snmp.js';

const ZTE3 = '1.3.6.1.4.1.3902.1012.3';
const ZXAN = '1.3.6.1.4.1.3902.1015';
const ZXAN6 = '1.3.6.1.4.1.3902.1082.500';

export const ZTE_REG_OID = {
  dev: `${ZTE3}.28.1.1`, // zxGponOntDevMgmtEntry {pon, onu}
  tcont: `${ZTE3}.30.1.1`, // zxOnuTrafficMgmtUnitEntry {pon, onu, tcont}
  gem: `${ZTE3}.30.2.1`, // zxGponGemPortEntry {pon, onu, gem}
  service: `${ZTE3}.50.21.1.1`, // zxGponServiceEntry {pon, onu, idx}
  wanIp: `${ZTE3}.50.16.4.1`, // zxGponRmWanIpConfEntry {pon, onu, wan} (C3xx; create ditolak di V2.1)
  wanIp6: `${ZXAN6}.20.2.17.2.1`, // zxAnGponRmWanIpConfEntry {ifIndex6, onu, wan}
  servicePort: `${ZXAN}.8.1.1.1`, // zxAnServicePortConfEntry {bridgePort, spId}
  bwProfile: `${ZTE3}.26.1.1`, // zxGponBandwidthProfileEntry {idx}
  trafficProfile: `${ZTE3}.26.2.1`, // zxGponTrafficProfileEntry {idx}
  vlanProfile: `${ZTE3}.50.20.15.1`, // zxGponVoipVlanProfileEntry {nama} (wan vlan-profile)
  ipProfile: `${ZTE3}.50.20.14.1`, // zxGponVoipIpProfileEntry {nama} (wan ip-profile)
  onuType6: `${ZXAN6}.1.2.2.2.1`, // zxAnPonOnuTypeEntry {nama}
  unCfg: `${ZTE3}.13.3.1`, // zxGponUnCfgSnOntInfoTable {pon, idx}
  saveAction: `${ZXAN}.1.1.4.1.0`, // zxAnSysConfigSavingAction saveFlash(1)
  saveStatus: `${ZXAN}.1.1.4.2.0`, // success(1) failed(2) saving(3) noOperation(4)
} as const;

const CREATE_AND_GO = 4;
const DESTROY = 6;
/** Batas ID item per ONU (T-CONT, GEM, service-port, service, WAN). */
export const ZTE_MAX_ITEM_ID = 8;

/* ------------------------------ model ------------------------------ */

export interface ZteProfile {
  index: number;
  name: string;
}
export interface ZteVlanProfile {
  name: string;
  vlan: number;
}
export interface ZteIpProfile {
  name: string;
  gateway: string;
}

export interface ZteTcont {
  id: number;
  name: string;
  /** Indeks profil bandwidth (zxGponBandwidthProfile). */
  profile: number;
}
export interface ZteGem {
  id: number;
  name: string;
  tcont: number;
  /** Indeks profil trafik (zxGponTrafficProfile); null = bawaan OLT (default). */
  up: number | null;
  down: number | null;
}
export interface ZteServicePort {
  id: number;
  vport: number;
  description: string;
  userVlan: number;
  cvlan: number;
  /** S-VID (QinQ); null = tidak dipakai. */
  svlan: number | null;
}
export interface ZteOnuService {
  id: number;
  name: string;
  gem: number;
  vlan: number;
}
export type ZteWanMode = 'pppoe' | 'dhcp' | 'static';
export interface ZteWan {
  id: number;
  mode: ZteWanMode;
  vlanProfile: string;
  host: number;
  pppoeUser?: string;
  /** Hanya dikirim dari klien; tidak pernah dibaca/dikirim balik dari OLT. */
  pppoePass?: string;
  ipProfile?: string;
  ip?: string;
  prefix?: number;
}
/** WAN hasil baca dari OLT: tanpa password, plus status terkini. */
export interface ZteWanRead extends ZteWan {
  table: 'c6' | 'c3';
  hasPassword: boolean;
  currentIp: string;
  currentGateway: string;
  hostName: string;
  mac: string;
}
export interface ZteOnuIdentity {
  type: string;
  name: string;
  description: string;
  sn: string;
}
export interface ZteOnuConfig {
  identity: ZteOnuIdentity;
  tconts: ZteTcont[];
  gems: ZteGem[];
  servicePorts: ZteServicePort[];
  services: ZteOnuService[];
  wans: ZteWanRead[];
}

export interface ZteRegisterOptions {
  pon: string;
  ifIndex: number;
  /** ONU ID yang belum dipakai di PON ini (1..128). */
  freeIds: number[];
  bwProfiles: ZteProfile[];
  trafficProfiles: ZteProfile[];
  vlanProfiles: ZteVlanProfile[];
  ipProfiles: ZteIpProfile[];
  /** Profil tipe ONU GPON di OLT (onu-type), ALL dulu; cadangan: tipe yang sudah dipakai. */
  onuTypes: string[];
  /** Nilai field kartu di indeks bridge service-port untuk slot PON ini; null = tidak terdeteksi. */
  bridgeCard: number | null;
}

export interface ZteRegisterInput {
  ifIndex: number;
  onuId: number;
  sn: string;
  type: string;
  /** Nama lengkap yang dikirim ke OLT (mis. ODP_NAMA). */
  name: string;
  description?: string;
  tconts: ZteTcont[];
  gems: ZteGem[];
  servicePorts: ZteServicePort[];
  services: ZteOnuService[];
  wans: ZteWan[];
  /** Kartu di indeks bridge service-port (dari opsi). */
  bridgeCard: number;
}

export type ZteItemKind = 'tcont' | 'gem' | 'servicePort' | 'service' | 'wan';
export const ZTE_KIND_LABEL: Record<ZteItemKind | 'onu' | 'identity', string> = {
  onu: 'ONU',
  identity: 'Identitas',
  tcont: 'T-CONT',
  gem: 'GEM port',
  servicePort: 'Service-port',
  service: 'Service ONU',
  wan: 'WAN',
};

export interface ZteRegisterStep {
  id: string;
  kind: ZteItemKind | 'onu' | 'identity';
  label: string;
  /** Alternatif berurutan: alternatif berikutnya dicoba hanya bila OLT menolak (error-status) yang sebelumnya. */
  attempts: SnmpSetVarbind[][];
}

/* ------------------------------ indeks & kodek ------------------------------ */

const NAME_RE = /^[A-Za-z0-9_.\-:/@#]+$/;
const VISIBLE_RE = /^[\x21-\x7e]+$/;

/** ifIndex PON ZTE C3xx (0x10SSPP00) -> slot/port. */
export function zteIfIndexToPos(ifIndex: number): { slot: number; port: number } | null {
  if (ifIndex >>> 24 !== 0x10 || (ifIndex & 0xff) !== 0) return null;
  return { slot: (ifIndex >>> 16) & 0xff, port: (ifIndex >>> 8) & 0xff };
}

export function zteSlotPortToIfIndex(slot: number, port: number): number {
  return (0x10000000 | (slot << 16) | (port << 8)) >>> 0;
}

/** ifIndex PON gaya C6xx (0x1101SSPP) untuk tabel pohon 1082.500 yang juga dijawab firmware C3xx baru. */
export function zteIfIndex6(ifIndex: number): number {
  const p = zteIfIndexToPos(ifIndex);
  if (!p) throw new Error('PON tidak valid.');
  return (0x11010000 | (p.slot << 8) | p.port) >>> 0;
}

/** Indeks bridge port service-port: 0xA0000000 | kartu<<20 | (port-1)<<16 | (onu-1)<<8 | (vport-1). */
export function zteBridgeIndex(card: number, port: number, onu: number, vport = 1): number {
  return (
    (0xa0000000 | ((card & 0xf) << 20) | (((port - 1) & 0xf) << 16) | (((onu - 1) & 0xff) << 8) | ((vport - 1) & 0xff)) >>>
    0
  );
}

/** SN GPON teks (ZTEGC8A2BC99 atau hex 16 digit) -> 8 byte. */
export function zteSnBytes(sn: string): Buffer {
  const s = sn.trim();
  if (/^[A-Za-z0-9]{4}[0-9A-Fa-f]{8}$/.test(s))
    return Buffer.concat([Buffer.from(s.slice(0, 4), 'latin1'), Buffer.from(s.slice(4), 'hex')]);
  if (/^[0-9A-Fa-f]{16}$/.test(s)) return Buffer.from(s, 'hex');
  throw new Error(`SN tidak valid: ${sn} (contoh: ZTEGC8A2BC99)`);
}

function snText(v: SnmpValue | undefined): string {
  if (Buffer.isBuffer(v) && v.length === 8) return v.subarray(0, 4).toString('latin1') + v.subarray(4).toString('hex').toUpperCase();
  return asString(v);
}

/** VLAN di zxGponServiceMapVlan: daftar VLAN 2 byte big-endian, panjang 24 byte (maks 12). */
export function zteVlanList(vlans: number[]): Buffer {
  const b = Buffer.alloc(24);
  vlans.slice(0, 12).forEach((v, i) => b.writeUInt16BE(v, i * 2));
  return b;
}

function vlanListFrom(v: SnmpValue | undefined): number[] {
  if (!Buffer.isBuffer(v)) return [];
  const out: number[] = [];
  for (let i = 0; i + 1 < v.length; i += 2) {
    const n = v.readUInt16BE(i);
    if (n) out.push(n);
  }
  return out;
}

function ipBytes(ip: string): Buffer {
  const p = ip.trim().split('.').map(Number);
  if (p.length !== 4 || p.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) throw new Error(`IP tidak valid: ${ip}`);
  return Buffer.from(p);
}

function ipText(v: SnmpValue | undefined): string {
  if (Buffer.isBuffer(v) && v.length === 4) return [...v].join('.');
  if (typeof v === 'string' && /^\d+\.\d+\.\d+\.\d+$/.test(v)) return v;
  return '';
}

export function isValidIp(ip: string): boolean {
  try {
    ipBytes(ip);
    return true;
  } catch {
    return false;
  }
}

/** true bila ip dan gateway satu subnet /prefix. */
export function sameSubnet(ip: string, gateway: string, prefix: number): boolean {
  if (!isValidIp(ip) || !isValidIp(gateway) || prefix < 0 || prefix > 32) return false;
  const n = (s: string) => ipBytes(s).readUInt32BE(0);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  return ((n(ip) & mask) >>> 0) === ((n(gateway) & mask) >>> 0);
}

/* ------------------------------ validasi ------------------------------ */

const idOk = (n: number) => Number.isInteger(n) && n >= 1 && n <= ZTE_MAX_ITEM_ID;
const vlanOk = (n: number) => Number.isInteger(n) && n >= 1 && n <= 4094;

function dupIds(list: { id: number }[], label: string, e: string[]) {
  const seen = new Set<number>();
  for (const x of list) {
    if (!idOk(x.id)) e.push(`${label}: ID harus 1–${ZTE_MAX_ITEM_ID}.`);
    else if (seen.has(x.id)) e.push(`${label}: ID ${x.id} dipakai dua kali.`);
    seen.add(x.id);
  }
}

export function validateTcont(t: ZteTcont): string[] {
  const e: string[] = [];
  if (!t.name || t.name.length > 32 || !NAME_RE.test(t.name)) e.push(`T-CONT ${t.id}: nama wajib, tanpa spasi.`);
  if (!Number.isInteger(t.profile) || t.profile <= 0) e.push(`T-CONT ${t.id}: profil bandwidth wajib dipilih.`);
  return e;
}

export function validateGem(g: ZteGem): string[] {
  const e: string[] = [];
  if (!g.name || g.name.length > 32 || !NAME_RE.test(g.name)) e.push(`GEM ${g.id}: nama wajib, tanpa spasi.`);
  if (!idOk(g.tcont)) e.push(`GEM ${g.id}: T-CONT wajib dipilih.`);
  return e;
}

export function validateServicePort(s: ZteServicePort): string[] {
  const e: string[] = [];
  if (!idOk(s.vport)) e.push(`Service-port ${s.id}: vport (GEM) wajib dipilih.`);
  if (!vlanOk(s.userVlan)) e.push(`Service-port ${s.id}: User VLAN harus 1–4094.`);
  if (!vlanOk(s.cvlan)) e.push(`Service-port ${s.id}: C-VLAN harus 1–4094.`);
  if (s.svlan !== null && !vlanOk(s.svlan)) e.push(`Service-port ${s.id}: S-VID harus 1–4094 atau kosong.`);
  if (s.description && (s.description.length > 32 || !VISIBLE_RE.test(s.description)))
    e.push(`Service-port ${s.id}: deskripsi maks 32 karakter, tanpa spasi.`);
  return e;
}

export function validateService(s: ZteOnuService): string[] {
  const e: string[] = [];
  if (!s.name || s.name.length > 32 || !NAME_RE.test(s.name)) e.push(`Service ${s.id}: nama wajib, tanpa spasi.`);
  if (!idOk(s.gem)) e.push(`Service ${s.id}: GEM port wajib dipilih.`);
  if (!vlanOk(s.vlan)) e.push(`Service ${s.id}: VLAN wajib dipilih.`);
  return e;
}

/** `requirePassword` = false untuk ubah WAN PPPoE yang sudah ada (password kosong = tidak diubah). */
export function validateWan(w: ZteWan, requirePassword = true): string[] {
  const e: string[] = [];
  const L = `WAN ${w.id}`;
  if (!['pppoe', 'dhcp', 'static'].includes(w.mode)) e.push(`${L}: mode tidak valid.`);
  if (!w.vlanProfile || w.vlanProfile.length > 64) e.push(`${L}: VLAN profile wajib dipilih.`);
  if (!Number.isInteger(w.host) || w.host < 1 || w.host > 255) e.push(`${L}: IP host tidak valid.`);
  if (w.mode === 'pppoe') {
    if (!w.pppoeUser || w.pppoeUser.length > 128 || !VISIBLE_RE.test(w.pppoeUser))
      e.push(`${L}: username PPPoE wajib, maks 128 karakter, tanpa spasi.`);
    if ((requirePassword || w.pppoePass) && (!w.pppoePass || w.pppoePass.length > 25 || !VISIBLE_RE.test(w.pppoePass)))
      e.push(`${L}: password PPPoE wajib, maks 25 karakter, tanpa spasi.`);
  }
  if (w.mode === 'static') {
    if (!w.ipProfile) e.push(`${L}: IP profile (gateway/DNS) wajib dipilih.`);
    if (!w.ip || !isValidIp(w.ip)) e.push(`${L}: alamat IP tidak valid.`);
    if (!Number.isInteger(w.prefix) || w.prefix! < 1 || w.prefix! > 32) e.push(`${L}: prefix/mask harus /1–/32.`);
  }
  return e;
}

/** Validasi silang seluruh konfigurasi (registrasi, atau konfigurasi hasil perubahan satu item). */
export function validateZteConfigSet(
  cfg: Pick<ZteRegisterInput, 'tconts' | 'gems' | 'servicePorts' | 'services' | 'wans'>,
  opts: { requirePasswordFor?: (w: ZteWan) => boolean } = {}
): string[] {
  const e: string[] = [];
  dupIds(cfg.tconts, 'T-CONT', e);
  dupIds(cfg.gems, 'GEM', e);
  dupIds(cfg.servicePorts, 'Service-port', e);
  dupIds(cfg.services, 'Service', e);
  dupIds(cfg.wans, 'WAN', e);
  cfg.tconts.forEach((t) => e.push(...validateTcont(t)));
  const tIds = new Set(cfg.tconts.map((t) => t.id));
  const gIds = new Set(cfg.gems.map((g) => g.id));
  for (const g of cfg.gems) {
    e.push(...validateGem(g));
    if (idOk(g.tcont) && !tIds.has(g.tcont)) e.push(`GEM ${g.id}: T-CONT ${g.tcont} tidak ada.`);
  }
  const vports = new Set<number>();
  for (const s of cfg.servicePorts) {
    e.push(...validateServicePort(s));
    if (idOk(s.vport) && !gIds.has(s.vport)) e.push(`Service-port ${s.id}: vport ${s.vport} tidak punya GEM port ${s.vport}.`);
    if (vports.has(s.vport)) e.push(`Service-port ${s.id}: vport ${s.vport} sudah dipakai service-port lain.`);
    vports.add(s.vport);
  }
  const spVlans = new Set(cfg.servicePorts.map((s) => s.userVlan));
  const svcVlans = new Set<number>();
  const svcNames = new Set<string>();
  for (const s of cfg.services) {
    e.push(...validateService(s));
    if (idOk(s.gem) && !gIds.has(s.gem)) e.push(`Service ${s.id}: GEM port ${s.gem} tidak ada.`);
    if (vlanOk(s.vlan) && !spVlans.has(s.vlan)) e.push(`Service ${s.id}: VLAN ${s.vlan} tidak ada di service-port mana pun.`);
    if (svcVlans.has(s.vlan)) e.push(`Service ${s.id}: VLAN ${s.vlan} dipakai service lain.`);
    if (svcNames.has(s.name)) e.push(`Service ${s.id}: nama ${s.name} dipakai service lain.`);
    svcVlans.add(s.vlan);
    svcNames.add(s.name);
  }
  const hosts = new Set<number>();
  for (const w of cfg.wans) {
    e.push(...validateWan(w, opts.requirePasswordFor ? opts.requirePasswordFor(w) : true));
    if (hosts.has(w.host)) e.push(`WAN ${w.id}: IP host ${w.host} dipakai WAN lain.`);
    hosts.add(w.host);
  }
  return e;
}

export function validateZteRegister(i: ZteRegisterInput): string[] {
  const e: string[] = [];
  if (!zteIfIndexToPos(i.ifIndex)) e.push('PON tidak valid.');
  if (!Number.isInteger(i.onuId) || i.onuId < 1 || i.onuId > 128) e.push('ONU ID harus 1–128.');
  try {
    zteSnBytes(i.sn);
  } catch (err) {
    e.push((err as Error).message);
  }
  if (!i.type || i.type.length > 64 || !NAME_RE.test(i.type)) e.push('Tipe ONU tidak valid.');
  if (!i.name || i.name.length > 64 || !NAME_RE.test(i.name)) e.push('Nama ONU wajib, maks 64 karakter, tanpa spasi.');
  if (i.description && (i.description.length > 64 || !VISIBLE_RE.test(i.description)))
    e.push('Deskripsi maks 64 karakter, tanpa spasi.');
  if (!Number.isInteger(i.bridgeCard) || i.bridgeCard < 0 || i.bridgeCard > 15)
    e.push('Indeks kartu service-port tidak terdeteksi.');
  e.push(...validateZteConfigSet(i));
  return e;
}

/* ------------------------------ varbind per item ------------------------------ */

export interface ZteOnuCtx {
  ifIndex: number;
  onuId: number;
  /** Kartu indeks bridge service-port. */
  card: number;
  /** Indeks profil trafik "default" (untuk mengembalikan GEM ke tanpa batas). */
  defaultTraffic?: number | null;
}

const k3 = (x: ZteOnuCtx) => `${x.ifIndex}.${x.onuId}`;
const k6 = (x: ZteOnuCtx) => `${zteIfIndex6(x.ifIndex)}.${x.onuId}`;
const port = (x: ZteOnuCtx) => zteIfIndexToPos(x.ifIndex)!.port;
const spIndex = (x: ZteOnuCtx, s: Pick<ZteServicePort, 'id' | 'vport'>) =>
  `${zteBridgeIndex(x.card, port(x), x.onuId, s.vport)}.${s.id}`;
const wanBase = (x: ZteOnuCtx, table: 'c6' | 'c3', id: number) =>
  table === 'c6' ? { base: ZTE_REG_OID.wanIp6, key: `${k6(x)}.${id}` } : { base: ZTE_REG_OID.wanIp, key: `${k3(x)}.${id}` };

const I = (oid: string, value: number): SnmpSetVarbind => ({ oid, type: 'int', value });
const U = (oid: string, value: number): SnmpSetVarbind => ({ oid, type: 'uint', value });
const S = (oid: string, value: string): SnmpSetVarbind => ({ oid, type: 'str', value });
const B = (oid: string, value: Buffer): SnmpSetVarbind => ({ oid, type: 'bytes', value });

export function tcontCreate(x: ZteOnuCtx, t: ZteTcont): SnmpSetVarbind[] {
  const k = `${k3(x)}.${t.id}`;
  const O = ZTE_REG_OID.tcont;
  return [S(`${O}.2.${k}`, t.name), I(`${O}.3.${k}`, t.profile), I(`${O}.8.${k}`, CREATE_AND_GO)];
}
export function gemCreate(x: ZteOnuCtx, g: ZteGem): SnmpSetVarbind[] {
  const k = `${k3(x)}.${g.id}`;
  const O = ZTE_REG_OID.gem;
  return [
    S(`${O}.2.${k}`, g.name),
    I(`${O}.4.${k}`, g.tcont),
    ...(g.up ? [I(`${O}.6.${k}`, g.up)] : []),
    ...(g.down ? [I(`${O}.7.${k}`, g.down)] : []),
    I(`${O}.10.${k}`, CREATE_AND_GO),
  ];
}
export function servicePortCreate(x: ZteOnuCtx, s: ZteServicePort): SnmpSetVarbind[] {
  const k = spIndex(x, s);
  const O = ZTE_REG_OID.servicePort;
  return [
    ...(s.description ? [S(`${O}.3.${k}`, s.description)] : []),
    I(`${O}.4.${k}`, 4), // tag
    I(`${O}.5.${k}`, s.userVlan),
    I(`${O}.9.${k}`, s.cvlan),
    ...(s.svlan ? [I(`${O}.10.${k}`, s.svlan)] : []),
    I(`${O}.100.${k}`, CREATE_AND_GO),
  ];
}
export function serviceCreate(x: ZteOnuCtx, s: ZteOnuService): SnmpSetVarbind[] {
  const k = `${k3(x)}.${s.id}`;
  const O = ZTE_REG_OID.service;
  return [
    S(`${O}.1.${k}`, s.name),
    I(`${O}.4.${k}`, s.gem),
    I(`${O}.5.${k}`, 2), // map vlan
    B(`${O}.7.${k}`, zteVlanList([s.vlan])),
    I(`${O}.30.${k}`, CREATE_AND_GO),
  ];
}
export function wanCreate(x: ZteOnuCtx, w: ZteWan, table: 'c6' | 'c3'): SnmpSetVarbind[] {
  const { base, key } = wanBase(x, table, w.id);
  return [
    I(`${base}.2.${key}`, w.mode === 'pppoe' ? 3 : w.mode === 'dhcp' ? 2 : 1),
    ...(w.mode === 'static' ? [S(`${base}.3.${key}`, w.ipProfile!)] : []),
    S(`${base}.4.${key}`, w.vlanProfile),
    I(`${base}.5.${key}`, w.host),
    ...(w.mode === 'pppoe'
      ? [I(`${base}.10.${key}`, 1), S(`${base}.11.${key}`, w.pppoeUser!), S(`${base}.12.${key}`, w.pppoePass!)]
      : []),
    ...(w.mode === 'static'
      ? [I(`${base}.7.${key}`, 1), B(`${base}.8.${key}`, ipBytes(w.ip!)), U(`${base}.9.${key}`, w.prefix!)]
      : []),
    I(`${base}.25.${key}`, 1), // ping response enable
    I(`${base}.26.${key}`, 2), // traceroute response disable
    I(`${base}.50.${key}`, CREATE_AND_GO),
  ];
}

/** Varbind buat item (alternatif berurutan; WAN: tabel C6xx lalu C3xx). */
export function itemCreateAttempts(x: ZteOnuCtx, kind: ZteItemKind, item: any, wanTable?: 'c6' | 'c3'): SnmpSetVarbind[][] {
  switch (kind) {
    case 'tcont':
      return [tcontCreate(x, item)];
    case 'gem':
      return [gemCreate(x, item)];
    case 'servicePort':
      return [servicePortCreate(x, item)];
    case 'service':
      return [serviceCreate(x, item)];
    case 'wan':
      return wanTable ? [wanCreate(x, item, wanTable)] : [wanCreate(x, item, 'c6'), wanCreate(x, item, 'c3')];
  }
}

export function itemDestroy(x: ZteOnuCtx, kind: ZteItemKind, item: any, wanTable: 'c6' | 'c3' = 'c6'): SnmpSetVarbind[] {
  const O = ZTE_REG_OID;
  switch (kind) {
    case 'tcont':
      return [I(`${O.tcont}.8.${k3(x)}.${item.id}`, DESTROY)];
    case 'gem':
      return [I(`${O.gem}.10.${k3(x)}.${item.id}`, DESTROY)];
    case 'servicePort':
      return [I(`${O.servicePort}.100.${spIndex(x, item)}`, DESTROY)];
    case 'service':
      return [I(`${O.service}.30.${k3(x)}.${item.id}`, DESTROY)];
    case 'wan': {
      const { base, key } = wanBase(x, wanTable, item.id);
      return [I(`${base}.50.${key}`, DESTROY)];
    }
  }
}

/**
 * Perubahan yang bisa di-SET langsung pada baris aktif (teruji). null = harus hapus + buat ulang.
 * [] = tidak ada yang berubah.
 */
export function itemUpdateInPlace(
  x: ZteOnuCtx,
  kind: ZteItemKind,
  before: any,
  after: any,
  wanTable: 'c6' | 'c3' = 'c6'
): SnmpSetVarbind[] | null {
  const O = ZTE_REG_OID;
  const out: SnmpSetVarbind[] = [];
  switch (kind) {
    case 'tcont': {
      const k = `${k3(x)}.${after.id}`;
      if (before.name !== after.name) out.push(S(`${O.tcont}.2.${k}`, after.name));
      if (before.profile !== after.profile) out.push(I(`${O.tcont}.3.${k}`, after.profile));
      return out;
    }
    case 'gem': {
      if (before.tcont !== after.tcont) return null;
      const k = `${k3(x)}.${after.id}`;
      if (before.name !== after.name) out.push(S(`${O.gem}.2.${k}`, after.name));
      // null = bawaan OLT: kembali ke bawaan memakai indeks profil trafik "default".
      for (const [col, b, a] of [
        [6, before.up ?? null, after.up ?? null],
        [7, before.down ?? null, after.down ?? null],
      ] as const) {
        if (b === a) continue;
        const v = a ?? x.defaultTraffic;
        if (!v) return null;
        out.push(I(`${O.gem}.${col}.${k}`, v));
      }
      return out;
    }
    case 'servicePort': {
      if (
        before.vport !== after.vport ||
        before.userVlan !== after.userVlan ||
        before.cvlan !== after.cvlan ||
        (before.svlan ?? null) !== (after.svlan ?? null)
      )
        return null;
      if ((before.description || '') !== (after.description || ''))
        out.push(S(`${O.servicePort}.3.${spIndex(x, after)}`, after.description || ''));
      return out;
    }
    case 'service':
      return before.name === after.name && before.gem === after.gem && before.vlan === after.vlan ? [] : null;
    case 'wan': {
      if (before.mode !== after.mode || before.host !== after.host || before.vlanProfile !== after.vlanProfile) return null;
      const { base, key } = wanBase(x, wanTable, after.id);
      if (after.mode === 'pppoe') {
        if (before.pppoeUser !== after.pppoeUser) out.push(S(`${base}.11.${key}`, after.pppoeUser));
        if (after.pppoePass) out.push(S(`${base}.12.${key}`, after.pppoePass));
      }
      if (after.mode === 'static') {
        if (before.ipProfile !== after.ipProfile || before.ip !== after.ip || before.prefix !== after.prefix) return null;
      }
      return out;
    }
  }
}

export function identityUpdate(x: ZteOnuCtx, before: ZteOnuIdentity, after: Pick<ZteOnuIdentity, 'name' | 'description'>) {
  const out: SnmpSetVarbind[] = [];
  const k = k3(x);
  if (before.name !== after.name) out.push(S(`${ZTE_REG_OID.dev}.2.${k}`, after.name));
  if ((before.description || '') !== (after.description || ''))
    out.push(S(`${ZTE_REG_OID.dev}.3.${k}`, after.description || ''));
  return out;
}

export function itemLabel(kind: ZteItemKind, it: any): string {
  switch (kind) {
    case 'tcont':
      return `tcont ${it.id} name ${it.name} profile #${it.profile}`;
    case 'gem':
      return `gemport ${it.id} name ${it.name} tcont ${it.tcont}`;
    case 'servicePort':
      return `service-port ${it.id} vport ${it.vport} user-vlan ${it.userVlan} vlan ${it.cvlan}${it.svlan ? ` svlan ${it.svlan}` : ''}`;
    case 'service':
      return `service ${it.name} gemport ${it.gem} vlan ${it.vlan}`;
    case 'wan':
      return it.mode === 'pppoe'
        ? `wan-ip ${it.id} mode pppoe username ${it.pppoeUser} password *** vlan-profile ${it.vlanProfile} host ${it.host}`
        : it.mode === 'static'
          ? `wan-ip ${it.id} mode static ip-profile ${it.ipProfile} ip-address ${it.ip}/${it.prefix} vlan-profile ${it.vlanProfile} host ${it.host}`
          : `wan-ip ${it.id} mode dhcp vlan-profile ${it.vlanProfile} host ${it.host}`;
  }
}

/* ------------------------------ registrasi ------------------------------ */

/** Langkah SET registrasi berurutan (satu PDU per alternatif). */
export function buildZteRegisterSteps(i: ZteRegisterInput): ZteRegisterStep[] {
  if (!zteIfIndexToPos(i.ifIndex)) throw new Error('PON tidak valid.');
  const x: ZteOnuCtx = { ifIndex: i.ifIndex, onuId: i.onuId, card: i.bridgeCard };
  const k = k3(x);
  const O = ZTE_REG_OID;
  const steps: ZteRegisterStep[] = [
    {
      id: 'onu',
      kind: 'onu',
      label: `onu ${i.onuId} type ${i.type} sn ${i.sn}`,
      attempts: [[S(`${O.dev}.1.${k}`, i.type), B(`${O.dev}.5.${k}`, zteSnBytes(i.sn)), I(`${O.dev}.9.${k}`, CREATE_AND_GO)]],
    },
    {
      id: 'name',
      kind: 'identity',
      label: `name ${i.name}${i.description ? ` / description ${i.description}` : ''}`,
      attempts: [[S(`${O.dev}.2.${k}`, i.name), ...(i.description ? [S(`${O.dev}.3.${k}`, i.description)] : [])]],
    },
  ];
  const add = (kind: ZteItemKind, list: { id: number }[]) =>
    list.forEach((it) =>
      steps.push({ id: `${kind}-${it.id}`, kind, label: itemLabel(kind, it), attempts: itemCreateAttempts(x, kind, it) })
    );
  add('tcont', i.tconts);
  add('gem', i.gems);
  add('servicePort', i.servicePorts);
  add('service', i.services);
  add('wan', i.wans);
  return steps;
}

/** Error berupa penolakan OLT (error-status), bukan timeout/jaringan: alternatif berikutnya boleh dicoba. */
export function isSnmpRejection(err: unknown): boolean {
  const m = String((err as any)?.message || err);
  return (
    !/timeout|timed out/i.test(m) &&
    /GeneralError|genErr|NoSuchName|NotWritable|NoAccess|NoCreation|InconsistentName|InconsistentValue|WrongType|WrongValue|WrongLength|BadValue|ReadOnly|CommitFailed|UndoFailed|ResourceUnavailable|menolak/i.test(
      m
    )
  );
}

export interface ZteRegisterStepResult {
  id: string;
  kind: ZteRegisterStep['kind'];
  label: string;
  ok: boolean;
  /** Alternatif yang berhasil (0 = utama). */
  attempt?: number;
  error?: string;
}

export interface ZteRegisterRunResult {
  ok: boolean;
  steps: ZteRegisterStepResult[];
  /** ONU dihapus lagi karena langkah setelah registrasi gagal. */
  rolledBack: boolean;
  rollbackError?: string;
  saved: boolean;
  saveError?: string;
}

/** Kirim alternatif berurutan; lempar error terakhir bila semua gagal. Mengembalikan indeks alternatif. */
async function setWithAlternatives(c: SnmpClient, attempts: SnmpSetVarbind[][]): Promise<number> {
  let lastErr: unknown = null;
  for (let a = 0; a < attempts.length; a++) {
    try {
      await c.set(attempts[a]);
      return a;
    } catch (err) {
      lastErr = err;
      if (!isSnmpRejection(err)) break;
    }
  }
  throw lastErr;
}

/** Jalankan langkah berurutan; berhenti pada langkah gagal pertama. */
export async function runZteRegister(
  c: SnmpClient,
  input: ZteRegisterInput,
  opts: { rollback?: boolean; save?: boolean } = {}
): Promise<ZteRegisterRunResult> {
  const steps = buildZteRegisterSteps(input);
  const out: ZteRegisterStepResult[] = steps.map((s) => ({ id: s.id, kind: s.kind, label: s.label, ok: false }));
  let failed = false;
  for (let n = 0; n < steps.length && !failed; n++) {
    try {
      out[n].attempt = await setWithAlternatives(c, steps[n].attempts);
      out[n].ok = true;
    } catch (err) {
      out[n].error = (err as Error)?.message || String(err);
      failed = true;
    }
  }
  const res: ZteRegisterRunResult = { ok: !failed, steps: out, rolledBack: false, saved: false };
  if (failed && out[0].ok && opts.rollback !== false) {
    try {
      await c.set(zteDeleteOnuVarbinds(input.ifIndex, input.onuId));
      res.rolledBack = true;
    } catch (err) {
      res.rollbackError = (err as Error)?.message || String(err);
    }
  }
  if (!failed && opts.save) {
    try {
      await zteSaveConfig(c);
      res.saved = true;
    } catch (err) {
      res.saveError = (err as Error)?.message || String(err);
    }
  }
  return res;
}

/** `write`: simpan konfigurasi ke flash, tunggu sampai selesai (maks ~2 menit). */
export async function zteSaveConfig(c: SnmpClient, timeoutMs = 120_000): Promise<void> {
  await c.set([I(ZTE_REG_OID.saveAction, 1)]);
  const until = Date.now() + timeoutMs;
  await new Promise((r) => setTimeout(r, 2000));
  while (Date.now() < until) {
    const st = asInt((await c.getMany([ZTE_REG_OID.saveStatus])).get(ZTE_REG_OID.saveStatus));
    if (st === 1 || st === 4) return; // success / noOperation
    if (st === 2) throw new Error('OLT gagal menyimpan konfigurasi ke flash.');
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error('Penyimpanan konfigurasi belum selesai dalam batas waktu; cek status di OLT.');
}

/** Varbind penghapusan ONU (no onu N): seluruh konfigurasi ONU ikut terhapus di OLT. */
export function zteDeleteOnuVarbinds(ifIndex: number, onuId: number): SnmpSetVarbind[] {
  return [I(`${ZTE_REG_OID.dev}.9.${ifIndex}.${onuId}`, DESTROY)];
}

/* ------------------------------ ubah satu item (menu ONU) ------------------------------ */

export type ZteItemOp = 'create' | 'update' | 'delete';

/** Perubahan ditolak sebelum ada SET yang dikirim (pesan untuk pengguna). */
export class ZteChangeRefused extends Error {}

export interface ZteItemChangeResult {
  ok: boolean;
  /** inplace = SET kolom; recreate = hapus + buat ulang; none = tidak ada perubahan. */
  method: 'create' | 'delete' | 'inplace' | 'recreate' | 'none';
  message: string;
  /** Hapus + buat ulang gagal di tahap buat, dan item lama berhasil/gagal dikembalikan. */
  restored?: boolean;
}

/** Terapkan satu perubahan item. `before` wajib untuk update/delete; `after` untuk create/update. */
export async function applyZteItemChange(
  c: SnmpClient,
  x: ZteOnuCtx,
  kind: ZteItemKind,
  op: ZteItemOp,
  before: any,
  after: any,
  wanTable: 'c6' | 'c3' = 'c6'
): Promise<ZteItemChangeResult> {
  const L = ZTE_KIND_LABEL[kind];
  if (op === 'create') {
    await setWithAlternatives(c, itemCreateAttempts(x, kind, after, kind === 'wan' ? undefined : wanTable));
    return { ok: true, method: 'create', message: `${L} ${after.id} ditambahkan.` };
  }
  if (op === 'delete') {
    await c.set(itemDestroy(x, kind, before, wanTable));
    return { ok: true, method: 'delete', message: `${L} ${before.id} dihapus.` };
  }
  const inPlace = itemUpdateInPlace(x, kind, before, after, wanTable);
  if (inPlace && !inPlace.length) return { ok: true, method: 'none', message: 'Tidak ada perubahan.' };
  if (inPlace) {
    await c.set(inPlace);
    return { ok: true, method: 'inplace', message: `${L} ${after.id} diperbarui.` };
  }
  // Hapus + buat ulang (mis. VLAN service-port, service ONU, mode WAN).
  if (kind === 'wan' && after.mode === 'pppoe' && !after.pppoePass) {
    throw new ZteChangeRefused(
      'Perubahan ini membuat WAN dihapus lalu dibuat ulang: isi password PPPoE (password lama tidak bisa dibaca dari OLT).'
    );
  }
  await c.set(itemDestroy(x, kind, before, wanTable));
  try {
    await setWithAlternatives(c, itemCreateAttempts(x, kind, after, kind === 'wan' ? wanTable : undefined));
    return { ok: true, method: 'recreate', message: `${L} ${after.id} diperbarui (dihapus lalu dibuat ulang).` };
  } catch (err) {
    const msg = (err as Error)?.message || String(err);
    // Kembalikan item lama (WAN PPPoE lama tidak bisa dikembalikan tanpa password).
    const canRestore = !(kind === 'wan' && before.mode === 'pppoe' && !before.pppoePass);
    let restored = false;
    if (canRestore) {
      try {
        await setWithAlternatives(c, itemCreateAttempts(x, kind, before, kind === 'wan' ? wanTable : undefined));
        restored = true;
      } catch {
        /* dilaporkan di bawah */
      }
    }
    return {
      ok: false,
      method: 'recreate',
      restored,
      message: `${L} ${before.id} sudah dihapus tetapi gagal dibuat ulang (${msg}). ${
        restored ? 'Konfigurasi lama sudah dikembalikan.' : 'Konfigurasi lama TIDAK bisa dikembalikan otomatis — tambahkan lagi secara manual.'
      }`,
    };
  }
}

/* ------------------------------ baca dari OLT ------------------------------ */

function profileList(m: Map<string, SnmpValue>): ZteProfile[] {
  return [...m]
    .map(([k, v]) => ({ index: Number(k), name: asString(v) }))
    .filter((p) => Number.isFinite(p.index) && p.name)
    .sort((a, b) => a.index - b.index);
}

/** Nama dari indeks OID bertipe string ber-panjang: "len.c1.c2...". */
function nameFromIndex(k: string): string {
  const parts = k.split('.').map(Number);
  return Buffer.from(parts.slice(1, 1 + parts[0])).toString('latin1');
}

/** Field kartu di indeks bridge untuk satu slot, dideteksi dari service-port ONU yang sudah ada di slot tsb. */
export function detectBridgeCard(bridges: Iterable<number>, onusOnSlot: { port: number; onu: number }[]): number | null {
  const set = new Set(bridges);
  let best: number | null = null;
  let bestHit = 0;
  for (let card = 0; card < 16; card++) {
    let hit = 0;
    for (const o of onusOnSlot) if (set.has(zteBridgeIndex(card, o.port, o.onu))) hit++;
    if (hit > bestHit) {
      best = card;
      bestHit = hit;
    }
  }
  return best;
}

/** Kartu bridge untuk slot PON (walk tabel ONU + service-port). */
export async function readZteBridgeCard(c: SnmpClient, slot: number, types?: Map<string, SnmpValue>): Promise<number | null> {
  const t = types || (await c.walk(`${ZTE_REG_OID.dev}.1`));
  const onSlot: { port: number; onu: number }[] = [];
  for (const k of t.keys()) {
    const [p, o] = k.split('.').map(Number);
    const pp = zteIfIndexToPos(p);
    if (pp && pp.slot === slot) onSlot.push({ port: pp.port, onu: o });
  }
  const spRows = await c.walk(`${ZTE_REG_OID.servicePort}.100`);
  return detectBridgeCard(
    [...spRows.keys()].map((k) => Number(k.split('.')[0])),
    onSlot
  );
}

/** Data untuk form registrasi/konfigurasi (read-only). */
export async function readZteRegisterOptions(c: SnmpClient, ifIndex: number, ponName: string): Promise<ZteRegisterOptions> {
  const pos = zteIfIndexToPos(ifIndex);
  if (!pos) throw new Error('PON tidak valid untuk ZTE C3xx.');
  const O = ZTE_REG_OID;
  const types = await c.walk(`${O.dev}.1`);
  const used = new Set<number>();
  const typeCount = new Map<string, number>();
  for (const [k, v] of types) {
    const [p, o] = k.split('.').map(Number);
    const t = asString(v);
    if (t) typeCount.set(t, (typeCount.get(t) || 0) + 1);
    if (p === ifIndex) used.add(o);
  }
  const bridgeCard = await readZteBridgeCard(c, pos.slot, types);
  const none = () => new Map<string, SnmpValue>();
  const [bw, tr, vp, ipp, ipGw, ot] = await Promise.all([
    c.walk(`${O.bwProfile}.2`),
    c.walk(`${O.trafficProfile}.2`),
    c.walk(`${O.vlanProfile}.3`).catch(none),
    c.walk(`${O.ipProfile}.31`).catch(none),
    c.walk(`${O.ipProfile}.3`).catch(none),
    c.walk(`${O.onuType6}.2`).catch(none),
  ]);
  const vlanProfiles: ZteVlanProfile[] = [];
  for (const [k, v] of vp) {
    const name = nameFromIndex(k);
    const vlan = asInt(v);
    if (name && vlan !== null && !vlanProfiles.some((x) => x.name === name)) vlanProfiles.push({ name, vlan });
  }
  const ipProfiles: ZteIpProfile[] = [];
  for (const k of new Set([...ipp.keys(), ...ipGw.keys()])) {
    const name = nameFromIndex(k);
    if (name && !ipProfiles.some((x) => x.name === name)) ipProfiles.push({ name, gateway: ipText(ipGw.get(k)) });
  }
  // Profil onu-type GPON (pohon C6xx; firmware lama tidak menjawab → pakai tipe yang sudah dipakai).
  const gponTypes = [...ot].filter(([, v]) => asInt(v) === 2).map(([k]) => nameFromIndex(k));
  const usedTypes = [...typeCount].sort((a, b) => b[1] - a[1]).map(([t]) => t);
  const onuTypes = [...new Set([...(gponTypes.length ? gponTypes : []), ...usedTypes])].sort((a, b) =>
    a === 'ALL' ? -1 : b === 'ALL' ? 1 : a.localeCompare(b)
  );
  const freeIds: number[] = [];
  for (let i = 1; i <= 128; i++) if (!used.has(i)) freeIds.push(i);
  return {
    pon: ponName,
    ifIndex,
    freeIds,
    bwProfiles: profileList(bw),
    trafficProfiles: profileList(tr),
    vlanProfiles: vlanProfiles.sort((a, b) => a.name.localeCompare(b.name)),
    ipProfiles: ipProfiles.sort((a, b) => a.name.localeCompare(b.name)),
    onuTypes: onuTypes.length ? onuTypes : ['ALL'],
    bridgeCard,
  };
}

/** Walk beberapa kolom di bawah satu prefix indeks: Map<subIndex, Map<col, value>>. */
async function walkRows(c: SnmpClient, base: string, cols: number[], key: string): Promise<Map<string, Map<number, SnmpValue>>> {
  const rows = new Map<string, Map<number, SnmpValue>>();
  for (const col of cols) {
    const r = await c.walk(`${base}.${col}.${key}`).catch(() => new Map<string, SnmpValue>());
    for (const [sub, v] of r) {
      if (!rows.has(sub)) rows.set(sub, new Map());
      rows.get(sub)!.set(col, v);
    }
  }
  return rows;
}

/** Baca konfigurasi satu ONU dari OLT (read-only). `defaultTraffic` = indeks profil trafik "default". */
export async function readZteOnuConfig(c: SnmpClient, x: ZteOnuCtx, defaultTraffic: number | null): Promise<ZteOnuConfig> {
  const O = ZTE_REG_OID;
  const k = k3(x);
  const dev = await c.getMany([1, 2, 3, 5, 9].map((col) => `${O.dev}.${col}.${k}`));
  const dv = (col: number) => dev.get(`${O.dev}.${col}.${k}`);
  if (asInt(dv(9)) === null && !asString(dv(1))) throw new Error('ONU tidak ditemukan di OLT (mungkin sudah dihapus).');
  const identity: ZteOnuIdentity = { type: asString(dv(1)), name: asString(dv(2)), description: asString(dv(3)), sn: snText(dv(5)) };

  const tRows = await walkRows(c, O.tcont, [2, 3, 8], k);
  const tconts: ZteTcont[] = [...tRows].map(([id, r]) => ({
    id: Number(id),
    name: asString(r.get(2)),
    profile: asInt(r.get(3)) ?? 0,
  }));

  const gRows = await walkRows(c, O.gem, [2, 4, 6, 7, 10], k);
  const prof = (v: SnmpValue | undefined) => {
    const n = asInt(v);
    return !n || n === defaultTraffic ? null : n;
  };
  const gems: ZteGem[] = [...gRows].map(([id, r]) => ({
    id: Number(id),
    name: asString(r.get(2)),
    tcont: asInt(r.get(4)) ?? 0,
    up: prof(r.get(6)),
    down: prof(r.get(7)),
  }));

  const servicePorts: ZteServicePort[] = [];
  for (let vport = 1; vport <= ZTE_MAX_ITEM_ID; vport++) {
    const bi = zteBridgeIndex(x.card, port(x), x.onuId, vport);
    const r = await walkRows(c, O.servicePort, [3, 5, 9, 10, 100], String(bi));
    for (const [id, row] of r) {
      if (asInt(row.get(100)) === null) continue;
      const sv = asInt(row.get(10));
      servicePorts.push({
        id: Number(id),
        vport,
        description: asString(row.get(3)),
        userVlan: asInt(row.get(5)) ?? 0,
        cvlan: asInt(row.get(9)) ?? 0,
        svlan: sv && sv > 0 ? sv : null,
      });
    }
  }

  const sRows = await walkRows(c, O.service, [1, 4, 7, 30], k);
  const services: ZteOnuService[] = [...sRows].map(([id, r]) => ({
    id: Number(id),
    name: asString(r.get(1)),
    gem: asInt(r.get(4)) ?? 0,
    vlan: vlanListFrom(r.get(7))[0] ?? 0,
  }));

  const wanCols = [2, 3, 4, 5, 8, 9, 11, 12, 14, 17, 23, 24];
  let table: 'c6' | 'c3' = 'c6';
  let wRows = await walkRows(c, O.wanIp6, wanCols, k6(x));
  if (!wRows.size) {
    const w3 = await walkRows(c, O.wanIp, wanCols, k);
    if (w3.size) {
      wRows = w3;
      table = 'c3';
    }
  }
  const modeOf = (n: number | null): ZteWanMode => (n === 3 ? 'pppoe' : n === 1 ? 'static' : 'dhcp');
  const wans: ZteWanRead[] = [...wRows].map(([id, r]) => {
    const mode = modeOf(asInt(r.get(2)));
    const mac = Buffer.isBuffer(r.get(24)) ? (r.get(24) as Buffer).toString('hex').replace(/(..)(?!$)/g, '$1:') : '';
    return {
      id: Number(id),
      table,
      mode,
      vlanProfile: asString(r.get(4)),
      host: asInt(r.get(5)) ?? 1,
      ...(mode === 'pppoe' ? { pppoeUser: asString(r.get(11)) } : {}),
      ...(mode === 'static' ? { ipProfile: asString(r.get(3)), ip: ipText(r.get(8)), prefix: asInt(r.get(9)) ?? 0 } : {}),
      hasPassword: Buffer.isBuffer(r.get(12)) ? (r.get(12) as Buffer).length > 0 : !!asString(r.get(12)),
      currentIp: ipText(r.get(14)),
      currentGateway: ipText(r.get(17)),
      hostName: asString(r.get(23)),
      mac: mac === '00:00:00:00:00:00' ? '' : mac,
    };
  });
  const byId = <T extends { id: number }>(a: T[]) => a.sort((p, q) => p.id - q.id);
  return {
    identity,
    tconts: byId(tconts),
    gems: byId(gems),
    servicePorts: byId(servicePorts),
    services: byId(services),
    wans: byId(wans),
  };
}
