import mysql, { Pool, PoolOptions } from 'mysql2/promise';
import { logger } from './logger.js';

/** Satu-satunya penyimpanan aplikasi: MySQL/MariaDB. */
let pool: Pool | null = null;

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

function envFlag(v: string | undefined): boolean | undefined {
  if (v === undefined || v.trim() === '') return undefined;
  return ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase());
}

export function getMySQLConfig(): PoolOptions {
  const env = process.env;
  const host = env.DB_HOST || env.MYSQL_HOST || '127.0.0.1';
  const useSsl = envFlag(env.DB_SSL) === true;
  // MySQL 8 (caching_sha2_password) tanpa TLS perlu mengambil kunci RSA server. Aman bila database
  // di server yang sama (localhost); untuk database di jaringan lebih baik DB_SSL=true.
  const allowPublicKeyRetrieval = envFlag(env.DB_ALLOW_PUBLIC_KEY_RETRIEVAL) ?? (!useSsl && LOOPBACK.has(host.trim().toLowerCase()));
  return {
    host,
    ...(useSsl ? { ssl: { rejectUnauthorized: envFlag(env.DB_SSL_VERIFY) ?? false } } : {}),
    ...({ allowPublicKeyRetrieval } as Record<string, unknown>),
    port: Number(env.DB_PORT || env.MYSQL_PORT) || 3306,
    user: env.DB_USER || env.MYSQL_USER || 'root',
    password: env.DB_PASSWORD || env.MYSQL_PASSWORD || '',
    database: env.DB_NAME || env.MYSQL_DATABASE || 'pppoe_manager',
    waitForConnections: true,
    connectionLimit: Number(env.DB_POOL_SIZE) || 10,
    maxIdle: 5,
    idleTimeout: 60_000,
    queueLimit: 200, // batasi antrean agar tidak menumpuk tanpa batas saat DB macet
    connectTimeout: 10_000,
    enableKeepAlive: true,
    keepAliveInitialDelay: 10_000,
    charset: 'utf8mb4',
    // Nilai besar (mis. demo_data) tetap aman
    supportBigNumbers: true,
    dateStrings: true,
  };
}

export function getMySQLPool(): Pool {
  if (!pool) {
    pool = mysql.createPool(getMySQLConfig());
    // Error pada koneksi idle tidak boleh menjatuhkan proses.
    (pool as any).on?.('error', (err: Error) => logger.warn('MySQL pool error', { message: err.message }));
  }
  return pool;
}

export async function closeMySQLPool(): Promise<void> {
  if (pool) {
    const p = pool;
    pool = null;
    try {
      await p.end();
    } catch (err: any) {
      logger.warn('Gagal menutup pool MySQL', { message: err?.message });
    }
  }
}

const TRANSIENT_CODES = new Set([
  'PROTOCOL_CONNECTION_LOST',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ECONNREFUSED',
  'ER_LOCK_DEADLOCK',
  'ER_LOCK_WAIT_TIMEOUT',
  'ER_CON_COUNT_ERROR',
  'PROTOCOL_ENQUEUE_AFTER_FATAL_ERROR',
  'POOL_CLOSED',
]);

export function isTransientMySQLError(err: any): boolean {
  return Boolean(err && (TRANSIENT_CODES.has(err.code) || err.fatal === true));
}

export function isDuplicateEntryError(err: any): boolean {
  return Boolean(err && (err.code === 'ER_DUP_ENTRY' || err.errno === 1062));
}

export async function testMySQLConnection(): Promise<{ success: boolean; version?: string; error?: string }> {
  try {
    const p = getMySQLPool();
    const [rows] = await p.query('SELECT VERSION() AS version');
    return { success: true, version: (rows as any[])[0]?.version || 'Unknown' };
  } catch (err: any) {
    const cfg = getMySQLConfig();
    const hint =
      err?.code === 'ECONNREFUSED'
        ? ` (MySQL tidak berjalan atau port ${cfg.port} salah di ${cfg.host})`
        : err?.code === 'ER_ACCESS_DENIED_ERROR'
          ? ' (user/password MySQL salah)'
          : err?.code === 'ER_BAD_DB_ERROR'
            ? ` (database '${cfg.database}' belum dibuat)`
            : /caching_sha2_password|allowPublicKeyRetrieval/.test(String(err?.message))
              ? ' (isi DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true di .env, atau DB_SSL=true bila MySQL memakai TLS)'
              : '';
    return { success: false, error: `${err?.message || 'Gagal tersambung ke MySQL'}${hint}` };
  }
}

const TABLE_OPTS = 'ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci';

export async function initMySQLTables(): Promise<void> {
  const p = getMySQLPool();

  await p.query(`
    CREATE TABLE IF NOT EXISTS \`routers\` (
      \`id\` VARCHAR(64) NOT NULL PRIMARY KEY,
      \`name\` VARCHAR(128) NOT NULL UNIQUE,
      \`host\` VARCHAR(128) NOT NULL,
      \`port\` INT NOT NULL DEFAULT 8728,
      \`username\` VARCHAR(128) NOT NULL,
      \`encryptedPassword\` TEXT NULL,
      \`mode\` VARCHAR(32) NOT NULL DEFAULT 'API',
      \`notes\` TEXT NULL,
      \`isDemo\` TINYINT(1) NOT NULL DEFAULT 0,
      \`status\` VARCHAR(32) NOT NULL DEFAULT 'online',
      \`lastSeen\` VARCHAR(64) NULL,
      \`lastError\` TEXT NULL,
      \`identity\` VARCHAR(128) NULL,
      \`version\` VARCHAR(128) NULL,
      \`uptime\` VARCHAR(128) NULL,
      \`cpuLoad\` INT NOT NULL DEFAULT 0,
      \`freeMemory\` INT NOT NULL DEFAULT 0,
      \`totalMemory\` INT NOT NULL DEFAULT 0,
      \`boardName\` VARCHAR(128) NULL,
      \`created_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ${TABLE_OPTS};
  `);

  await p.query(`
    CREATE TABLE IF NOT EXISTS \`users\` (
      \`id\` VARCHAR(64) NOT NULL PRIMARY KEY,
      \`username\` VARCHAR(64) NOT NULL UNIQUE,
      \`name\` VARCHAR(128) NOT NULL,
      \`role\` VARCHAR(32) NOT NULL DEFAULT 'operator',
      \`passwordHash\` VARCHAR(255) NOT NULL,
      \`allowedMenus\` TEXT NOT NULL,
      \`status\` VARCHAR(32) NOT NULL DEFAULT 'active',
      \`createdAt\` VARCHAR(64) NOT NULL,
      \`lastLogin\` VARCHAR(64) NULL,
      \`oltAccess\` TEXT NULL,
      \`ssoId\` VARCHAR(64) NULL UNIQUE,
      \`created_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ${TABLE_OPTS};
  `);

  // Sesi Whusnet yang sudah logout: token SSO-nya ditolak walau belum kedaluwarsa (expiresAt = epoch ms).
  await p.query(`
    CREATE TABLE IF NOT EXISTS \`sso_revoked_sessions\` (
      \`sid\` VARCHAR(64) NOT NULL PRIMARY KEY,
      \`expiresAt\` BIGINT NOT NULL
    ) ${TABLE_OPTS};
  `);

  // Sesi Whusnet yang password GAMAN-nya sudah dimasukkan. Sesi lain wajib memasukkannya dulu.
  await p.query(`
    CREATE TABLE IF NOT EXISTS \`sso_confirmed_sessions\` (
      \`sid\` VARCHAR(64) NOT NULL PRIMARY KEY,
      \`userId\` VARCHAR(64) NOT NULL,
      \`passwordVersion\` VARCHAR(64) NOT NULL,
      \`expiresAt\` BIGINT NOT NULL
    ) ${TABLE_OPTS};
  `);

  await p.query(`
    CREATE TABLE IF NOT EXISTS \`audit_logs\` (
      \`id\` VARCHAR(64) NOT NULL PRIMARY KEY,
      \`timestamp\` VARCHAR(64) NOT NULL,
      \`username\` VARCHAR(64) NOT NULL,
      \`routerId\` VARCHAR(64) NOT NULL,
      \`routerName\` VARCHAR(128) NOT NULL,
      \`action\` VARCHAR(32) NOT NULL,
      \`targetType\` VARCHAR(32) NOT NULL,
      \`targetName\` VARCHAR(128) NOT NULL,
      \`details\` TEXT NULL,
      \`created_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX \`idx_audit_timestamp\` (\`timestamp\`),
      INDEX \`idx_audit_routerId\` (\`routerId\`),
      INDEX \`idx_audit_username\` (\`username\`)
    ) ${TABLE_OPTS};
  `);

  await p.query(`
    CREATE TABLE IF NOT EXISTS \`recent_events\` (
      \`id\` VARCHAR(64) NOT NULL PRIMARY KEY,
      \`timestamp\` VARCHAR(64) NOT NULL,
      \`type\` VARCHAR(32) NOT NULL,
      \`username\` VARCHAR(64) NOT NULL,
      \`routerName\` VARCHAR(128) NOT NULL,
      \`ipAddress\` VARCHAR(64) NOT NULL,
      \`created_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX \`idx_events_timestamp\` (\`timestamp\`),
      INDEX \`idx_events_username\` (\`username\`)
    ) ${TABLE_OPTS};
  `);

  await p.query(`
    CREATE TABLE IF NOT EXISTS \`demo_data\` (
      \`routerId\` VARCHAR(64) NOT NULL PRIMARY KEY,
      \`dataJson\` LONGTEXT NOT NULL,
      \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ${TABLE_OPTS};
  `);

  // Modul Aktivasi OLT: 4 dokumen JSON (oltConfigs, templates, terminalShortcuts, speedProfiles).
  await p.query(`
    CREATE TABLE IF NOT EXISTS \`olt_data\` (
      \`k\` VARCHAR(64) NOT NULL PRIMARY KEY,
      \`v\` LONGTEXT NOT NULL,
      \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ${TABLE_OPTS};
  `);

  // Log sesi Terminal Telnet OLT: satu baris per koneksi, isi layar disimpan bertahap per potongan (append-only).
  await p.query(`
    CREATE TABLE IF NOT EXISTS \`olt_terminal_sessions\` (
      \`id\` VARCHAR(64) NOT NULL PRIMARY KEY,
      \`user_id\` VARCHAR(64) NOT NULL,
      \`username\` VARCHAR(64) NOT NULL,
      \`olt_id\` VARCHAR(128) NOT NULL,
      \`olt_host\` VARCHAR(128) NOT NULL,
      \`port\` INT NOT NULL,
      \`protocol\` VARCHAR(16) NOT NULL,
      \`source\` VARCHAR(16) NOT NULL DEFAULT 'terminal',
      \`client_ip\` VARCHAR(64) NULL,
      \`started_at\` VARCHAR(64) NOT NULL,
      \`connected\` TINYINT(1) NOT NULL DEFAULT 0,
      \`ended_at\` VARCHAR(64) NULL,
      \`end_reason\` VARCHAR(255) NULL,
      \`bytes\` INT NOT NULL DEFAULT 0,
      \`truncated\` TINYINT(1) NOT NULL DEFAULT 0,
      \`created_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      INDEX \`idx_oltterm_started\` (\`started_at\`),
      INDEX \`idx_oltterm_user\` (\`user_id\`),
      INDEX \`idx_oltterm_olt\` (\`olt_id\`)
    ) ${TABLE_OPTS};
  `);
  await p.query(`
    CREATE TABLE IF NOT EXISTS \`olt_terminal_chunks\` (
      \`session_id\` VARCHAR(64) NOT NULL,
      \`seq\` INT NOT NULL,
      \`data\` MEDIUMTEXT NOT NULL,
      PRIMARY KEY (\`session_id\`, \`seq\`)
    ) ${TABLE_OPTS};
  `);

  // Monitoring OLT (SNMP): daftar perangkat OLT ZTE / C-Data / VSOL. Community SNMP disimpan terenkripsi.
  await p.query(`
    CREATE TABLE IF NOT EXISTS \`olt_monitor_devices\` (
      \`id\` VARCHAR(64) NOT NULL PRIMARY KEY,
      \`name\` VARCHAR(128) NOT NULL,
      \`vendor\` VARCHAR(16) NOT NULL,
      \`host\` VARCHAR(255) NOT NULL,
      \`snmp_port\` INT NOT NULL DEFAULT 161,
      \`snmp_version\` VARCHAR(8) NOT NULL DEFAULT '2c',
      \`community\` TEXT NOT NULL,
      \`notes\` VARCHAR(255) NULL,
      \`created_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
      \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    ) ${TABLE_OPTS};
  `);

  // Monitoring OLT: status terakhir per ONU (ONU baru / hilang, terakhir online).
  await p.query(`
    CREATE TABLE IF NOT EXISTS \`olt_onu_state\` (
      \`device_id\` VARCHAR(64) NOT NULL,
      \`onu_key\` VARCHAR(96) NOT NULL,
      \`pon\` VARCHAR(48) NOT NULL DEFAULT '',
      \`onu_id\` INT NOT NULL DEFAULT 0,
      \`name\` VARCHAR(128) NOT NULL DEFAULT '',
      \`serial\` VARCHAR(64) NOT NULL DEFAULT '',
      \`status\` VARCHAR(16) NOT NULL DEFAULT 'unknown',
      \`rx\` DECIMAL(6,2) NULL,
      \`first_seen\` DATETIME NOT NULL,
      \`last_seen\` DATETIME NOT NULL,
      \`last_online\` DATETIME NULL,
      \`last_offline\` DATETIME NULL,
      \`online_since\` DATETIME NULL,
      PRIMARY KEY (\`device_id\`, \`onu_key\`)
    ) ${TABLE_OPTS};
  `);

  // Monitoring OLT: riwayat redaman format ringkas. Tiap ONU diberi nomor kecil (olt_onu_rx_ref);
  // sampel disimpan sebagai dBm×100 dan hanya saat nilai berubah / heartbeat / ONU offline (rxSampler.ts).
  // Tabel lama olt_onu_rx_history dipindahkan otomatis (migrateLegacyRxHistory) lalu dihapus.
  await p.query(`
    CREATE TABLE IF NOT EXISTS \`olt_onu_rx_ref\` (
      \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
      \`device_id\` VARCHAR(64) NOT NULL,
      \`onu_key\` VARCHAR(96) NOT NULL,
      UNIQUE KEY \`uq_onu\` (\`device_id\`, \`onu_key\`)
    ) ${TABLE_OPTS};
  `);
  await p.query(`
    CREATE TABLE IF NOT EXISTS \`olt_onu_rx_samples\` (
      \`ref\` INT UNSIGNED NOT NULL,
      \`ts\` DATETIME NOT NULL,
      \`rx\` SMALLINT NULL,
      \`tx\` SMALLINT NULL,
      \`olt_rx\` SMALLINT NULL,
      PRIMARY KEY (\`ref\`, \`ts\`),
      KEY \`idx_ts\` (\`ts\`)
    ) ${TABLE_OPTS};
  `);

  // Monitoring OLT: hasil polling terakhir per OLT (JSON), agar halaman langsung tampil setelah restart.
  await p.query(`
    CREATE TABLE IF NOT EXISTS \`olt_monitor_snapshots\` (
      \`device_id\` VARCHAR(64) NOT NULL PRIMARY KEY,
      \`sig\` VARCHAR(64) NOT NULL,
      \`polled_at\` DATETIME NOT NULL,
      \`data\` MEDIUMTEXT NOT NULL
    ) ${TABLE_OPTS};
  `);

  // Monitoring OLT: riwayat perubahan status ONU (online/offline/LOS/dying gasp/hilang).
  await p.query(`
    CREATE TABLE IF NOT EXISTS \`olt_onu_events\` (
      \`id\` BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      \`device_id\` VARCHAR(64) NOT NULL,
      \`onu_key\` VARCHAR(96) NOT NULL,
      \`ts\` DATETIME NOT NULL,
      \`from_status\` VARCHAR(16) NOT NULL,
      \`to_status\` VARCHAR(16) NOT NULL,
      \`detail\` VARCHAR(255) NULL,
      KEY \`idx_onu_ts\` (\`device_id\`, \`onu_key\`, \`ts\`),
      KEY \`idx_dev_ts\` (\`device_id\`, \`ts\`),
      KEY \`idx_ts\` (\`ts\`)
    ) ${TABLE_OPTS};
  `);

  // Migrasi aman: pembatasan Monitoring OLT per user (OLT mana & lihat/aksi).
  const [oaCol] = await p.query(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'oltAccess'`
  );
  if (Number((oaCol as any[])[0]?.n || 0) === 0) {
    await p.query('ALTER TABLE `users` ADD COLUMN `oltAccess` TEXT NULL AFTER `lastLogin`');
    logger.info('Migrasi skema: kolom users.oltAccess ditambahkan');
  }

  // Migrasi aman: hubungan akun SSO Whusnet.
  const [ssoCol] = await p.query(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'ssoId'`
  );
  if (Number((ssoCol as any[])[0]?.n || 0) === 0) {
    await p.query('ALTER TABLE `users` ADD COLUMN `ssoId` VARCHAR(64) NULL UNIQUE AFTER `oltAccess`');
    logger.info('Migrasi skema: kolom users.ssoId ditambahkan');
  }

  // Migrasi aman: community SNMP tulis (aksi ONU) untuk Monitoring OLT.
  const [wcCol] = await p.query(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'olt_monitor_devices' AND COLUMN_NAME = 'write_community'`
  );
  if (Number((wcCol as any[])[0]?.n || 0) === 0) {
    await p.query('ALTER TABLE `olt_monitor_devices` ADD COLUMN `write_community` TEXT NULL AFTER `community`');
    logger.info('Migrasi skema: kolom olt_monitor_devices.write_community ditambahkan');
  }

  // Migrasi aman: awal sesi online ONU (uptime ONU) untuk Monitoring OLT. Diisi dari kejadian terakhir
  // "→ online" yang tercatat; ONU yang online sejak sebelum dipantau tetap NULL (uptime "≥ sejak dipantau").
  const [osCol] = await p.query(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'olt_onu_state' AND COLUMN_NAME = 'online_since'`
  );
  if (Number((osCol as any[])[0]?.n || 0) === 0) {
    await p.query('ALTER TABLE `olt_onu_state` ADD COLUMN `online_since` DATETIME NULL AFTER `last_offline`');
    await p.query(
      `UPDATE olt_onu_state s
       JOIN (SELECT device_id, onu_key, MAX(ts) AS ts FROM olt_onu_events
             WHERE to_status = 'online' AND from_status <> 'new' GROUP BY device_id, onu_key) e
         ON e.device_id = s.device_id AND e.onu_key = s.onu_key
       SET s.online_since = e.ts
       WHERE s.status = 'online'`
    );
    logger.info('Migrasi skema: kolom olt_onu_state.online_since ditambahkan');
  }

  // Migrasi aman: kolom sumber log terminal (tabel dari versi sebelumnya belum punya).
  const [srcCol] = await p.query(
    `SELECT COUNT(*) AS n FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'olt_terminal_sessions' AND COLUMN_NAME = 'source'`
  );
  if (Number((srcCol as any[])[0]?.n || 0) === 0) {
    await p.query(
      "ALTER TABLE `olt_terminal_sessions` ADD COLUMN `source` VARCHAR(16) NOT NULL DEFAULT 'terminal' AFTER `protocol`"
    );
    logger.info('Migrasi skema: kolom olt_terminal_sessions.source ditambahkan');
  }

  // Migrasi aman: kolom passwordHash lama VARCHAR(128) -> 255 (hash scrypt lebih panjang dari SHA-256).
  const [cols] = await p.query(
    `SELECT CHARACTER_MAXIMUM_LENGTH AS len FROM information_schema.COLUMNS
     WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'passwordHash'`
  );
  const len = Number((cols as any[])[0]?.len || 0);
  if (len > 0 && len < 255) {
    await p.query('ALTER TABLE `users` MODIFY `passwordHash` VARCHAR(255) NOT NULL');
    logger.info('Migrasi skema: users.passwordHash diperbesar menjadi VARCHAR(255)');
  }
}

/* ------------------------------------------------------------------ *
 *  Status database (halaman Pengaturan > Status Database)
 * ------------------------------------------------------------------ */

export const APP_TABLES = [
  'users',
  'routers',
  'audit_logs',
  'recent_events',
  'demo_data',
  'olt_data',
  'olt_terminal_sessions',
  'olt_terminal_chunks',
  'olt_monitor_devices',
  'olt_onu_state',
  'olt_onu_rx_ref',
  'olt_onu_rx_samples',
  'olt_onu_events',
  'olt_monitor_snapshots',
] as const;

export interface DatabaseStatus {
  connected: boolean;
  checkedAt: string;
  latencyMs?: number;
  error?: string;
  server: { host: string; port: number; database: string; user: string };
  version?: string;
  uptimeSec?: number;
  threadsConnected?: number;
  maxConnections?: number;
  charset?: string;
  pool: { size: number; open: number; idle: number; queued: number };
  tables: Array<{ name: string; exists: boolean; rows?: number; sizeBytes?: number; updatedAt?: string | null }>;
}

function poolStats(): DatabaseStatus['pool'] {
  const size = Number(getMySQLConfig().connectionLimit) || 10;
  // mysql2 tidak punya API publik untuk statistik pool; baca struktur internal dengan aman.
  const inner = (pool as any)?.pool;
  const len = (v: any) => (Array.isArray(v) ? v.length : typeof v?.length === 'number' ? v.length : 0);
  return {
    size,
    open: len(inner?._allConnections),
    idle: len(inner?._freeConnections),
    queued: len(inner?._connectionQueue),
  };
}

export async function getDatabaseStatus(): Promise<DatabaseStatus> {
  const cfg = getMySQLConfig();
  const base: DatabaseStatus = {
    connected: false,
    checkedAt: new Date().toISOString(),
    server: { host: String(cfg.host), port: Number(cfg.port), database: String(cfg.database), user: String(cfg.user) },
    pool: poolStats(),
    tables: APP_TABLES.map((name) => ({ name, exists: false })),
  };

  const started = process.hrtime.bigint();
  const test = await testMySQLConnection();
  if (!test.success) {
    markDbDown(test.error || 'Gagal tersambung ke MySQL');
    return { ...base, error: test.error, pool: poolStats() };
  }
  markDbUp();
  base.connected = true;
  base.latencyMs = Math.round((Number(process.hrtime.bigint() - started) / 1e6) * 10) / 10;
  base.version = test.version;

  const p = getMySQLPool();
  try {
    const [vars] = await p.query(
      "SHOW GLOBAL STATUS WHERE Variable_name IN ('Uptime','Threads_connected')"
    );
    for (const r of vars as any[]) {
      if (r.Variable_name === 'Uptime') base.uptimeSec = Number(r.Value) || 0;
      if (r.Variable_name === 'Threads_connected') base.threadsConnected = Number(r.Value) || 0;
    }
    const [mx] = await p.query('SELECT @@max_connections AS mx, @@character_set_database AS cs');
    base.maxConnections = Number((mx as any[])[0]?.mx) || undefined;
    base.charset = (mx as any[])[0]?.cs || undefined;
  } catch {
    /* hak akses terbatas: informasi tambahan dilewati */
  }

  try {
    const [rows] = await p.query(
      `SELECT TABLE_NAME AS name, TABLE_ROWS AS approxRows, DATA_LENGTH + INDEX_LENGTH AS size, UPDATE_TIME AS updatedAt
       FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?)`,
      [APP_TABLES as unknown as string[]]
    );
    const info = new Map((rows as any[]).map((r) => [String(r.name), r]));
    base.tables = await Promise.all(
      APP_TABLES.map(async (name) => {
        const r = info.get(name);
        if (!r) return { name, exists: false };
        // TABLE_ROWS hanya perkiraan (InnoDB): hitung pasti bila tabelnya tidak besar.
        let count = Number(r.approxRows) || 0;
        if (count < 200_000) try {
          const [c] = await p.query(`SELECT COUNT(*) AS n FROM \`${name}\``);
          count = Number((c as any[])[0]?.n) || 0;
        } catch {
          /* pakai perkiraan */
        }
        return { name, exists: true, rows: count, sizeBytes: Number(r.size) || 0, updatedAt: r.updatedAt || null };
      })
    );
  } catch (err: any) {
    base.error = `Tersambung, tetapi gagal membaca daftar tabel: ${err?.message}`;
  }

  base.pool = poolStats();
  return base;
}

/* ------------------------------------------------------------------ *
 *  Pemantau koneksi: aplikasi tetap jalan saat MySQL putus.
 * ------------------------------------------------------------------ */

const CONNECTION_ERROR_CODES = new Set([
  ...TRANSIENT_CODES,
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ER_ACCESS_DENIED_ERROR',
  'ER_BAD_DB_ERROR',
  'ER_DBACCESS_DENIED_ERROR',
  'HANDSHAKE_NO_SSL_SUPPORT',
  'ER_SERVER_SHUTDOWN',
  'ER_NO_SUCH_TABLE', // tabel belum dibuat (init belum selesai)
]);

/** Error yang berarti database tidak dapat dipakai (bukan kesalahan data / query). */
export function isDatabaseUnavailableError(err: any): boolean {
  if (!err) return false;
  if (CONNECTION_ERROR_CODES.has(err.code) || err.fatal === true) return true;
  return /caching_sha2_password|allowPublicKeyRetrieval|Pool is closed|Queue limit reached/i.test(String(err.message || ''));
}

export const dbHealth: { connected: boolean; lastError?: string; lastCheckedAt?: string; downSince?: string } = {
  connected: false,
};

export function markDbUp(): void {
  if (!dbHealth.connected && dbHealth.downSince) {
    logger.info('Koneksi MySQL pulih.');
  }
  dbHealth.connected = true;
  dbHealth.lastError = undefined;
  dbHealth.downSince = undefined;
  dbHealth.lastCheckedAt = new Date().toISOString();
}

export function markDbDown(error: string): void {
  if (dbHealth.connected || !dbHealth.downSince) {
    logger.warn(`Koneksi MySQL terputus: ${error}`);
    dbHealth.downSince = new Date().toISOString();
  }
  dbHealth.connected = false;
  dbHealth.lastError = error;
  dbHealth.lastCheckedAt = new Date().toISOString();
}

/** Penyebab umum (tanpa host/user/password) untuk ditampilkan ke pengguna yang belum login. */
export function dbProblemSummary(): string | null {
  if (dbHealth.connected) return null;
  const e = dbHealth.lastError || '';
  if (!e) return 'Menyambungkan ke database...';
  if (/ECONNREFUSED/.test(e)) return 'Server MySQL menolak koneksi (layanan mati, port salah, atau hanya menerima localhost).';
  if (/ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|timeout/i.test(e)) return 'Server MySQL tidak dapat dijangkau (jaringan/firewall).';
  if (/ENOTFOUND|EAI_AGAIN/.test(e)) return 'Alamat server MySQL (DB_HOST) tidak dikenal.';
  if (/ER_ACCESS_DENIED|Access denied/i.test(e)) return 'User atau password MySQL salah (DB_USER / DB_PASSWORD).';
  if (/ER_BAD_DB_ERROR|Unknown database/i.test(e)) return 'Database (DB_NAME) belum dibuat di MySQL.';
  if (/caching_sha2_password|allowPublicKeyRetrieval/i.test(e)) return 'MySQL 8 butuh DB_ALLOW_PUBLIC_KEY_RETRIEVAL=true atau DB_SSL=true di .env.';
  return 'Database tidak dapat dipakai. Lihat log server (pm2 logs).';
}

let monitorTimer: NodeJS.Timeout | null = null;

/** Cek koneksi berkala (dan langsung). Cepat 5 dtk saat putus, 20 dtk saat normal. */
export function startDbMonitor(): void {
  if (monitorTimer) return;
  const tick = async () => {
    const r = await testMySQLConnection();
    if (r.success) markDbUp();
    else markDbDown(r.error || 'Gagal tersambung ke MySQL');
    monitorTimer = setTimeout(tick, dbHealth.connected ? 20_000 : 5_000);
    monitorTimer.unref();
  };
  void tick();
}

export function stopDbMonitor(): void {
  if (monitorTimer) clearTimeout(monitorTimer);
  monitorTimer = null;
}
