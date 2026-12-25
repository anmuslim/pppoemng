/**
 * Registrasi ONU ZTE C3xx (C300/C320) lewat SNMP: SN, tipe, nama, T-CONT, GEM port,
 * service-port, service ONU, dan WAN (PPPoE/DHCP) via OMCI.
 *
 * Padanan CLI template STANDAR:
 *   interface gpon-olt_1/S/P           onu N type T sn SN            -> zxGponOntDevMgmtTable
 *   interface gpon-onu_1/S/P:N         name / description            -> zxGponOntDevMgmtTable
 *                                      tcont 1 name X profile BW     -> zxOnuTrafficMgmtUnitTable
 *                                      gemport 1 name X tcont 1      -> zxGponGemPortTable
 *                                      service-port 1 vport 1 user-vlan V vlan V -> zxAnServicePortConfTable
 *   pon-onu-mng gpon-onu_1/S/P:N       service X gemport 1 vlan V    -> zxGponServiceTable
 *                                      wan-ip 1 mode pppoe ...       -> zxAnGponRmWanIpConfTable (pohon C6xx)
 *                                                                       cadangan: zxGponRmWanIpConfTable (C3xx)
 *   wr                                                               -> zxAnSysConfigSavingAction
 *
 * Indeks ONU = `ifIndex.onuId` (ifIndex PON 0x10SSPP00), sama dengan tabel monitoring.
 *
 * Teruji di C320 V2.1.0 (10.123.123.155):
 *  - Semua langkah sampai `service` diterima lewat tabel C3xx.
 *  - Membuat baris zxGponRmWanIpConfTable (C3xx) selalu ditolak CommitFailed (hapus bisa), sedangkan
 *    tabel C6xx 1082.500.20.2.17.2 (indeks 0x1101SSPP.onu.wan) diterima dan WAN langsung terhubung.
 *  - `wan 1 service internet host 1` (zxGponRmWanConfTable) tidak diperlukan agar PPPoE terhubung.
 *  - Jangan memakai PPPoE "classic" (zxGponPPPoEConfigDataTable) atau `onu-vlan iphost`: keduanya
 *    menghalangi wan-ip (CLI: "Operation is forbidden, other releated configuration exists").
 */
import type { SnmpClient, SnmpSetVarbind, SnmpValue } from './snmp.js';
import { asInt, asString } from './snmp.js';

const ZTE3 = '1.3.6.1.4.1.3902.1012.3';
const ZXAN = '1.3.6.1.4.1.3902.1015';

export const ZTE_REG_OID = {
  dev: `${ZTE3}.28.1.1`, // zxGponOntDevMgmtEntry {pon, onu}
  tcont: `${ZTE3}.30.1.1`, // zxOnuTrafficMgmtUnitEntry {pon, onu, tcont}
  gem: `${ZTE3}.30.2.1`, // zxGponGemPortEntry {pon, onu, gem}
  service: `${ZTE3}.50.21.1.1`, // zxGponServiceEntry {pon, onu, idx}
  wanIp: `${ZTE3}.50.16.4.1`, // zxGponRmWanIpConfEntry {pon, onu, wan} (C3xx; create ditolak di V2.1)
  wanIp6: '1.3.6.1.4.1.3902.1082.500.20.2.17.2.1', // zxAnGponRmWanIpConfEntry {ifIndex6, onu, wan}
  servicePort: `${ZXAN}.8.1.1.1`, // zxAnServicePortConfEntry {bridgePort, spId}
  bwProfile: `${ZTE3}.26.1.1`, // zxGponBandwidthProfileEntry {idx}
  trafficProfile: `${ZTE3}.26.2.1`, // zxGponTrafficProfileEntry {idx}
  vlanProfile: `${ZTE3}.50.20.15.1`, // zxGponVoipVlanProfile.. (wan vlan-profile) {nama}
  unCfg: `${ZTE3}.13.3.1`, // zxGponUnCfgSnOntInfoTable {pon, idx}
  saveAction: `${ZXAN}.1.1.4.1.0`, // zxAnSysConfigSavingAction saveFlash(1)
  saveStatus: `${ZXAN}.1.1.4.2.0`, // success(1) failed(2) saving(3) noOperation(4)
} as const;

const CREATE_AND_GO = 4;
const DESTROY = 6;

export interface ZteProfile {
  index: number;
  name: string;
}

export interface ZteVlanProfile {
  name: string;
  vlan: number;
}

export interface ZteRegisterOptions {
  pon: string;
  ifIndex: number;
  /** ONU ID yang belum dipakai di PON ini (1..128). */
  freeIds: number[];
  bwProfiles: ZteProfile[];
  trafficProfiles: ZteProfile[];
  vlanProfiles: ZteVlanProfile[];
  /** Tipe ONU yang sudah dipakai di OLT ini (mis. ALL), terbanyak dulu. */
  onuTypes: string[];
  /** Nilai field kartu di indeks bridge service-port untuk slot PON ini; null = tidak terdeteksi. */
  bridgeCard: number | null;
}

export type ZteWanMode = 'none' | 'pppoe' | 'dhcp';

export interface ZteRegisterInput {
  ifIndex: number;
  onuId: number;
  sn: string;
  type: string;
  name: string;
  description?: string;
  /** Profil bandwidth T-CONT (indeks zxGponBandwidthProfile). */
  tcontProfile: number;
  /** Profil trafik GEM naik/turun (indeks zxGponTrafficProfile); 0/undefined = tidak dibatasi. */
  gemUpProfile?: number;
  gemDownProfile?: number;
  vlan: number;
  /** Nama tcont/gemport/service, default INET. */
  serviceName?: string;
  wan: ZteWanMode;
  vlanProfile?: string;
  pppoeUser?: string;
  pppoePass?: string;
  /** Kartu di indeks bridge service-port (dari opsi). */
  bridgeCard: number;
}

export type ZteRegisterStepId = 'onu' | 'name' | 'tcont' | 'gemport' | 'service-port' | 'service' | 'wan-ip';

export interface ZteRegisterStep {
  id: ZteRegisterStepId;
  label: string;
  /** Alternatif berurutan: alternatif berikutnya dicoba hanya bila OLT menolak (error-status) yang sebelumnya. */
  attempts: SnmpSetVarbind[][];
}

const NAME_RE = /^[A-Za-z0-9_.\-:/@#]+$/;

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
    (0xa0000000 |
      ((card & 0xf) << 20) |
      (((port - 1) & 0xf) << 16) |
      (((onu - 1) & 0xff) << 8) |
      ((vport - 1) & 0xff)) >>>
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

/** VLAN di zxGponServiceMapVlan: daftar VLAN 2 byte big-endian, panjang 24 byte (maks 12). */
export function zteVlanList(vlans: number[]): Buffer {
  const b = Buffer.alloc(24);
  vlans.slice(0, 12).forEach((v, i) => b.writeUInt16BE(v, i * 2));
  return b;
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
  if (i.description && (i.description.length > 64 || !/^[\x21-\x7e]*$/.test(i.description)))
    e.push('Deskripsi maks 64 karakter, tanpa spasi.');
  const sn = i.serviceName || 'INET';
  if (sn.length > 32 || !NAME_RE.test(sn)) e.push('Nama layanan tidak valid.');
  if (!Number.isInteger(i.tcontProfile) || i.tcontProfile <= 0) e.push('Profil T-CONT wajib dipilih.');
  if (!Number.isInteger(i.vlan) || i.vlan < 1 || i.vlan > 4094) e.push('VLAN harus 1–4094.');
  if (!Number.isInteger(i.bridgeCard) || i.bridgeCard < 0 || i.bridgeCard > 15)
    e.push('Indeks kartu service-port tidak terdeteksi.');
  if (i.wan !== 'none') {
    if (!i.vlanProfile || i.vlanProfile.length > 64) e.push('VLAN profile WAN wajib dipilih.');
  }
  if (i.wan === 'pppoe') {
    if (!i.pppoeUser || i.pppoeUser.length > 128 || !/^[\x21-\x7e]+$/.test(i.pppoeUser))
      e.push('Username PPPoE wajib, maks 128 karakter, tanpa spasi.');
    if (!i.pppoePass || i.pppoePass.length > 25 || !/^[\x21-\x7e]+$/.test(i.pppoePass))
      e.push('Password PPPoE wajib, maks 25 karakter, tanpa spasi.');
  }
  return e;
}

/** Langkah SET berurutan (satu PDU per alternatif). */
export function buildZteRegisterSteps(i: ZteRegisterInput): ZteRegisterStep[] {
  const pos = zteIfIndexToPos(i.ifIndex);
  if (!pos) throw new Error('PON tidak valid.');
  const k = `${i.ifIndex}.${i.onuId}`;
  const svc = i.serviceName || 'INET';
  const O = ZTE_REG_OID;
  const bi = `${zteBridgeIndex(i.bridgeCard, pos.port, i.onuId)}.1`;
  const steps: ZteRegisterStep[] = [
    {
      id: 'onu',
      label: `onu ${i.onuId} type ${i.type} sn ${i.sn}`,
      attempts: [
        [
          { oid: `${O.dev}.1.${k}`, type: 'str', value: i.type },
          { oid: `${O.dev}.5.${k}`, type: 'bytes', value: zteSnBytes(i.sn) },
          { oid: `${O.dev}.9.${k}`, type: 'int', value: CREATE_AND_GO },
        ],
      ],
    },
    {
      id: 'name',
      label: `name ${i.name}${i.description ? ` / description ${i.description}` : ''}`,
      attempts: [
        [
          { oid: `${O.dev}.2.${k}`, type: 'str', value: i.name },
          ...(i.description ? [{ oid: `${O.dev}.3.${k}`, type: 'str' as const, value: i.description }] : []),
        ],
      ],
    },
    {
      id: 'tcont',
      label: `tcont 1 name ${svc} profile #${i.tcontProfile}`,
      attempts: [
        [
          { oid: `${O.tcont}.2.${k}.1`, type: 'str', value: svc },
          { oid: `${O.tcont}.3.${k}.1`, type: 'int', value: i.tcontProfile },
          { oid: `${O.tcont}.8.${k}.1`, type: 'int', value: CREATE_AND_GO },
        ],
      ],
    },
    {
      id: 'gemport',
      label: `gemport 1 name ${svc} tcont 1`,
      attempts: [
        [
          { oid: `${O.gem}.2.${k}.1`, type: 'str', value: svc },
          { oid: `${O.gem}.4.${k}.1`, type: 'int', value: 1 },
          ...(i.gemUpProfile ? [{ oid: `${O.gem}.6.${k}.1`, type: 'int' as const, value: i.gemUpProfile }] : []),
          ...(i.gemDownProfile ? [{ oid: `${O.gem}.7.${k}.1`, type: 'int' as const, value: i.gemDownProfile }] : []),
          { oid: `${O.gem}.10.${k}.1`, type: 'int', value: CREATE_AND_GO },
        ],
      ],
    },
    {
      id: 'service-port',
      label: `service-port 1 vport 1 user-vlan ${i.vlan} vlan ${i.vlan}`,
      attempts: [
        [
          { oid: `${O.servicePort}.4.${bi}`, type: 'int', value: 4 }, // tag
          { oid: `${O.servicePort}.5.${bi}`, type: 'int', value: i.vlan }, // user-vlan
          { oid: `${O.servicePort}.9.${bi}`, type: 'int', value: i.vlan }, // vlan (CVID)
          { oid: `${O.servicePort}.100.${bi}`, type: 'int', value: CREATE_AND_GO },
        ],
      ],
    },
    {
      id: 'service',
      label: `service ${svc} gemport 1 vlan ${i.vlan}`,
      attempts: [
        [
          { oid: `${O.service}.1.${k}.1`, type: 'str', value: svc },
          { oid: `${O.service}.4.${k}.1`, type: 'int', value: 1 },
          { oid: `${O.service}.5.${k}.1`, type: 'int', value: 2 }, // map vlan
          { oid: `${O.service}.7.${k}.1`, type: 'bytes', value: zteVlanList([i.vlan]) },
          { oid: `${O.service}.30.${k}.1`, type: 'int', value: CREATE_AND_GO },
        ],
      ],
    },
  ];
  if (i.wan !== 'none') {
    const wanCols = (base: string, key: string): SnmpSetVarbind[] => [
      { oid: `${base}.2.${key}`, type: 'int', value: i.wan === 'pppoe' ? 3 : 2 },
      { oid: `${base}.4.${key}`, type: 'str', value: i.vlanProfile! },
      { oid: `${base}.5.${key}`, type: 'int', value: 1 }, // host 1
      ...(i.wan === 'pppoe'
        ? [
            { oid: `${base}.10.${key}`, type: 'int' as const, value: 1 }, // auth auto
            { oid: `${base}.11.${key}`, type: 'str' as const, value: i.pppoeUser! },
            { oid: `${base}.12.${key}`, type: 'str' as const, value: i.pppoePass! },
          ]
        : []),
      { oid: `${base}.25.${key}`, type: 'int', value: 1 }, // ping response enable
      { oid: `${base}.26.${key}`, type: 'int', value: 2 }, // traceroute response disable
      { oid: `${base}.50.${key}`, type: 'int', value: CREATE_AND_GO },
    ];
    steps.push({
      id: 'wan-ip',
      label:
        i.wan === 'pppoe'
          ? `wan-ip 1 mode pppoe username ${i.pppoeUser} password *** vlan-profile ${i.vlanProfile} host 1`
          : `wan-ip 1 mode dhcp vlan-profile ${i.vlanProfile} host 1`,
      attempts: [wanCols(O.wanIp6, `${zteIfIndex6(i.ifIndex)}.${i.onuId}.1`), wanCols(O.wanIp, `${k}.1`)],
    });
  }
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
  id: ZteRegisterStepId;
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

/** Jalankan langkah berurutan; berhenti pada langkah gagal pertama. */
export async function runZteRegister(
  c: SnmpClient,
  input: ZteRegisterInput,
  opts: { rollback?: boolean; save?: boolean } = {}
): Promise<ZteRegisterRunResult> {
  const steps = buildZteRegisterSteps(input);
  const out: ZteRegisterStepResult[] = steps.map((s) => ({ id: s.id, label: s.label, ok: false }));
  let failed = false;
  for (let n = 0; n < steps.length && !failed; n++) {
    const s = steps[n];
    let lastErr: unknown = null;
    for (let a = 0; a < s.attempts.length; a++) {
      try {
        await c.set(s.attempts[a]);
        out[n].ok = true;
        out[n].attempt = a;
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (!isSnmpRejection(err)) break;
      }
    }
    if (lastErr) {
      out[n].error = (lastErr as Error)?.message || String(lastErr);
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
  await c.set([{ oid: ZTE_REG_OID.saveAction, type: 'int', value: 1 }]);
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
  return [{ oid: `${ZTE_REG_OID.dev}.9.${ifIndex}.${onuId}`, type: 'int', value: DESTROY }];
}

function profileList(m: Map<string, SnmpValue>): ZteProfile[] {
  return [...m]
    .map(([k, v]) => ({ index: Number(k), name: asString(v) }))
    .filter((p) => Number.isFinite(p.index) && p.name)
    .sort((a, b) => a.index - b.index);
}

/** Field kartu di indeks bridge untuk satu slot, dideteksi dari service-port ONU yang sudah ada di slot tsb. */
export function detectBridgeCard(
  bridges: Iterable<number>,
  onusOnSlot: { port: number; onu: number }[]
): number | null {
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

/** Data untuk form registrasi (read-only). */
export async function readZteRegisterOptions(
  c: SnmpClient,
  ifIndex: number,
  ponName: string
): Promise<ZteRegisterOptions> {
  const pos = zteIfIndexToPos(ifIndex);
  if (!pos) throw new Error('PON tidak valid untuk ZTE C3xx.');
  const O = ZTE_REG_OID;
  const types = await c.walk(`${O.dev}.1`);
  const used = new Set<number>();
  const onSlot: { port: number; onu: number }[] = [];
  const typeCount = new Map<string, number>();
  for (const [k, v] of types) {
    const [p, o] = k.split('.').map(Number);
    const t = asString(v);
    if (t) typeCount.set(t, (typeCount.get(t) || 0) + 1);
    if (p === ifIndex) used.add(o);
    const pp = zteIfIndexToPos(p);
    if (pp && pp.slot === pos.slot) onSlot.push({ port: pp.port, onu: o });
  }
  const spRows = await c.walk(`${O.servicePort}.100`);
  const bridges = [...spRows.keys()].map((k) => Number(k.split('.')[0]));
  const [bw, tr, vp] = await Promise.all([
    c.walk(`${O.bwProfile}.2`),
    c.walk(`${O.trafficProfile}.2`),
    c.walk(`${O.vlanProfile}.3`).catch(() => new Map<string, SnmpValue>()),
  ]);
  const vlanProfiles: ZteVlanProfile[] = [];
  for (const [k, v] of vp) {
    const parts = k.split('.').map(Number);
    const name = Buffer.from(parts.slice(1, 1 + parts[0])).toString('latin1');
    const vlan = asInt(v);
    if (name && vlan !== null && !vlanProfiles.some((x) => x.name === name)) vlanProfiles.push({ name, vlan });
  }
  const freeIds: number[] = [];
  for (let i = 1; i <= 128; i++) if (!used.has(i)) freeIds.push(i);
  return {
    pon: ponName,
    ifIndex,
    freeIds,
    bwProfiles: profileList(bw),
    trafficProfiles: profileList(tr),
    vlanProfiles: vlanProfiles.sort((a, b) => a.name.localeCompare(b.name)),
    onuTypes: [...typeCount].sort((a, b) => b[1] - a[1]).map(([t]) => t),
    bridgeCard: detectBridgeCard(bridges, onSlot),
  };
}
