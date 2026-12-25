/** Tipe data modul Monitoring OLT (SNMP) di sisi browser. Cermin dari server/olt/monitor. */

export type OltVendor = 'zte' | 'zte6' | 'cdata' | 'vsol';
export type OnuStatus = 'online' | 'offline' | 'los' | 'dyinggasp' | 'authfail' | 'syncing' | 'unknown';

export interface MonitorTotals {
  total: number;
  online: number;
  offline: number;
  los: number;
  dyinggasp: number;
  weak: number;
}

export interface MonitorDevice {
  id: string;
  name: string;
  vendor: OltVendor;
  vendorLabel: string;
  host: string;
  port: number;
  version: '1' | '2c';
  notes: string;
  hasCommunity: boolean;
  hasWriteCommunity: boolean;
  last: {
    at: string;
    error: string | null;
    totals: MonitorTotals | null;
    sysName: string;
    sysDescr?: string;
    uptimeSec?: number | null;
    driver?: string | null;
    polling: boolean;
  } | null;
  /** Hak user yang login atas OLT ini: 'read' (lihat), 'reboot' (lihat + reboot ONU) atau 'write' (lihat + aksi). */
  access?: 'read' | 'reboot' | 'write';
}

export interface MonitorDeviceInput {
  id?: string;
  name: string;
  vendor: OltVendor;
  host: string;
  port: number | string;
  version: '1' | '2c';
  community: string;
  /** Community read-write untuk aksi ONU. Kosong = tidak diubah. */
  writeCommunity: string;
  clearWriteCommunity?: boolean;
  notes: string;
}

export interface OnuRow {
  key: string;
  pon: string;
  onuId: number;
  name: string;
  description: string;
  serial: string;
  type: string;
  status: OnuStatus;
  statusText: string;
  rxPower: number | null;
  txPower: number | null;
  /** Rx di sisi OLT (upstream), saat ini hanya ZTE C6xx. */
  oltRxPower: number | null;
  temperature: number | null;
  distance: number | null;
  lastDown: string;
  /** Waktu ONU terakhir menyala menurut OLT (ISO), bila OLT melaporkan uptime ONU (ZTE C3xx). */
  upSince?: string | null;
}

export interface PonSummary {
  pon: string;
  total: number;
  online: number;
  offline: number;
  los: number;
  dyinggasp: number;
  avgRx: number | null;
  weak: number;
}

export type OnuAction = 'reboot' | 'rename' | 'disable' | 'enable' | 'delete';

export interface OnuStateInfo {
  firstSeen: string | null;
  lastSeen: string | null;
  lastOnline: string | null;
  lastOffline: string | null;
  /** Awal sesi online sekarang. null = offline, atau online sejak sebelum dipantau (pakai firstSeen). */
  onlineSince?: string | null;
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

export interface OnuHistory {
  days: number;
  rx: Array<{ ts: string; rx: number | null; tx: number | null; oltRx: number | null }>;
  events: Array<{ ts: string; from: string; to: string; detail: string }>;
}

export interface OltEvent {
  ts: string;
  key: string;
  pon: string;
  onuId: number;
  name: string;
  from: string;
  to: string;
  detail: string;
}

export interface PortRow {
  ifIndex: number;
  name: string;
  alias: string;
  kind: 'pon' | 'uplink';
  admin: 'up' | 'down' | 'testing' | 'unknown';
  oper: 'up' | 'down' | 'unknown';
  speedMbps: number | null;
  inBps: number | null;
  outBps: number | null;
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

export interface UnregisteredOnu {
  key: string;
  pon: string;
  serial: string;
  type: string;
  loid: string;
  version: string;
  foundAt: string;
  info: string;
}

export interface UnregisteredResponse {
  supported: boolean;
  source: string;
  onus: UnregisteredOnu[];
  warnings: string[];
  readAt: string;
  registeredSerials: string[];
  cached: boolean;
}

/** Registrasi/konfigurasi ONU ZTE C3xx: opsi form satu PON. */
export interface ZteRegisterOptions {
  pon: string;
  ifIndex: number;
  freeIds: number[];
  bwProfiles: { index: number; name: string }[];
  trafficProfiles: { index: number; name: string }[];
  vlanProfiles: { name: string; vlan: number }[];
  ipProfiles: { name: string; gateway: string }[];
  onuTypes: string[];
  bridgeCard: number | null;
}

export interface ZteTcont {
  id: number;
  name: string;
  profile: number;
}
export interface ZteGem {
  id: number;
  name: string;
  tcont: number;
  up: number | null;
  down: number | null;
}
export interface ZteServicePort {
  id: number;
  vport: number;
  description: string;
  userVlan: number;
  cvlan: number;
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
  pppoePass?: string;
  ipProfile?: string;
  ip?: string;
  prefix?: number;
}
export interface ZteWanRead extends ZteWan {
  table: 'c6' | 'c3';
  hasPassword: boolean;
  currentIp: string;
  currentGateway: string;
  hostName: string;
  mac: string;
}
export type ZteItemKind = 'tcont' | 'gem' | 'servicePort' | 'service' | 'wan';

export interface ZteOnuConfig {
  pon: string;
  identity: { type: string; name: string; description: string; sn: string };
  tconts: ZteTcont[];
  gems: ZteGem[];
  servicePorts: ZteServicePort[];
  services: ZteOnuService[];
  wans: ZteWanRead[];
}

export interface ZteRegisterRequest {
  ifIndex: number;
  onuId: number;
  sn: string;
  type: string;
  odp: string;
  name: string;
  description?: string;
  tconts: ZteTcont[];
  gems: ZteGem[];
  servicePorts: ZteServicePort[];
  services: ZteOnuService[];
  wans: ZteWan[];
  save?: boolean;
}

export interface ZteRegisterResult {
  ok: boolean;
  pon: string;
  steps: { id: string; kind: string; label: string; ok: boolean; attempt?: number; error?: string }[];
  rolledBack: boolean;
  rollbackError?: string;
  saved: boolean;
  saveError?: string;
}

export interface ZteItemChangeResult {
  ok: boolean;
  method: 'create' | 'delete' | 'inplace' | 'recreate' | 'none';
  message: string;
  restored?: boolean;
  config: ZteOnuConfig;
}

export interface PortDetail {
  ifIndex: number;
  name: string;
  descr: string;
  alias: string;
  type: string;
  kind: 'pon' | 'uplink';
  mtu: number | null;
  mac: string;
  admin: PortRow['admin'];
  oper: PortRow['oper'];
  speedMbps: number | null;
  duplex: 'full' | 'half' | 'unknown' | null;
  lastChangeAgoSec: number | null;
  counters: {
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
  };
  inBps: number | null;
  outBps: number | null;
  optical: {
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
  } | null;
  extra: Array<{ label: string; value: string }>;
  onu: PonSummary | null;
  readAt: string;
  warnings: string[];
}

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
  tagged: string;
  untagged: string;
}

export interface VlanResponse {
  supported: boolean;
  source: string;
  vlans: VlanEntry[];
  ports: VlanPortEntry[];
  warnings: string[];
  readAt: string;
  cached: boolean;
}

export interface PortsResponse {
  info: OltInfo;
  ports: PortRow[];
  warnings: string[];
  readAt: string;
}

export interface MonitorStatus {
  device: MonitorDevice;
  driver: string;
  onuState: Record<string, OnuStateInfo>;
  missing: MissingOnu[];
  /** Aksi yang bisa dijalankan sekarang (butuh community tulis). */
  actions: OnuAction[];
  /** Aksi yang didukung driver OLT ini (terlepas dari community tulis). */
  supportedActions: OnuAction[];
  /** Pengguna punya hak menjalankan minimal satu aksi ONU. */
  canAct: boolean;
  /** Aksi ONU yang boleh dijalankan pengguna ini (hak "Lihat & reboot ONU" = hanya reboot). */
  allowedActions?: OnuAction[];
  historyDays: number;
  system: { sysName: string; sysDescr: string; sysLocation: string; uptimeSec: number | null };
  onus: OnuRow[];
  pons: PonSummary[];
  totals: MonitorTotals;
  warnings: string[];
  polledAt: string;
  durationMs: number;
  cached: boolean;
  /** Data lama ditampilkan; server sedang membaca ulang OLT di latar. */
  refreshing?: boolean;
  /** Pembacaan terakhir gagal; data yang tampil hasil sukses sebelumnya. */
  refreshError?: string | null;
  /** false = polling ringan (nilai optik dari pembacaan sebelumnya). */
  optical?: boolean;
  opticalAt?: string;
}

/** Hasil "Refresh yang tampil": ONU tertentu dibaca ulang tanpa polling seluruh OLT. */
export interface RefreshOnusResponse {
  onus: OnuRow[];
  /** Index ONU yang diminta tetapi tidak dijawab OLT (dihapus / tidak terbaca). */
  missing: string[];
  warnings: string[];
  durationMs: number;
  refreshedAt: string;
  pons: PonSummary[];
  totals: MonitorTotals;
}

export interface MonitorDiagnose {
  sysObjectID: string;
  sysDescr: string;
  scan?: { root: string; columns: Array<{ oid: string; sample: string; tag: string }>; steps: number; truncated: boolean };
  probes: Array<{ label: string; oid: string; rows: number; sample: string[]; error?: string }>;
  enterprises: Array<{ label: string; oid: string; sample: string[]; error?: string }>;
}

export interface MonitorListResponse {
  devices: MonitorDevice[];
  canEdit: boolean;
  vendors: Record<OltVendor, string>;
  thresholds: { weak: number; critical: number };
}

/** Sub-menu "Monitoring OLT" di sidebar. 'home' = daftar kartu OLT. */
export type OltMonitorSection = 'home' | 'onu' | 'unreg' | 'ports' | 'vlan' | 'info' | 'events';
export const OLT_MONITOR_SECTIONS: Array<{ id: OltMonitorSection; label: string }> = [
  { id: 'home', label: 'Daftar OLT' },
  { id: 'onu', label: 'ONU' },
  { id: 'unreg', label: 'ONU Belum Teregister' },
  { id: 'ports', label: 'Port' },
  { id: 'vlan', label: 'VLAN' },
  { id: 'info', label: 'Info OLT' },
  { id: 'events', label: 'Kejadian' },
];
export const isOltMonitorSection = (v: unknown): v is OltMonitorSection =>
  OLT_MONITOR_SECTIONS.some((s) => s.id === v);
