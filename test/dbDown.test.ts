import test from 'node:test';
import assert from 'node:assert/strict';

/** Aplikasi tetap jalan walau MySQL tidak dapat dihubungi (tidak butuh MySQL uji). */

Object.assign(process.env, {
  NODE_ENV: 'test',
  LOG_LEVEL: 'silent',
  DB_HOST: '127.0.0.1',
  DB_PORT: '3999', // tidak ada server di port ini
  DB_USER: 'x',
  DB_PASSWORD: 'y',
  DB_NAME: 'z',
  DB_CONNECT_RETRIES: '0',
  JWT_SECRET: 'j'.repeat(48),
  ENCRYPTION_KEY: 'e'.repeat(48),
});

test('MySQL mati: server tetap melayani, health menjelaskan penyebab, API menjawab 503 (bukan crash)', async () => {
  const { storage } = await import('../server/storage.js');
  const { oltStore } = await import('../server/olt/store.js');
  const { startDbMonitor, stopDbMonitor, closeMySQLPool } = await import('../server/mysql.js');
  const { createApp, errorHandler } = await import('../server/app.js');

  startDbMonitor();
  let readyCalled = false;
  storage.startInBackground(() => oltStore.init(), () => (readyCalled = true));

  const app = createApp();
  app.use(errorHandler);
  const server = await new Promise<import('http').Server>((r) => {
    const s = app.listen(0, '127.0.0.1', () => r(s));
  });
  const base = `http://127.0.0.1:${(server.address() as any).port}`;

  try {
    await new Promise((r) => setTimeout(r, 400));
    const h = await fetch(`${base}/api/health`);
    assert.equal(h.status, 200);
    const hj: any = await h.json();
    assert.equal(hj.status, 'waiting_database');
    assert.equal(hj.database.ready, false);
    assert.match(hj.database.problem, /menolak koneksi/);
    assert.equal(JSON.stringify(hj).includes('3999'), false, 'detail host/port tidak dibocorkan ke publik');

    const login = await fetch(`${base}/api/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'x' }),
    });
    assert.equal(login.status, 503);
    assert.equal(((await login.json()) as any).code, 'DB_UNAVAILABLE');
    assert.equal(readyCalled, false);
  } finally {
    await new Promise((r) => server.close(r));
    stopDbMonitor();
    await storage.close();
    await closeMySQLPool();
  }
});
