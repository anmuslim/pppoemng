import type { Pool } from 'mysql2/promise';
import { pruneTerminalLogs } from './olt/sessionLog.js';
import { RouterConfig } from './drivers/types.js';
import { config } from './config.js';
import { logger } from './logger.js';
import { HttpError, conflict } from './errors.js';
import { encrypt, decryptDetailed, hashPassword, generatePassword, isKnownDefaultPasswordHash, randomId } from './crypto.js';
import {
  getMySQLPool,
  initMySQLTables,
  testMySQLConnection,
  closeMySQLPool,
  isTransientMySQLError,
  isDuplicateEntryError,
  isDatabaseUnavailableError,
  markDbDown,
  markDbUp,
} from './mysql.js';

/* ------------------------------------------------------------------ *
 *  Tipe data
 * ------------------------------------------------------------------ */

export interface AuditLogItem {
  id: string;
  timestamp: string;
  username: string;
  routerId: string;
  routerName: string;
  action: 'CREATE' | 'UPDATE' | 'DELETE' | 'DISCONNECT' | 'ENABLE' | 'DISABLE' | 'TEST' | 'CONNECT';
  targetType: 'SECRET' | 'ACTIVE' | 'PROFILE' | 'QUEUE' | 'POOL' | 'ROUTER' | 'OLT';
  targetName: string;
  details?: string;
}

export const ALL_MENU_KEYS = [
  'dashboard',
  'routers',
  'secrets',
  'active',
  'profiles',
  'queues',
  'pools',
  'audit',
  'users',
  'olt',
  'olt_settings',
  'olt_monitor',
] as const;

export type MenuKey = (typeof ALL_MENU_KEYS)[number];
export type UserRole = 'superadmin' | 'operator' | 'technician';
export const USER_ROLES: UserRole[] = ['superadmin', 'operator', 'technician'];

/**
 * Level akses per OLT di Monitoring OLT: lihat saja, lihat + reboot ONU, atau lihat + semua aksi (tulis ke OLT).
 */
export type OltAccessLevel = 'read' | 'reboot' | 'write';
/**
 * Pembatasan Monitoring OLT per user (hanya berlaku untuk user tanpa "Pengaturan OLT").
 *  - mode 'all'      : semua OLT (termasuk yang ditambahkan nanti) dengan satu level.
 *  - mode 'selected' : hanya OLT di `devices`, level per OLT.
 * null/undefined = perilaku lama: semua OLT, hanya lihat.
 */
export interface OltAccess {
  mode: 'all' | 'selected';
  level: OltAccessLevel;
  devices: Record<string, OltAccessLevel>;
}

export function parseOltAccessJson(raw: unknown): OltAccess | null {
  if (raw === null || raw === undefined || raw === '') return null;
  try {
    const v = typeof raw === 'string' ? JSON.parse(raw) : raw;
    if (!v || typeof v !== 'object') return null;
    const lvl = (x: unknown): OltAccessLevel => (x === 'write' ? 'write' : x === 'reboot' ? 'reboot' : 'read');
    const devices: Record<string, OltAccessLevel> = {};
    if (v.devices && typeof v.devices === 'object') {
      for (const [k, l] of Object.entries(v.devices)) if (typeof k === 'string' && k.length <= 64) devices[k] = lvl(l);
    }
    return { mode: v.mode === 'selected' ? 'selected' : 'all', level: lvl(v.level), devices };
  } catch {
    return null;
  }
}

export interface AdminUser {
  id: string;
  username: string;
  name: string;
  role: UserRole;
  /** scrypt$... (atau SHA-256 hex lama yang di-upgrade saat login berikutnya) */
  passwordHash: string;
  createdAt: string;
  allowedMenus: string[];
  status?: 'active' | 'suspended';
  lastLogin?: string;
  oltAccess?: OltAccess | null;
  /** ID user Whusnet yang terhubung (SSO). Satu akun Whusnet = satu akun GAMAN. */
  ssoId?: string | null;
}

interface RecentEvent {
  id: string;
  timestamp: string;
  type: 'connected' | 'disconnected';
  username: string;
  routerName: string;
  ipAddress: string;
}

type DemoStore = {
  secrets: any[];
  profiles: any[];
  queues: any[];
  pools: any[];
  active: any[];
};

export interface SessionTrendRecord {
  id: string;
  timestamp: string;
  totalActive: number;
  totalSecrets?: number;
  totalTrafficTxMbps?: number;
  totalTrafficRxMbps?: number;
  routerBreakdown?: Record<string, number>;
}

interface AppDatabase {
  routers: RouterConfig[];
  users: AdminUser[];
  auditLogs: AuditLogItem[];
  recentEvents: RecentEvent[];
  demoData?: Record<string, DemoStore>;
  sessionTrends?: SessionTrendRecord[];
}

const ROUTER_COLUMNS = [
  'name',
  'host',
  'port',
  'username',
  'encryptedPassword',
  'mode',
  'notes',
  'isDemo',
  'status',
  'lastSeen',
  'lastError',
  'identity',
  'version',
  'uptime',
  'cpuLoad',
  'freeMemory',
  'totalMemory',
  'boardName',
] as const;

type RouterColumn = (typeof ROUTER_COLUMNS)[number];
const ROUTER_COLUMN_SET = new Set<string>(ROUTER_COLUMNS);

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const DEFAULT_OPERATOR_MENUS = ['dashboard', 'secrets', 'active'];

/* ------------------------------------------------------------------ *
 *  StorageManager
 *
 *  - Data utama dipegang di memori (baca cepat & sinkron).
 *  - Mutasi PENTING (user, router) ditulis ke penyimpanan DULU dan baru
 *    diterapkan ke memori -> API tidak pernah mengaku sukses bila gagal simpan.
 *  - Mutasi frekuensi tinggi (audit log, event, status router) memakai
 *    antrean berurutan / debounce agar tidak memblokir event loop.
 *  - Penyimpanan HANYA MySQL/MariaDB (tidak ada cadangan file JSON).
 *  - startInBackground(): server tetap jalan walau database belum/tidak tersambung;
 *    koneksi dicoba ulang terus sampai berhasil. Saat putus di tengah jalan, data
 *    terakhir di memori tetap bisa dibaca, perubahan ditolak dengan pesan jelas.
 * ------------------------------------------------------------------ */

class StorageManager {
  private db: AppDatabase = { routers: [], users: [], auditLogs: [], recentEvents: [], sessionTrends: [] };
  private mode: 'mysql' | 'uninitialized' = 'uninitialized';
  private initPromise: Promise<void> | null = null;

  // MySQL: antrean berurutan
  private chain: Promise<unknown> = Promise.resolve();
  private pendingWrites = 0;

  private maintenanceTimer: NodeJS.Timeout | null = null;
  /** ID sesi Whusnet yang sudah logout -> kapan boleh dilupakan (ms). */
  private revokedSsoSessions = new Map<string, number>();
  /** ID sesi Whusnet -> akun GAMAN yang password-nya sudah dimasukkan pada sesi itu. */
  private confirmedSsoSessions = new Map<string, { userId: string; passwordVersion: string; expiresAt: number }>();
  private runtimePersist = new Map<string, { at: number; status?: string }>();

  public lastWriteError?: { message: string; at: string };
  public failedWrites = 0;

  /* ----------------------------- init ----------------------------- */

  public init(): Promise<void> {
    if (!this.initPromise) {
      this.initPromise = this.doInit().catch((err) => {
        this.initPromise = null; // izinkan percobaan ulang
        throw err;
      });
    }
    return this.initPromise;
  }

  private async doInit(): Promise<void> {
    const ok = await this.connectMySQLWithRetry();
    if (!ok) {
      throw new Error(
        'Tidak dapat terhubung ke MySQL setelah beberapa percobaan. Periksa layanan MySQL & DB_HOST/DB_PORT/DB_USER/DB_PASSWORD/DB_NAME di .env.'
      );
    }
    await initMySQLTables();
    await this.loadFromMySQL();
    logger.info(
      `Terhubung ke MySQL. Memuat ${this.db.routers.length} router, ${this.db.users.length} pengguna, ${this.db.auditLogs.length} audit log.`
    );

    await this.bootstrapAdminIfNeeded();
    await this.migrateRouterSecrets();

    if (config.enableDemo && this.db.routers.length === 0) {
      await this.resetDemo();
      logger.info('ENABLE_DEMO=true: router demo ditambahkan.');
    }

    this.ensureSeedSessionTrends();

    this.warnDefaultPasswords();
    await this.prune().catch((e) => logger.warn('Pruning awal gagal', { message: e?.message }));
    if (this.maintenanceTimer) clearInterval(this.maintenanceTimer);
    this.maintenanceTimer = setInterval(() => {
      this.prune().catch((e) => logger.warn('Pruning berkala gagal', { message: e?.message }));
    }, 6 * 60 * 60 * 1000);
    this.maintenanceTimer.unref();
    this.mode = 'mysql'; // baru dianggap siap setelah SEMUA langkah berhasil
  }

  private async connectMySQLWithRetry(): Promise<boolean> {
    const attempts = config.dbConnectRetries + 1;
    for (let i = 1; i <= attempts; i++) {
      const test = await testMySQLConnection();
      if (test.success) return true;
      logger.warn(`MySQL belum siap (percobaan ${i}/${attempts}): ${test.error}`);
      if (i < attempts) await sleep(config.dbConnectRetryDelayMs);
    }
    return false;
  }

  private backgroundStarted = false;
  private backgroundReady = false;
  private stopped = false;
  public initError?: string;

  /** Data sudah dimuat dan aplikasi siap melayani (termasuk modul yang dimuat lewat afterInit). */
  public isReady(): boolean {
    return this.mode === 'mysql' && (!this.backgroundStarted || this.backgroundReady);
  }

  /**
   * Hubungkan ke MySQL di latar belakang dengan percobaan ulang tanpa batas (jeda naik s/d 60 dtk).
   * afterInit dijalankan setelah data utama dimuat (mis. modul OLT); bila gagal, diulang juga.
   */
  public startInBackground(afterInit?: () => Promise<void>, onReady?: () => void): void {
    if (this.backgroundStarted) return;
    this.backgroundStarted = true;
    let delay = 3000;
    const attempt = async () => {
      if (this.stopped) return;
      try {
        await this.init();
        if (afterInit) await afterInit();
        this.initError = undefined;
        this.backgroundReady = true;
        markDbUp();
        onReady?.();
      } catch (err: any) {
        this.initError = err?.message || String(err);
        logger.error(`Database belum siap, dicoba lagi dalam ${Math.round(delay / 1000)} dtk: ${this.initError}`);
        const t = setTimeout(attempt, delay);
        t.unref?.();
        delay = Math.min(delay * 2, 60_000);
      }
    };
    void attempt();
  }

  public getMode(): 'mysql' | 'uninitialized' {
    return this.mode;
  }

  public getHealth() {
    return {
      mode: this.mode,
      pendingWrites: this.pendingWrites,
      failedWrites: this.failedWrites,
      lastWriteError: this.lastWriteError,
    };
  }

  /* --------------------------- memuat data --------------------------- */

  private async loadFromMySQL(): Promise<void> {
    const pool = getMySQLPool();

    const [userRows] = await pool.query('SELECT * FROM users');
    this.db.users = (userRows as any[]).map((r) => ({
      id: r.id,
      username: r.username,
      name: r.name,
      role: r.role,
      passwordHash: r.passwordHash,
      allowedMenus: this.parseMenus(r.allowedMenus, r.role),
      status: r.status || 'active',
      createdAt: r.createdAt,
      lastLogin: r.lastLogin || undefined,
      oltAccess: parseOltAccessJson(r.oltAccess),
      ssoId: r.ssoId || null,
    }));

    const [revokedRows] = await pool.query('SELECT sid, expiresAt FROM sso_revoked_sessions');
    // Ditambahkan, bukan diganti: pencabutan yang gagal tersimpan hanya ada di memori.
    for (const r of revokedRows as any[]) this.revokedSsoSessions.set(r.sid, Number(r.expiresAt));

    const [confirmedRows] = await pool.query('SELECT sid, userId, passwordVersion, expiresAt FROM sso_confirmed_sessions');
    this.confirmedSsoSessions = new Map(
      (confirmedRows as any[]).map((r) => [
        r.sid,
        { userId: r.userId, passwordVersion: r.passwordVersion, expiresAt: Number(r.expiresAt) },
      ])
    );

    const [routerRows] = await pool.query('SELECT * FROM routers');
    this.db.routers = (routerRows as any[]).map((r) => ({
      id: r.id,
      name: r.name,
      host: r.host,
      port: Number(r.port) || 8728,
      username: r.username,
      encryptedPassword: r.encryptedPassword || undefined,
      mode: r.mode || 'API',
      notes: r.notes || '',
      isDemo: Boolean(r.isDemo),
      status: r.status || 'online',
      lastSeen: r.lastSeen || undefined,
      lastError: r.lastError || undefined,
      identity: r.identity || undefined,
      version: r.version || undefined,
      uptime: r.uptime || undefined,
      cpuLoad: Number(r.cpuLoad) || 0,
      freeMemory: Number(r.freeMemory) || 0,
      totalMemory: Number(r.totalMemory) || 0,
      boardName: r.boardName || undefined,
    }));

    const [auditRows] = await pool.query('SELECT * FROM audit_logs ORDER BY timestamp DESC LIMIT ?', [
      config.auditCacheSize,
    ]);
    this.db.auditLogs = (auditRows as any[]).map((r) => ({
      id: r.id,
      timestamp: r.timestamp,
      username: r.username,
      routerId: r.routerId,
      routerName: r.routerName,
      action: r.action,
      targetType: r.targetType,
      targetName: r.targetName,
      details: r.details || undefined,
    }));

    const [eventRows] = await pool.query('SELECT * FROM recent_events ORDER BY timestamp DESC LIMIT 50');
    this.db.recentEvents = (eventRows as any[]).map((r) => ({
      id: r.id,
      timestamp: r.timestamp,
      type: r.type,
      username: r.username,
      routerName: r.routerName,
      ipAddress: r.ipAddress,
    }));

    const [demoRows] = await pool.query('SELECT * FROM demo_data');
    this.db.demoData = {};
    for (const d of demoRows as any[]) {
      try {
        this.db.demoData[d.routerId] = JSON.parse(d.dataJson);
      } catch {
        logger.warn(`demo_data untuk router ${d.routerId} rusak dan diabaikan`);
      }
    }
  }

  private parseMenus(raw: unknown, role: string): string[] {
    try {
      const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
      if (Array.isArray(parsed)) return parsed.filter((m) => typeof m === 'string');
    } catch {
      /* jatuh ke default */
    }
    return role === 'superadmin' ? [...ALL_MENU_KEYS] : [...DEFAULT_OPERATOR_MENUS];
  }

  /* ------------------------ bootstrap & migrasi ------------------------ */

  private async bootstrapAdminIfNeeded(): Promise<void> {
    if (this.db.users.length > 0) return;

    const username = config.adminUsername || 'admin';
    const generated = !config.adminPassword;
    const password = config.adminPassword || generatePassword(16);
    const user = await this.createUser({
      username,
      name: 'Administrator Utama',
      role: 'superadmin',
      passwordHash: await hashPassword(password),
      allowedMenus: [...ALL_MENU_KEYS],
      status: 'active',
    });

    if (generated) {
      const line = '='.repeat(64);
      logger.warn(
        `\n${line}\n  AKUN SUPERADMIN PERTAMA DIBUAT\n  Username : ${user.username}\n  Password : ${password}\n` +
          `  Simpan password ini SEKARANG. Tidak akan ditampilkan lagi.\n  (Atau set ADMIN_PASSWORD di .env sebelum start pertama.)\n${line}`
      );
    } else {
      logger.info(`Akun superadmin '${user.username}' dibuat dari ADMIN_PASSWORD di .env`);
    }
  }

  /** Enkripsi ulang password router ke format AES-GCM & kunci saat ini. */
  private async migrateRouterSecrets(): Promise<void> {
    let migrated = 0;
    for (const r of [...this.db.routers]) {
      if (!r.encryptedPassword) continue;
      const res = decryptDetailed(r.encryptedPassword);
      if (!res.ok) {
        logger.error(
          `Password router '${r.name}' tidak dapat didekripsi (ENCRYPTION_KEY berubah?). Simpan ulang password router ini.`
        );
        continue;
      }
      if (res.needsReencrypt) {
        try {
          await this.updateRouter(r.id, { encryptedPassword: encrypt(res.value) });
          migrated++;
        } catch (err: any) {
          logger.warn(`Gagal migrasi enkripsi router '${r.name}': ${err?.message}`);
        }
      }
    }
    if (migrated > 0) logger.info(`Migrasi enkripsi: ${migrated} password router dipindah ke AES-256-GCM.`);
  }

  private warnDefaultPasswords(): void {
    const weak = this.db.users.filter((u) => isKnownDefaultPasswordHash(u.passwordHash));
    if (weak.length > 0) {
      logger.warn(
        `PERINGATAN KEAMANAN: akun [${weak.map((u) => u.username).join(', ')}] masih memakai password bawaan yang publik. ` +
          'Segera ganti lewat menu pengguna (ikon profil -> Ganti Password).'
      );
    }
  }

  public hasDefaultPassword(user: AdminUser): boolean {
    return isKnownDefaultPasswordHash(user.passwordHash);
  }

  /* ---------------------------- persistensi ---------------------------- */

  /** Jalankan operasi SQL secara berurutan dengan retry pada error sementara. */
  private sql<T>(fn: (pool: Pool) => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
      const pool = getMySQLPool();
      for (let attempt = 0; ; attempt++) {
        try {
          return await fn(pool);
        } catch (err: any) {
          if (attempt < 3 && isTransientMySQLError(err)) {
            await sleep(250 * 2 ** attempt);
            continue;
          }
          if (isDatabaseUnavailableError(err)) markDbDown(err?.message || String(err));
          throw err;
        }
      }
    };

    this.pendingWrites++;
    const p = this.chain.then(run);
    this.chain = p.then(
      () => undefined,
      () => undefined
    );
    return p.finally(() => {
      this.pendingWrites--;
    });
  }

  /** Versi "tembak dan lupakan": error dicatat, tidak dilempar. */
  private sqlQuiet(label: string, fn: (pool: Pool) => Promise<unknown>): void {
    this.sql(fn).catch((err: any) => {
      this.failedWrites++;
      this.lastWriteError = { message: `${label}: ${err?.message}`, at: new Date().toISOString() };
      logger.error(`MySQL ${label} gagal`, { message: err?.message, code: err?.code });
    });
  }

  /** Paksa tulis sekarang (dipakai untuk mutasi penting & saat shutdown). */
  public async flush(): Promise<void> {
    await this.chain;
  }

  public async close(): Promise<void> {
    this.stopped = true;
    if (this.maintenanceTimer) clearInterval(this.maintenanceTimer);
    try {
      await this.flush();
    } catch (err: any) {
      logger.error('Flush saat shutdown gagal', { message: err?.message });
    }
    await closeMySQLPool();
  }

  /** Untuk pengujian. */
  public async __resetForTests(): Promise<void> {
    await this.close();
    this.db = { routers: [], users: [], auditLogs: [], recentEvents: [] };
    this.revokedSsoSessions.clear();
    this.confirmedSsoSessions.clear();
    this.mode = 'uninitialized';
    this.initPromise = null;
    this.stopped = false;
    this.backgroundStarted = false;
    this.backgroundReady = false;
  }

  /* ---------------------------- pemeliharaan ---------------------------- */

  public async prune(): Promise<void> {
    const auditCutoff = new Date(Date.now() - config.auditRetentionDays * 86400_000).toISOString();
    const eventCutoff = new Date(Date.now() - config.eventRetentionDays * 86400_000).toISOString();

    this.db.auditLogs = this.db.auditLogs.filter((l) => l.timestamp >= auditCutoff).slice(0, config.auditCacheSize);
    this.db.recentEvents = this.db.recentEvents.filter((e) => e.timestamp >= eventCutoff).slice(0, 50);

    const now = Date.now();
    for (const [sid, expiresAt] of this.revokedSsoSessions) if (expiresAt < now) this.revokedSsoSessions.delete(sid);
    for (const [sid, c] of this.confirmedSsoSessions) if (c.expiresAt < now) this.confirmedSsoSessions.delete(sid);

    await this.sql(async (pool) => {
      await pool.query('DELETE FROM sso_revoked_sessions WHERE expiresAt < ?', [now]);
      await pool.query('DELETE FROM sso_confirmed_sessions WHERE expiresAt < ?', [now]);
      for (let i = 0; i < 100; i++) {
        const [res] = await pool.query('DELETE FROM audit_logs WHERE timestamp < ? LIMIT 5000', [auditCutoff]);
        if (((res as any).affectedRows || 0) < 5000) break;
      }
      for (let i = 0; i < 100; i++) {
        const [res] = await pool.query('DELETE FROM recent_events WHERE timestamp < ? LIMIT 5000', [eventCutoff]);
        if (((res as any).affectedRows || 0) < 5000) break;
      }
    });
    await pruneTerminalLogs().catch((e) => logger.warn('Pruning log terminal OLT gagal', { message: e?.message }));
  }

  /* ------------------------------ routers ------------------------------ */

  public getRouters(): RouterConfig[] {
    return this.db.routers;
  }

  public getRouter(id: string): RouterConfig | undefined {
    return this.db.routers.find((r) => r.id === id);
  }

  public async addRouter(router: RouterConfig): Promise<RouterConfig> {
    if (this.db.routers.some((r) => r.name.toLowerCase() === router.name.toLowerCase())) {
      throw conflict(`Router dengan nama '${router.name}' sudah terdaftar.`);
    }

    try {
      await this.sql((pool) =>
        pool.query(
          `INSERT INTO routers (id, name, host, port, username, encryptedPassword, mode, notes, isDemo, status, lastSeen, lastError, identity, version, uptime, cpuLoad, freeMemory, totalMemory, boardName)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            router.id,
            router.name,
            router.host,
            router.port,
            router.username,
            router.encryptedPassword || null,
            router.mode,
            router.notes || '',
            router.isDemo ? 1 : 0,
            router.status || 'checking',
            router.lastSeen || new Date().toISOString(),
            router.lastError || null,
            router.identity || null,
            router.version || null,
            router.uptime || null,
            router.cpuLoad || 0,
            router.freeMemory || 0,
            router.totalMemory || 0,
            router.boardName || null,
          ]
        )
      );
    } catch (err: any) {
      if (isDuplicateEntryError(err)) throw conflict(`Router dengan nama '${router.name}' sudah terdaftar.`);
      throw err;
    }
    this.db.routers.push(router);
    return router;
  }

  /** Update konfigurasi router (penting -> ditulis & ditunggu). */
  public async updateRouter(id: string, patch: Partial<RouterConfig>): Promise<RouterConfig> {
    const idx = this.db.routers.findIndex((r) => r.id === id);
    if (idx === -1) throw new HttpError(404, `Router dengan id '${id}' tidak ditemukan`);

    if (patch.name && this.db.routers.some((r) => r.id !== id && r.name.toLowerCase() === patch.name!.toLowerCase())) {
      throw conflict(`Router dengan nama '${patch.name}' sudah terdaftar.`);
    }

    const next: RouterConfig = { ...this.db.routers[idx], ...patch };

    try {
      await this.persistRouterPatch(id, patch);
    } catch (err: any) {
      if (isDuplicateEntryError(err)) throw conflict(`Router dengan nama '${patch.name}' sudah terdaftar.`);
      throw err;
    }
    this.db.routers[idx] = next;
    return next;
  }

  /** Bangun query UPDATE dari patch (hanya kolom yang di-whitelist). null bila tidak ada yang berubah. */
  private buildRouterPatchQuery(id: string, patch: Partial<RouterConfig>): { text: string; values: unknown[] } | null {
    const fields: string[] = [];
    const values: unknown[] = [];
    for (const [k, v] of Object.entries(patch)) {
      if (!ROUTER_COLUMN_SET.has(k)) continue; // whitelist kolom: mencegah injeksi nama kolom
      fields.push(`\`${k as RouterColumn}\` = ?`);
      values.push(k === 'isDemo' ? (v ? 1 : 0) : v === undefined ? null : v);
    }
    if (fields.length === 0) return null;
    values.push(id);
    return { text: `UPDATE routers SET ${fields.join(', ')} WHERE id = ?`, values };
  }

  /** Antre & jalankan UPDATE router. JANGAN dipanggil dari dalam callback sql() (akan deadlock). */
  private persistRouterPatch(id: string, patch: Partial<RouterConfig>): Promise<unknown> {
    const q = this.buildRouterPatchQuery(id, patch);
    if (!q) return Promise.resolve();
    return this.sql((pool) => pool.query(q.text, q.values));
  }

  /**
   * Update status/telemetri router (frekuensi tinggi). Memori langsung; persist hanya
   * saat status berubah atau paling cepat 1x/menit -> tidak membanjiri disk/DB.
   */
  public updateRouterRuntime(id: string, patch: Partial<RouterConfig>): void {
    const idx = this.db.routers.findIndex((r) => r.id === id);
    if (idx === -1) return;
    const current = this.db.routers[idx];
    this.db.routers[idx] = { ...current, ...patch };

    const meta = this.runtimePersist.get(id);
    const statusChanged = patch.status !== undefined && patch.status !== current.status;
    const due = !meta || Date.now() - meta.at > 60_000;
    if (!statusChanged && !due) return;

    this.runtimePersist.set(id, { at: Date.now(), status: patch.status });
    const persistable: Partial<RouterConfig> = {};
    for (const k of Object.keys(patch)) {
      if (ROUTER_COLUMN_SET.has(k)) (persistable as any)[k] = (patch as any)[k];
    }
    const q = this.buildRouterPatchQuery(id, persistable);
    if (q) this.sqlQuiet('updateRouterRuntime', (pool) => pool.query(q.text, q.values));
  }

  public async deleteRouter(id: string): Promise<boolean> {
    if (!this.getRouter(id)) return false;
    await this.sql(async (pool) => {
      await pool.query('DELETE FROM routers WHERE id = ?', [id]);
      await pool.query('DELETE FROM demo_data WHERE routerId = ?', [id]);
    });
    this.db.routers = this.db.routers.filter((r) => r.id !== id);
    if (this.db.demoData) delete this.db.demoData[id];
    this.runtimePersist.delete(id);
    return true;
  }

  /* ----------------------------- audit & event ----------------------------- */

  public getAuditLogs(): AuditLogItem[] {
    return this.db.auditLogs.slice();
  }

  public addAuditLog(item: Omit<AuditLogItem, 'id' | 'timestamp'>): void {
    const log: AuditLogItem = { ...item, id: randomId('log'), timestamp: new Date().toISOString() };
    this.db.auditLogs.unshift(log);
    if (this.db.auditLogs.length > config.auditCacheSize) {
      this.db.auditLogs.length = config.auditCacheSize;
    }

    this.sqlQuiet('addAuditLog', (pool) =>
      pool.query(
        'INSERT INTO audit_logs (id, timestamp, username, routerId, routerName, action, targetType, targetName, details) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        [
          log.id,
          log.timestamp,
          log.username,
          log.routerId,
          log.routerName.slice(0, 128),
          log.action,
          log.targetType,
          log.targetName.slice(0, 128),
          log.details || null,
        ]
      )
    );
  }

  public getRecentEvents(): RecentEvent[] {
    return this.db.recentEvents;
  }

  public addRecentEvent(event: Omit<RecentEvent, 'id' | 'timestamp'>): void {
    const evt: RecentEvent = { ...event, id: randomId('evt'), timestamp: new Date().toISOString() };
    this.db.recentEvents.unshift(evt);
    if (this.db.recentEvents.length > 50) this.db.recentEvents.length = 50;

    this.sqlQuiet('addRecentEvent', (pool) =>
      pool.query(
        'INSERT INTO recent_events (id, timestamp, type, username, routerName, ipAddress) VALUES (?, ?, ?, ?, ?, ?)',
        [evt.id, evt.timestamp, evt.type, evt.username.slice(0, 64), evt.routerName.slice(0, 128), evt.ipAddress.slice(0, 64)]
      )
    );
  }

  public getUserSessionEvents(username: string) {
    const target = username.toLowerCase();
    const fromEvents = this.db.recentEvents
      .filter((e) => e.username.toLowerCase() === target)
      .map((e) => ({
        id: e.id,
        timestamp: e.timestamp,
        type: e.type,
        username: e.username,
        routerName: e.routerName,
        ipAddress: e.ipAddress,
        details: e.type === 'connected' ? 'PPPoE Client Terhubung' : 'PPPoE Client Terputus / Logged Out',
      }));

    const fromAudit = this.db.auditLogs
      .filter((l) => l.targetType === 'ACTIVE' && l.targetName.toLowerCase() === target)
      .map((l) => ({
        id: l.id,
        timestamp: l.timestamp,
        type: 'disconnected' as const,
        username: l.targetName,
        routerName: l.routerName,
        ipAddress: '—',
        details: l.details || `Sesi diputus oleh operator: ${l.username}`,
      }));

    return [...fromEvents, ...fromAudit].sort((a, b) => (a.timestamp < b.timestamp ? 1 : -1));
  }

  /* -------------------------------- users -------------------------------- */

  public getUsers(): AdminUser[] {
    return this.db.users;
  }

  public getUser(username: string): AdminUser | undefined {
    const t = String(username || '').toLowerCase();
    return this.db.users.find((u) => u.username.toLowerCase() === t);
  }

  public getUserById(id: string): AdminUser | undefined {
    return this.db.users.find((u) => u.id === id);
  }

  public getUserBySsoId(ssoId: string): AdminUser | undefined {
    return this.db.users.find((u) => u.ssoId === ssoId);
  }

  public isSsoSessionRevoked(sid: string): boolean {
    return this.revokedSsoSessions.has(sid);
  }

  /** Memori lebih dulu (kebalikan dari mutasi lain): database yang gagal tidak boleh membuat sesi tetap hidup. */
  public async revokeSsoSession(sid: string, expiresAt: number): Promise<void> {
    this.revokedSsoSessions.set(sid, expiresAt);
    await this.sql((pool) =>
      pool.query(
        'INSERT INTO sso_revoked_sessions (sid, expiresAt) VALUES (?, ?) ON DUPLICATE KEY UPDATE expiresAt = VALUES(expiresAt)',
        [sid, expiresAt]
      )
    );
  }

  /** passwordVersion ikut dicek: password yang direset harus menutup sesi yang dikonfirmasi dengan password lama. */
  public isSsoSessionConfirmed(sid: string, userId: string, passwordVersion: string): boolean {
    const c = this.confirmedSsoSessions.get(sid);
    return !!c && !this.isSsoSessionRevoked(sid) && c.userId === userId && c.passwordVersion === passwordVersion && c.expiresAt > Date.now();
  }

  public async confirmSsoSession(sid: string, userId: string, passwordVersion: string, expiresAt: number): Promise<void> {
    await this.sql((pool) =>
      pool.query(
        `INSERT INTO sso_confirmed_sessions (sid, userId, passwordVersion, expiresAt) VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE userId = VALUES(userId), passwordVersion = VALUES(passwordVersion), expiresAt = VALUES(expiresAt)`,
        [sid, userId, passwordVersion, expiresAt]
      )
    );
    this.confirmedSsoSessions.set(sid, { userId, passwordVersion, expiresAt });
  }

  /** Hubungan akun diputus: semua sesi Whusnet user ini wajib memasukkan password lagi. */
  public async forgetSsoConfirmations(userId: string): Promise<void> {
    for (const [sid, c] of this.confirmedSsoSessions) if (c.userId === userId) this.confirmedSsoSessions.delete(sid);
    await this.sql((pool) => pool.query('DELETE FROM sso_confirmed_sessions WHERE userId = ?', [userId]));
  }

  public countActiveSuperadmins(excludeId?: string): number {
    return this.db.users.filter(
      (u) => u.role === 'superadmin' && (u.status || 'active') === 'active' && u.id !== excludeId
    ).length;
  }

  public async createUser(userData: {
    username: string;
    name: string;
    role: UserRole;
    passwordHash: string;
    allowedMenus: string[];
    status?: 'active' | 'suspended';
    oltAccess?: OltAccess | null;
  }): Promise<AdminUser> {
    if (this.getUser(userData.username)) {
      throw conflict(`Username '${userData.username}' sudah digunakan.`);
    }

    const newUser: AdminUser = {
      id: randomId('user'),
      username: userData.username.toLowerCase().trim(),
      name: userData.name.trim(),
      role: userData.role,
      passwordHash: userData.passwordHash,
      allowedMenus: userData.allowedMenus?.length ? userData.allowedMenus : ['dashboard'],
      status: userData.status || 'active',
      createdAt: new Date().toISOString(),
      oltAccess: userData.oltAccess ?? null,
    };

    try {
      await this.sql((pool) =>
        pool.query(
          'INSERT INTO users (id, username, name, role, passwordHash, allowedMenus, status, createdAt, oltAccess) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          [
            newUser.id,
            newUser.username,
            newUser.name,
            newUser.role,
            newUser.passwordHash,
            JSON.stringify(newUser.allowedMenus),
            newUser.status,
            newUser.createdAt,
            newUser.oltAccess ? JSON.stringify(newUser.oltAccess) : null,
          ]
        )
      );
    } catch (err: any) {
      if (isDuplicateEntryError(err)) throw conflict(`Username '${newUser.username}' sudah digunakan.`);
      throw err;
    }
    this.db.users.push(newUser);
    return newUser;
  }

  public async updateUser(
    id: string,
    patch: {
      name?: string;
      role?: UserRole;
      passwordHash?: string;
      allowedMenus?: string[];
      status?: 'active' | 'suspended';
      lastLogin?: string;
      oltAccess?: OltAccess | null;
      ssoId?: string | null;
    }
  ): Promise<AdminUser> {
    const idx = this.db.users.findIndex((u) => u.id === id);
    if (idx === -1) throw new HttpError(404, `User dengan ID '${id}' tidak ditemukan.`);

    const current = this.db.users[idx];
    const next: AdminUser = { ...current, ...patch, allowedMenus: patch.allowedMenus ?? current.allowedMenus };

    // Jangan pernah menyisakan sistem tanpa superadmin aktif.
    const wasActiveSuper = current.role === 'superadmin' && (current.status || 'active') === 'active';
    const stillActiveSuper = next.role === 'superadmin' && (next.status || 'active') === 'active';
    if (wasActiveSuper && !stillActiveSuper && this.countActiveSuperadmins(id) === 0) {
      throw conflict('Tidak dapat menonaktifkan/menurunkan superadmin aktif terakhir.');
    }

    const fields: string[] = [];
    const values: unknown[] = [];
    if (patch.name !== undefined) (fields.push('name = ?'), values.push(patch.name));
    if (patch.role !== undefined) (fields.push('role = ?'), values.push(patch.role));
    if (patch.passwordHash !== undefined) (fields.push('passwordHash = ?'), values.push(patch.passwordHash));
    if (patch.allowedMenus !== undefined) (fields.push('allowedMenus = ?'), values.push(JSON.stringify(patch.allowedMenus)));
    if (patch.status !== undefined) (fields.push('status = ?'), values.push(patch.status));
    if (patch.lastLogin !== undefined) (fields.push('lastLogin = ?'), values.push(patch.lastLogin));
    if (patch.oltAccess !== undefined)
      (fields.push('oltAccess = ?'), values.push(patch.oltAccess ? JSON.stringify(patch.oltAccess) : null));
    if (patch.ssoId !== undefined) (fields.push('ssoId = ?'), values.push(patch.ssoId));
    if (fields.length > 0) {
      values.push(id);
      try {
        await this.sql((pool) => pool.query(`UPDATE users SET ${fields.join(', ')} WHERE id = ?`, values));
      } catch (err: any) {
        // Satu-satunya kolom UNIQUE yang bisa diubah di sini adalah ssoId.
        if (isDuplicateEntryError(err)) throw conflict('Akun Whusnet ini sudah terhubung ke akun GAMAN lain.');
        throw err;
      }
    }
    this.db.users[idx] = next;
    return next;
  }

  public async deleteUser(id: string): Promise<boolean> {
    const user = this.getUserById(id);
    if (!user) return false;
    if (user.role === 'superadmin' && (user.status || 'active') === 'active' && this.countActiveSuperadmins(id) === 0) {
      throw conflict('Tidak dapat menghapus superadmin aktif terakhir.');
    }

    await this.sql((pool) => pool.query('DELETE FROM users WHERE id = ?', [id]));
    this.db.users = this.db.users.filter((u) => u.id !== id);
    return true;
  }

  public async updateUserPassword(username: string, newHash: string): Promise<boolean> {
    const user = this.getUser(username);
    if (!user) return false;
    await this.updateUser(user.id, { passwordHash: newHash });
    return true;
  }

  /* ----------------------------- demo data ----------------------------- */

  public getDemoData(routerId: string): DemoStore | undefined {
    return this.db.demoData?.[routerId];
  }

  public saveDemoData(routerId: string, data: DemoStore): void {
    if (!this.db.demoData) this.db.demoData = {};
    this.db.demoData[routerId] = data;

    this.sqlQuiet('saveDemoData', (pool) =>
      pool.query(
        'INSERT INTO demo_data (routerId, dataJson) VALUES (?, ?) ON DUPLICATE KEY UPDATE dataJson = VALUES(dataJson)',
        [routerId, JSON.stringify(data)]
      )
    );
  }

  /**
   * Reset router demo ke kondisi awal. HANYA menyentuh router bertanda isDemo;
   * router produksi tidak pernah disentuh.
   */
  public async resetDemo(): Promise<void> {
    const demoIds = this.db.routers.filter((r) => r.isDemo).map((r) => r.id);

    await this.sql(async (pool) => {
      if (demoIds.length > 0) {
        await pool.query('DELETE FROM routers WHERE id IN (?)', [demoIds]);
        await pool.query('DELETE FROM demo_data WHERE routerId IN (?)', [demoIds]);
      }
    });
    this.db.routers = this.db.routers.filter((r) => !r.isDemo);
    this.db.demoData = {};

    const pass = encrypt('demoRouterPass123!');
    const now = new Date().toISOString();
    const demoRouters: RouterConfig[] = [
      {
        id: 'router-core-idc',
        name: 'Router-Core-IDC',
        host: '10.100.1.1',
        port: 443,
        username: 'api-pppoe',
        encryptedPassword: pass,
        mode: 'REST',
        notes: 'Core CCR2004 di Cyber IDC Lt. 2 (Koneksi REST API v7)',
        isDemo: true,
        status: 'online',
        lastSeen: now,
        identity: 'Mikrotik-Core-IDC',
        version: 'RouterOS v7.14.3 (stable)',
        uptime: '38d 14h 22m',
        cpuLoad: 16,
        freeMemory: 3120,
        totalMemory: 4096,
        boardName: 'CCR2004-16G-2S+',
      },
      {
        id: 'router-dist-utama',
        name: 'Router-Dist-Utama',
        host: '10.100.2.1',
        port: 8728,
        username: 'api-admin',
        encryptedPassword: pass,
        mode: 'API',
        notes: 'Distribusi Utama BSD City - RB4011 (Koneksi Winbox API port 8728)',
        isDemo: true,
        status: 'online',
        lastSeen: now,
        identity: 'Mikrotik-Dist-BSD',
        version: 'RouterOS v7.13.5 (stable)',
        uptime: '21d 08h 15m',
        cpuLoad: 22,
        freeMemory: 742,
        totalMemory: 1024,
        boardName: 'RB4011iGS+',
      },
      {
        id: 'router-pop-barat',
        name: 'Router-POP-Barat',
        host: '10.100.3.1',
        port: 8729,
        username: 'api-ssl-user',
        encryptedPassword: pass,
        mode: 'API-SSL',
        notes: 'POP Kalideres Tower A - RB760iGS (API-SSL port 8729)',
        isDemo: true,
        status: 'online',
        lastSeen: now,
        identity: 'Mikrotik-POP-Barat',
        version: 'RouterOS v7.12.1 (stable)',
        uptime: '14d 03h 48m',
        cpuLoad: 14,
        freeMemory: 382,
        totalMemory: 512,
        boardName: 'RB760iGS (hEX S)',
      },
    ];

    // Hindari bentrok nama dengan router produksi.
    const taken = new Set(this.db.routers.map((r) => r.name.toLowerCase()));
    for (const r of demoRouters) {
      if (taken.has(r.name.toLowerCase())) r.name = `${r.name}-Demo`;
      this.db.routers.push(r);
      await this.sql((pool) =>
        pool.query(
          `INSERT INTO routers (id, name, host, port, username, encryptedPassword, mode, notes, isDemo, status, lastSeen, identity, version, uptime, cpuLoad, freeMemory, totalMemory, boardName)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [r.id, r.name, r.host, r.port, r.username, r.encryptedPassword, r.mode, r.notes, 1, r.status, r.lastSeen, r.identity, r.version, r.uptime, r.cpuLoad, r.freeMemory, r.totalMemory, r.boardName]
        )
      );
    }
  }

  /* -------------------------- session trends -------------------------- */

  private lastTrendRecordedAt = 0;

  public recordSessionTrend(point: Omit<SessionTrendRecord, 'id'>): void {
    if (!this.db.sessionTrends) this.db.sessionTrends = [];
    const now = Date.now();
    // Throttle minimal 3 detik kecuali belum ada record
    if (now - this.lastTrendRecordedAt < 3000 && this.db.sessionTrends.length > 0) {
      return;
    }
    this.lastTrendRecordedAt = now;

    const record: SessionTrendRecord = {
      ...point,
      id: randomId('trnd'),
      timestamp: point.timestamp || new Date(now).toISOString(),
    };

    this.db.sessionTrends.push(record);

    // Batasi maksimum 20.000 titik agar hemat memori & disk
    if (this.db.sessionTrends.length > 20000) {
      this.db.sessionTrends.splice(0, this.db.sessionTrends.length - 20000);
    }

  }

  public getSessionTrends(rangeStr: string = '24h') {
    const records = this.db.sessionTrends || [];
    const now = Date.now();
    let msAgo = 24 * 3600 * 1000;
    const r = rangeStr.toLowerCase();

    if (r === '1h' || r === 'jam') msAgo = 3600 * 1000;
    else if (r === '24h' || r === 'harian' || r === '1d') msAgo = 24 * 3600 * 1000;
    else if (r === '7d' || r === 'mingguan' || r === '1w') msAgo = 7 * 24 * 3600 * 1000;
    else if (r === '30d' || r === 'bulanan' || r === '1m') msAgo = 30 * 24 * 3600 * 1000;
    else if (r === '1y' || r === 'tahunan') msAgo = 365 * 24 * 3600 * 1000;

    const cutoff = new Date(now - msAgo).toISOString();
    let filtered = records.filter((rec) => rec.timestamp >= cutoff);

    // Jika filtered kosong atau sedikit (misal sistem baru jalan), ambil yang ada atau fallback
    if (filtered.length === 0 && records.length > 0) {
      filtered = records.slice(-30);
    }

    // Downsampling jika terlalu padat (misal > 120 titik) agar performa render grafik SVG tetap ringan
    const maxPoints = 120;
    let points: SessionTrendRecord[] = filtered;
    if (filtered.length > maxPoints) {
      const step = filtered.length / maxPoints;
      points = [];
      for (let i = 0; i < maxPoints; i++) {
        const index = Math.min(filtered.length - 1, Math.floor(i * step));
        points.push(filtered[index]);
      }
      // Pastikan titik paling akhir selalu disertakan
      if (filtered.length > 0 && points[points.length - 1] !== filtered[filtered.length - 1]) {
        points[points.length - 1] = filtered[filtered.length - 1];
      }
    }

    // Hitung statistik
    let min = 0;
    let max = 0;
    let sum = 0;
    let peakTime = '';

    if (points.length > 0) {
      min = points[0].totalActive;
      max = points[0].totalActive;
      peakTime = points[0].timestamp;
      for (const p of points) {
        sum += p.totalActive;
        if (p.totalActive < min) min = p.totalActive;
        if (p.totalActive > max) {
          max = p.totalActive;
          peakTime = p.timestamp;
        }
      }
    }

    const current = points.length > 0 ? points[points.length - 1].totalActive : 0;
    const avg = points.length > 0 ? Math.round((sum / points.length) * 10) / 10 : 0;

    return {
      range: r,
      totalRecorded: records.length,
      points,
      stats: {
        current,
        min,
        max,
        avg,
        peakTime,
      },
    };
  }

  public ensureSeedSessionTrends(): void {
    if (!this.db.sessionTrends) {
      this.db.sessionTrends = [];
    }

    // Jika sudah ada banyak titik rekaman (>= 25), biarkan
    if (this.db.sessionTrends.length >= 25) {
      return;
    }

    const now = Date.now();
    const seeded: SessionTrendRecord[] = [];

    // Pola simulasi realistis berdasarkan waktu harian & musiman
    const calculateValue = (timestampMs: number) => {
      const d = new Date(timestampMs);
      const hour = d.getHours() + d.getMinutes() / 60;
      // Puncak malam hari (20:00 - 22:00), lembah dini hari (03:00 - 05:00)
      const diurnal = Math.sin(((hour - 14) / 24) * 2 * Math.PI); // -1 to +1
      const dayFactor = d.getDay() === 0 || d.getDay() === 6 ? 1.15 : 1.0; // Weekend lebih tinggi
      const base = 48 + diurnal * 14 * dayFactor;
      // Sedikit jitter deterministik
      const jitter = ((timestampMs % 17) - 8) * 0.4;
      const totalActive = Math.max(12, Math.round(base + jitter));
      const totalSecrets = totalActive + 18;
      const totalTrafficRxMbps = Math.round((totalActive * 4.2 + (timestampMs % 23) * 1.5) * 10) / 10;
      const totalTrafficTxMbps = Math.round((totalActive * 1.2 + (timestampMs % 11) * 0.8) * 10) / 10;

      return {
        id: randomId('trnd'),
        timestamp: new Date(timestampMs).toISOString(),
        totalActive,
        totalSecrets,
        totalTrafficRxMbps,
        totalTrafficTxMbps,
      };
    };

    // 1. Rekam jejak 1 Tahun (setiap 3-4 hari)
    const oneYearAgo = now - 365 * 24 * 3600 * 1000;
    const thirtyDaysAgo = now - 30 * 24 * 3600 * 1000;
    for (let t = oneYearAgo; t < thirtyDaysAgo; t += 3.5 * 24 * 3600 * 1000) {
      seeded.push(calculateValue(t));
    }

    // 2. Rekam jejak 30 Hari (setiap 8 jam)
    const sevenDaysAgo = now - 7 * 24 * 3600 * 1000;
    for (let t = thirtyDaysAgo; t < sevenDaysAgo; t += 8 * 3600 * 1000) {
      seeded.push(calculateValue(t));
    }

    // 3. Rekam jejak 7 Hari (setiap 2 jam)
    const oneDayAgo = now - 24 * 3600 * 1000;
    for (let t = sevenDaysAgo; t < oneDayAgo; t += 2 * 3600 * 1000) {
      seeded.push(calculateValue(t));
    }

    // 4. Rekam jejak 24 Jam (setiap 20 menit)
    const oneHourAgo = now - 3600 * 1000;
    for (let t = oneDayAgo; t < oneHourAgo; t += 20 * 60 * 1000) {
      seeded.push(calculateValue(t));
    }

    // 5. Rekam jejak 1 Jam terakhir (setiap 2 menit)
    for (let t = oneHourAgo; t <= now; t += 2 * 60 * 1000) {
      seeded.push(calculateValue(t));
    }

    this.db.sessionTrends = seeded;
  }
}

export const storage = new StorageManager();

