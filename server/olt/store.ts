import { logger } from '../logger.js';
import { encrypt, decryptDetailed } from '../crypto.js';
import { getMySQLPool } from '../mysql.js';
import { badRequest, HttpError } from '../errors.js';
import type { OltData, OLTConfig, SubTabConfig, ShortcutItem } from './types.js';
import { DEFAULT_SPEED_PROFILES, INITIAL_OLT_CONFIG, INITIAL_TEMPLATES, INITIAL_SHORTCUTS } from './defaults.js';

/* ------------------------------------------------------------------ *
 *  Penyimpanan modul Aktivasi OLT
 *
 *  - Disimpan HANYA di MySQL: tabel `olt_data` (k, v) berisi 4 dokumen JSON.
 *  - Data dibaca ulang dari database setiap kali halaman dibuka / terminal
 *    tersambung (refresh), jadi perubahan langsung lewat phpMyAdmin ikut tampil.
 *    Password boleh diisi teks asli lewat phpMyAdmin: akan dienkripsi otomatis.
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

/** Isi tabel olt_data tidak valid (mis. salah ketik saat diubah lewat phpMyAdmin). */
export class OltDataError extends HttpError {
  constructor(message: string) {
    super(500, message);
    this.name = 'OltDataError';
  }
}

class OltStore {
  private data: OltData = emptyData();
  private chain: Promise<unknown> = Promise.resolve();
  private ready = false;
  /** Penanda versi data di DB (updated_at terbaru + jumlah baris) untuk melewati parse ulang bila tidak berubah. */
  private stamp = '';
  public lastLoadedAt?: string;
  /** Pernah memegang data valid (dari DB atau hasil simpan). False = memori kosong karena data DB rusak. */
  private hasValid = false;

  public hasValidData(): boolean {
    return this.hasValid;
  }

  /** Dipanggil setelah storage.init() (tabel olt_data dibuat oleh initMySQLTables). */
  public async init(): Promise<void> {
    let loaded: boolean;
    try {
      loaded = await this.enqueue(() => this.load(true));
    } catch (err) {
      if (!(err instanceof OltDataError)) throw err; // database belum bisa dipakai -> dicoba ulang pemanggil
      // Isi tabel tidak valid: jangan menimpa data & jangan menghalangi aplikasi. Pesan muncul saat menu dibuka.
      logger.error(`Modul OLT: ${err.message}`);
      this.ready = true;
      return;
    }
    if (!loaded) {
      this.data = defaultOltData();
      await this.enqueue(() => this.write(this.data));
      this.hasValid = true;
      logger.info(`Modul OLT: tabel olt_data kosong, data bawaan dimuat (${Object.keys(this.data.oltConfigs).length} OLT).`);
    } else {
      logger.info(`Modul OLT: ${Object.keys(this.data.oltConfigs).length} OLT, ${Object.keys(this.data.templates).length} template (MySQL).`);
    }
    this.ready = true;
  }

  /**
   * Baca ulang dari MySQL. Bila database tidak dapat dihubungi, data terakhir di memori tetap dipakai.
   * Bila isi tabel tidak valid (mis. salah ketik di phpMyAdmin), melempar OltDataError.
   */
  public async refresh(): Promise<void> {
    if (!this.ready) throw new Error('Modul OLT belum siap.');
    try {
      await this.enqueue(() => this.load(false));
    } catch (err) {
      if (err instanceof OltDataError) throw err;
      logger.warn('Modul OLT: gagal membaca ulang dari MySQL, memakai data terakhir.', { message: (err as any)?.message });
    }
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
    await this.enqueue(async () => {
      await this.write(next);
      this.data = clone(next);
      this.hasValid = true;
    });
  }

  public async flush(): Promise<void> {
    await this.chain;
  }

  /** Untuk pengujian. */
  public __resetForTests(): void {
    this.data = emptyData();
    this.ready = false;
    this.hasValid = false;
    this.stamp = '';
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn, fn);
    this.chain = p.catch(() => undefined);
    return p;
  }

  /** true bila tabel berisi data. */
  private async load(initial: boolean): Promise<boolean> {
    const pool = getMySQLPool();
    const [meta] = await pool.query('SELECT COUNT(*) AS n, MAX(updated_at) AS t, SUM(LENGTH(v)) AS len FROM olt_data');
    const m = (meta as any[])[0] || {};
    if (!Number(m.n)) return false;
    const stamp = `${m.n}|${m.t}|${m.len}`;
    if (!initial && stamp === this.stamp) return true; // tidak berubah sejak dibaca terakhir

    const [rows] = await pool.query('SELECT k, v FROM olt_data');
    const loaded: Partial<Record<Key, unknown>> = {};
    for (const r of rows as any[]) {
      if (!(KEYS as readonly string[]).includes(r.k)) continue;
      try {
        (loaded as any)[r.k] = JSON.parse(r.v);
      } catch {
        // Jangan dilewati: menulis ulang nanti akan menimpa bagian ini dengan data kosong.
        throw new OltDataError(`Isi olt_data.${r.k} bukan JSON yang valid. Perbaiki lewat phpMyAdmin atau simpan ulang dari aplikasi.`);
      }
    }

    let normalized: OltData;
    try {
      normalized = normalizeOltData(loaded);
    } catch (err: any) {
      throw new OltDataError(`Data OLT di database tidak valid: ${err?.message}`);
    }
    const { data, needsRewrite } = decryptFromDisk(normalized);
    this.data = data;
    this.hasValid = true;
    this.stamp = stamp;
    this.lastLoadedAt = new Date().toISOString();
    // Password teks asli (diisi lewat phpMyAdmin / impor) langsung dienkripsi.
    if (needsRewrite) await this.write(this.data);
    return true;
  }

  private async write(data: OltData): Promise<void> {
    const disk = encryptForDisk(data);
    const conn = await getMySQLPool().getConnection();
    try {
      await conn.beginTransaction();
      for (const k of KEYS) {
        await conn.query('INSERT INTO olt_data (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)', [
          k,
          JSON.stringify(disk[k]),
        ]);
      }
      await conn.commit();
    } catch (err) {
      await conn.rollback().catch(() => undefined);
      throw err;
    } finally {
      conn.release();
    }
    this.stamp = ''; // paksa baca ulang berikutnya (updated_at berubah)
  }
}

export const oltStore = new OltStore();
