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
