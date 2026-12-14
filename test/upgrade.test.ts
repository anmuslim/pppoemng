import nodeTest, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { mysqlEnabled, skipReason, useTestDatabase, resetTestDatabase, dropTestDatabase } from './helpers/testDb.js';

/** Upgrade dari versi lama berbasis file JSON: `npm run db:migrate-json` memindahkan semua data ke MySQL. */

const test = (name: string, fn: () => Promise<void>) => nodeTest(name, { skip: skipReason }, fn);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pppoe-upg-'));
fs.copyFileSync(new URL('./helpers/legacy-db.json', import.meta.url), path.join(tmp, 'db.json'));
const dbName = useTestDatabase('upgrade');
Object.assign(process.env, {
  NODE_ENV: 'test',
  LOG_LEVEL: 'error',
  ENABLE_DEMO: 'false',
  JWT_SECRET: 'j'.repeat(48),
  ENCRYPTION_KEY: 'n'.repeat(48), // kunci BARU, berbeda dari kunci bawaan lama
});

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrate = (...args: string[]) =>
  execFileSync(process.execPath, ['--import', 'tsx', 'server/scripts/migrateJsonToMysql.ts', ...args], {
    cwd: root,
    encoding: 'utf-8',
    env: process.env,
  });

after(async () => {
  fs.rmSync(tmp, { recursive: true, force: true });
  if (mysqlEnabled) await dropTestDatabase(dbName);
});

test('migrasi db.json lama -> MySQL: data utuh, enkripsi dimigrasikan, hash lama tetap bisa login', async () => {
  await resetTestDatabase(dbName);
  const legacy = JSON.parse(fs.readFileSync(path.join(tmp, 'db.json'), 'utf-8'));
  const out = migrate(tmp);
  assert.match(out, /Selesai/);

  const { storage } = await import('../server/storage.js');
  const { decryptDetailed, verifyPassword } = await import('../server/crypto.js');
  await storage.init();
  assert.equal(storage.getMode(), 'mysql');
  assert.equal(storage.getRouters().length, legacy.routers.length, 'tidak ada router hilang');
  assert.equal(storage.getUsers().length, legacy.users.length, 'tidak ada user hilang (admin tidak dibuat ganda)');

  for (const r of storage.getRouters()) {
    if (!r.encryptedPassword) continue;
    assert.ok(r.encryptedPassword.startsWith('v2:'), `router ${r.name} dimigrasi ke GCM`);
    const d = decryptDetailed(r.encryptedPassword);
    assert.equal(d.ok && !d.needsReencrypt, true);
    assert.equal(d.value, 'demoRouterPass123!', 'isi password tidak berubah');
  }
  const admin = storage.getUser('admin')!;
  assert.deepEqual(await verifyPassword('admin123', admin.passwordHash), { ok: true, needsRehash: true });
  await storage.close();
  await storage.__resetForTests();

  // Dijalankan ulang: tidak ada duplikasi.
  assert.match(migrate(tmp), /0 dipindah/);
  await storage.init();
  assert.equal(storage.getRouters().length, legacy.routers.length);
  await storage.close();
});

// Tidak butuh MySQL uji: justru menguji port yang tidak ada servernya.
nodeTest('MySQL tidak dapat dihubungi: server gagal start dengan jelas, tidak membuat file JSON', async () => {
  const out = execFileSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      `const { storage } = await import('./server/storage.ts');
       try { await storage.init(); console.log('INIT_OK'); } catch (e) { console.log('INIT_FAILED:' + e.message.slice(0, 40)); }
       process.exit(0);`,
    ],
    { cwd: root, encoding: 'utf-8', env: { ...process.env, DB_PORT: '3999', DB_CONNECT_RETRIES: '0' } }
  );
  assert.match(out, /INIT_FAILED:Tidak dapat terhubung ke MySQL/);
  assert.equal(fs.existsSync(path.join(root, 'data', 'db.json.tmp')), false);
});
