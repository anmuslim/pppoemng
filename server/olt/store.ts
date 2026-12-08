import fs from 'fs';
import path from 'path';
import { config } from '../config.js';
import { logger } from '../logger.js';
import { encrypt, decryptDetailed } from '../crypto.js';
import { getMySQLPool } from '../mysql.js';
import { badRequest } from '../errors.js';
import type { OltData, OLTConfig, SubTabConfig, ShortcutItem } from './types.js';
import { DEFAULT_SPEED_PROFILES, INITIAL_OLT_CONFIG, INITIAL_TEMPLATES, INITIAL_SHORTCUTS } from './defaults.js';

/* ------------------------------------------------------------------ *
 *  Penyimpanan modul Aktivasi OLT
 *
 *  - Mengikuti mode penyimpanan utama (MySQL atau file JSON).
 *    MySQL : tabel `olt_data` (k, v) berisi 4 dokumen JSON.
 *    JSON  : file data/olt.json (ditulis atomik).
 *  - Password CLI OLT disimpan TERENKRIPSI (AES-256-GCM, kunci ENCRYPTION_KEY),
 *    di memori dipegang dalam bentuk asli.
 *  - Perubahan ditulis ke penyimpanan DULU baru diterapkan ke memori.
 * ------------------------------------------------------------------ */

const KEYS = ['oltConfigs', 'templates', 'terminalShortcuts', 'speedProfiles'] as const;
type Key = (typeof KEYS)[number];

const LIMITS = {
  olts: 500,
  subtabsPerOlt: 1000,
  templates: 300,
  shortcuts: 1000,
  speedProfiles: 1000,
  name: 128,
  short: 255,
  body: 64 * 1024,
};

const DEFAULT_CATEGORY = 'ZTE C320';

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

function emptyData(): OltData {
  return { oltConfigs: {}, templates: {}, terminalShortcuts: {}, speedProfiles: [] };
}

export function defaultOltData(): OltData {
  return normalizeOltData({
    oltConfigs: INITIAL_OLT_CONFIG,
    templates: INITIAL_TEMPLATES,
    terminalShortcuts: INITIAL_SHORTCUTS,
    speedProfiles: DEFAULT_SPEED_PROFILES,
  });
}

/* ------------------------------ validasi ------------------------------ */

const CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const SINGLE_LINE_CONTROL = /[\u0000-\u001f\u007f]/;

function str(v: unknown, label: string, max: number, multiline = false): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'number') v = String(v);
  if (typeof v !== 'string') throw badRequest(`${label} harus berupa teks.`);
  if (v.length > max) throw badRequest(`${label} terlalu panjang (maksimal ${max} karakter).`);
  if ((multiline ? CONTROL_EXCEPT_NEWLINE : SINGLE_LINE_CONTROL).test(v)) {
    throw badRequest(`${label} mengandung karakter yang tidak diizinkan.`);
  }
  return v;
}

function key(v: string, label: string): string {
  const k = v.trim();
  if (!k) throw badRequest(`${label} tidak boleh kosong.`);
  if (k === '__proto__' || k === 'constructor' || k === 'prototype') throw badRequest(`${label} tidak valid.`);
  return str(k, label, LIMITS.name);
}

function obj(v: unknown, label: string): Record<string, unknown> {
  if (v === undefined || v === null) return {};
  if (typeof v !== 'object' || Array.isArray(v)) throw badRequest(`${label} harus berupa objek.`);
  return v as Record<string, unknown>;
}

/** Bersihkan & validasi data OLT dari klien / file lama. Melempar 400 bila tidak valid. */
export function normalizeOltData(input: Partial<Record<Key, unknown>>): OltData {
  const out = emptyData();

  const olts = Object.entries(obj(input.oltConfigs, 'oltConfigs'));
  if (olts.length > LIMITS.olts) throw badRequest(`Maksimal ${LIMITS.olts} node OLT.`);
  for (const [rawId, rawCfg] of olts) {
    const id = key(rawId, 'Nama OLT');
    const c = obj(rawCfg, `OLT ${id}`);
    const subs = Object.entries(obj(c.subtabs, `Area OLT ${id}`));
    if (subs.length > LIMITS.subtabsPerOlt) throw badRequest(`Maksimal ${LIMITS.subtabsPerOlt} area per OLT.`);
    const subtabs: Record<string, SubTabConfig> = {};
    for (const [rawSub, rawSc] of subs) {
      const sk = key(rawSub, 'Nama area');
      const s = obj(rawSc, `Area ${sk}`);
      const vlan = Number(s.vlan);
      if (!Number.isInteger(vlan) || vlan < 0 || vlan > 4094) throw badRequest(`VLAN area ${sk} tidak valid (0-4094).`);
      subtabs[sk] = {
        vlan,
        ppp_prefix: str(s.ppp_prefix, `PPP prefix ${sk}`, LIMITS.short),
        ip_olt: str(s.ip_olt, `IP OLT ${sk}`, LIMITS.short),
        vlanProfile: str(s.vlanProfile, `VLAN profile ${sk}`, LIMITS.short),
        speedProfile: str(s.speedProfile, `Speed profile ${sk}`, LIMITS.short),
        template: str(s.template, `Template ${sk}`, LIMITS.name),
      };
    }
    const code = str(c.code, `Code OLT ${id}`, LIMITS.short).trim();
    if (!code) throw badRequest(`Code/IP OLT ${id} wajib diisi.`);
    out.oltConfigs[id] = {
      code,
      username: str(c.username, `Username OLT ${id}`, LIMITS.name),
      password: str(c.password, `Password OLT ${id}`, LIMITS.short),
      subtabs,
    };
  }

  const tpls = Object.entries(obj(input.templates, 'templates'));
  if (tpls.length > LIMITS.templates) throw badRequest(`Maksimal ${LIMITS.templates} template.`);
  for (const [name, body] of tpls) {
    out.templates[key(name, 'Nama template')] = str(body, `Template ${name}`, LIMITS.body, true);
  }

  const shorts = Object.entries(obj(input.terminalShortcuts, 'terminalShortcuts'));
  if (shorts.length > LIMITS.shortcuts) throw badRequest(`Maksimal ${LIMITS.shortcuts} shortcut.`);
  for (const [name, raw] of shorts) {
    const k = key(name, 'Nama shortcut');
    const item: ShortcutItem =
      raw && typeof raw === 'object'
        ? {
            body: str((raw as any).body, `Shortcut ${k}`, LIMITS.body, true),
            category: str((raw as any).category, `Kategori shortcut ${k}`, LIMITS.name).trim() || DEFAULT_CATEGORY,
          }
        : { body: str(raw, `Shortcut ${k}`, LIMITS.body, true), category: DEFAULT_CATEGORY };
    out.terminalShortcuts[k] = item;
  }

  const profiles = input.speedProfiles === undefined || input.speedProfiles === null ? [] : input.speedProfiles;
  if (!Array.isArray(profiles)) throw badRequest('speedProfiles harus berupa daftar.');
  if (profiles.length > LIMITS.speedProfiles) throw badRequest(`Maksimal ${LIMITS.speedProfiles} profile speed.`);
  const seen = new Set<string>();
  for (const p of profiles) {
    const v = str(p, 'Profile speed', LIMITS.name).trim();
    if (v && !seen.has(v)) {
      seen.add(v);
      out.speedProfiles.push(v);
    }
  }

  return out;
}

/** IP target dari field code "NAMA - IP" (sama seperti logika aplikasi aktivasi lama). */
export function oltHost(cfg: OLTConfig): string {
  const parts = cfg.code.split(' - ');
  return (parts.length > 1 ? parts[1] : parts[0]).trim();
}

/* ------------------------------ enkripsi ------------------------------ */

function encryptForDisk(data: OltData): OltData {
  const copy = clone(data);
  for (const cfg of Object.values(copy.oltConfigs)) {
    cfg.password = cfg.password ? encrypt(cfg.password) : '';
  }
  return copy;
}

function decryptFromDisk(data: OltData): { data: OltData; needsRewrite: boolean } {
  let needsRewrite = false;
  for (const [id, cfg] of Object.entries(data.oltConfigs)) {
    const p = cfg.password || '';
    if (!p) continue;
    if (!p.startsWith('v2:')) {
      // Teks asli (data impor lama) -> akan dienkripsi saat ditulis ulang.
      needsRewrite = true;
      continue;
    }
    const res = decryptDetailed(p);
    if (!res.ok) {
      logger.warn(`Password OLT '${id}' tidak dapat didekripsi (ENCRYPTION_KEY berubah?). Isi ulang password OLT tersebut.`);
      cfg.password = '';
      continue;
    }
    cfg.password = res.value;
    if (res.needsReencrypt) needsRewrite = true;
  }
  return { data, needsRewrite };
}

/* ------------------------------ store ------------------------------ */

const TABLE_SQL = `
  CREATE TABLE IF NOT EXISTS \`olt_data\` (
    \`k\` VARCHAR(64) NOT NULL PRIMARY KEY,
    \`v\` LONGTEXT NOT NULL,
    \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

class OltStore {
  private data: OltData = emptyData();
  private mode: 'mysql' | 'json' = 'json';
  private chain: Promise<unknown> = Promise.resolve();
  private ready = false;

  private get file() {
    return path.join(config.dataDir, 'olt.json');
  }

  /** Dipanggil setelah storage.init(); mode mengikuti storage utama. */
  public async init(mode: 'mysql' | 'json'): Promise<void> {
    this.mode = mode;
    let loaded: Partial<Record<Key, unknown>> | null = null;

    if (mode === 'mysql') {
      const pool = getMySQLPool();
      if (!pool) throw new Error('Pool MySQL tidak tersedia untuk modul OLT.');
      await pool.query(TABLE_SQL);
      const [rows] = await pool.query('SELECT k, v FROM olt_data');
      if ((rows as any[]).length > 0) {
        loaded = {};
        for (const r of rows as any[]) {
          try {
            (loaded as any)[r.k] = JSON.parse(r.v);
          } catch {
            logger.warn(`olt_data.${r.k} rusak dan diabaikan`);
          }
        }
      }
    } else if (fs.existsSync(this.file)) {
      try {
        loaded = JSON.parse(await fs.promises.readFile(this.file, 'utf-8'));
      } catch (err: any) {
        throw new Error(`File ${this.file} rusak: ${err?.message}. Perbaiki atau pulihkan dari ${this.file}.bak`);
      }
    }

    if (!loaded) {
      this.data = defaultOltData();
      await this.persist(this.data);
      logger.info(`Modul OLT: data bawaan dimuat (${Object.keys(this.data.oltConfigs).length} OLT).`);
    } else {
      const { data, needsRewrite } = decryptFromDisk(normalizeOltData(loaded));
      this.data = data;
      if (needsRewrite) await this.persist(this.data);
      logger.info(`Modul OLT: ${Object.keys(this.data.oltConfigs).length} OLT, ${Object.keys(this.data.templates).length} template.`);
    }
    this.ready = true;
  }

  public get(): OltData {
    return clone(this.data);
  }

  public getOlt(id: string): OLTConfig | undefined {
    const c = Object.prototype.hasOwnProperty.call(this.data.oltConfigs, id) ? this.data.oltConfigs[id] : undefined;
    return c ? clone(c) : undefined;
  }

  /** Ganti seluruh data (sudah dinormalisasi). Ditulis dulu, baru diterapkan ke memori. */
  public async replace(next: OltData): Promise<void> {
    if (!this.ready) throw new Error('Modul OLT belum siap.');
    await this.persist(next);
    this.data = clone(next);
  }

  private persist(data: OltData): Promise<void> {
    const run = async () => {
      const disk = encryptForDisk(data);
      if (this.mode === 'mysql') {
        const pool = getMySQLPool();
        if (!pool) throw new Error('Pool MySQL tidak tersedia.');
        const conn = await pool.getConnection();
        try {
          await conn.beginTransaction();
          for (const k of KEYS) {
            await conn.query(
              'INSERT INTO olt_data (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)',
              [k, JSON.stringify(disk[k])]
            );
          }
          await conn.commit();
        } catch (err) {
          await conn.rollback().catch(() => undefined);
          throw err;
        } finally {
          conn.release();
        }
      } else {
        await fs.promises.mkdir(config.dataDir, { recursive: true });
        if (fs.existsSync(this.file)) {
          await fs.promises.copyFile(this.file, `${this.file}.bak`).catch(() => undefined);
        }
        const tmp = `${this.file}.tmp`;
        const fh = await fs.promises.open(tmp, 'w', 0o600);
        try {
          await fh.writeFile(JSON.stringify(disk, null, 2), 'utf-8');
          await fh.sync();
        } finally {
          await fh.close();
        }
        await fs.promises.rename(tmp, this.file);
      }
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => undefined);
    return p;
  }

  public async flush(): Promise<void> {
    await this.chain;
  }
}

export const oltStore = new OltStore();
