/** Tipe data modul Aktivasi OLT (sisi browser). */

export interface SubTabConfig {
  vlan: number;
  ppp_prefix: string;
  ip_olt: string;
  vlanProfile: string;
  speedProfile: string;
  template: string;
}

export interface OLTConfig {
  code: string;
  username?: string;
  /** Hanya terisi untuk pengguna dengan akses "Pengaturan OLT". */
  password?: string;
  /** true bila server menyimpan password untuk OLT ini. */
  hasPassword?: boolean;
  subtabs: Record<string, SubTabConfig>;
}

export interface OltShortcut {
  body: string;
  category: string;
}

export interface OltData {
  oltConfigs: Record<string, OLTConfig>;
  templates: Record<string, string>;
  terminalShortcuts: Record<string, OltShortcut | string>;
  speedProfiles: string[];
}

export interface ScriptData {
  slot: string;
  port: string;
  onu: string;
  sn: string;
  odp: string;
  profile: string;
  vlan: number;
  vlanProfile: string;
  pppoe: string;
  locks: string;
  vlanLines: string;
  [key: string]: any;
}

/** Satu log sesi Terminal Telnet (koneksi ke OLT dari tab Terminal Telnet). */
export interface OltTerminalSession {
  id: string;
  userId: string;
  username: string;
  oltId: string;
  host: string;
  port: number;
  protocol: string;
  /** 'terminal' = tab Terminal Telnet, 'generator' = Live Terminal di Generator. */
  source: 'terminal' | 'generator';
  clientIp: string;
  startedAt: string;
  endedAt: string | null;
  endReason: string | null;
  /** true bila koneksi ke OLT sempat berhasil. */
  connected: boolean;
  /** Jumlah karakter isi layar yang terekam. */
  bytes: number;
  truncated: boolean;
  /** Sesi masih berjalan. */
  active: boolean;
}
