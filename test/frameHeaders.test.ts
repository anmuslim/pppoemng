import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import type http from 'http';

Object.assign(process.env, {
  NODE_ENV: 'test',
  JWT_SECRET: 'j'.repeat(48),
  ENCRYPTION_KEY: 'e'.repeat(48),
  LOG_LEVEL: 'error',
  WHUSNET_PUBLIC_ORIGIN: '',
});

let server: http.Server;
let base = '';
let cfg: typeof import('../server/config.js');

before(async () => {
  cfg = await import('../server/config.js');
  const { createApp } = await import('../server/app.js');
  await new Promise<void>((r) => (server = createApp().listen(0, '127.0.0.1', r)));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});

after(() => {
  server.close();
  server.closeAllConnections();
});

test('Tanpa WHUSNET_PUBLIC_ORIGIN semua iframe ditolak', async () => {
  cfg.config.whusnetPublicOrigin = null;
  const res = await fetch(`${base}/api/health`);
  assert.equal(res.headers.get('x-frame-options'), 'DENY');
  assert.equal(res.headers.get('content-security-policy'), null);
});

test('Dengan WHUSNET_PUBLIC_ORIGIN hanya origin itu yang boleh membingkai', async () => {
  cfg.config.whusnetPublicOrigin = 'https://ops.example.com';
  const res = await fetch(`${base}/api/health`);
  assert.equal(res.headers.get('content-security-policy'), 'frame-ancestors https://ops.example.com');
  assert.equal(res.headers.get('x-frame-options'), null);
});

test('Origin dinormalkan; nilai tidak valid tidak membuka iframe', () => {
  assert.equal(cfg.parseFrameOrigin(' https://ops.example.com/login '), 'https://ops.example.com');
  assert.equal(cfg.parseFrameOrigin('http://localhost:8000'), 'http://localhost:8000');
  for (const bad of [undefined, '', '*', 'https://*.example.com', 'ops.example.com', 'javascript:alert(1)']) {
    assert.equal(cfg.parseFrameOrigin(bad), null, String(bad));
  }
});
