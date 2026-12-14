import mysql from 'mysql2/promise';

/**
 * Database uji MySQL/MariaDB. Aplikasi hanya memakai MySQL, jadi tes integrasi butuh server uji.
 * Aktifkan dengan TEST_MYSQL=1. Koneksi (bawaan cocok dengan test/mysql.test.ts):
 *   TEST_DB_HOST=127.0.0.1 TEST_DB_PORT=3306 TEST_DB_USER=pppoe TEST_DB_PASSWORD=dbpass123 TEST_DB_PREFIX=pppoe_test
 * User uji perlu hak CREATE/DROP DATABASE untuk database berawalan TEST_DB_PREFIX.
 * Tiap file tes memakai database sendiri (node --test menjalankan file secara paralel).
 */
export const mysqlEnabled = process.env.TEST_MYSQL === '1';
export const skipReason = mysqlEnabled ? false : 'butuh MySQL uji (jalankan dengan TEST_MYSQL=1)';

const conn = {
  host: process.env.TEST_DB_HOST || '127.0.0.1',
  port: Number(process.env.TEST_DB_PORT) || 3306,
  user: process.env.TEST_DB_USER || 'pppoe',
  password: process.env.TEST_DB_PASSWORD ?? 'dbpass123',
};

/** Set variabel DB_* untuk aplikasi. Panggil SEBELUM mengimpor modul server. */
export function useTestDatabase(suffix: string, extraEnv: Record<string, string> = {}): string {
  const name = `${process.env.TEST_DB_PREFIX || 'pppoe_test'}_${suffix}`;
  Object.assign(process.env, {
    DB_HOST: conn.host,
    DB_PORT: String(conn.port),
    DB_USER: conn.user,
    DB_PASSWORD: conn.password,
    DB_NAME: name,
    DB_CONNECT_RETRIES: '1',
    DB_CONNECT_RETRY_DELAY_MS: '200',
    ...extraEnv,
  });
  return name;
}

/** Kosongkan database uji (DROP + CREATE). */
export async function resetTestDatabase(name: string): Promise<void> {
  if (!/^[A-Za-z0-9_]+$/.test(name)) throw new Error(`Nama database uji tidak valid: ${name}`);
  const c = await mysql.createConnection(conn);
  try {
    await c.query(`DROP DATABASE IF EXISTS \`${name}\``);
    await c.query(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
  } finally {
    await c.end();
  }
}

export async function dropTestDatabase(name: string): Promise<void> {
  if (!/^[A-Za-z0-9_]+$/.test(name)) return;
  const c = await mysql.createConnection(conn);
  try {
    await c.query(`DROP DATABASE IF EXISTS \`${name}\``);
  } finally {
    await c.end();
  }
}

/** Query langsung ke database uji (memeriksa isi tabel). */
export async function queryTestDatabase<T = any>(name: string, sql: string, params: unknown[] = []): Promise<T[]> {
  const c = await mysql.createConnection({ ...conn, database: name });
  try {
    const [rows] = await c.query(sql, params);
    return rows as T[];
  } finally {
    await c.end();
  }
}
