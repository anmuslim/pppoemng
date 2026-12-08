/** Tipe data modul Aktivasi OLT (generator script GPON + terminal Telnet/SSH). */

export interface SubTabConfig {
  vlan: number;
  ppp_prefix: string;
  ip_olt: string;
  vlanProfile: string;
  speedProfile: string;
  template: string;
}

export interface OLTConfig {
  /** Format: "NAMA - IP" (IP dipakai sebagai target terminal). */
  code: string;
  username?: string;
  password?: string;
  subtabs: Record<string, SubTabConfig>;
}

export interface ShortcutItem {
  body: string;
  category: string;
}

export interface OltData {
  oltConfigs: Record<string, OLTConfig>;
  templates: Record<string, string>;
  terminalShortcuts: Record<string, ShortcutItem>;
  speedProfiles: string[];
}
