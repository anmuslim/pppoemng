import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import net from 'net';
import path from 'path';
import type http from 'http';
import { WebSocket } from 'ws';

/** Modul Aktivasi OLT: API data, hak akses, enkripsi password, dan terminal WebSocket. */

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pppoe-olt-test-'));
Object.assign(process.env, {
  NODE_ENV: 'test',
  DATA_DIR: tmp,
  DB_TYPE: 'json',
  JWT_SECRET: 'j'.repeat(48),
  ENCRYPTION_KEY: 'e'.repeat(48),
  ADMIN_PASSWORD: 'AdminPass123',
  ENABLE_DEMO: 'false',
  LOG_LEVEL: 'error',
});

let base = '';
let wsBase = '';
let server: http.Server;
let telnet: net.Server;
let telnetPort = 0;
const telnetReceived: string[] = [];
let storage: any;
let oltStore: any;
let terminal: { close: () => void };
let adminToken = '';
let techToken = '';

async function call(method: string, url: string, body?: unknown, token?: string) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json: any = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

before(async () => {
  // Server "OLT" palsu: menampilkan prompt login lalu menyimpan semua input.
  telnet = net.createServer((sock) => {
    sock.on('error', () => undefined);
    sock.write('Username:');
    sock.on('data', (d) => telnetReceived.push(d.toString('latin1')));
  });
  await new Promise<void>((r) => telnet.listen(0, '127.0.0.1', r));
  telnetPort = (telnet.address() as any).port;

  storage = (await import('../server/storage.js')).storage;
  oltStore = (await import('../server/olt/store.js')).oltStore;
  const { attachOltTerminal } = await import('../server/olt/terminal.js');
  const { createApp, errorHandler } = await import('../server/app.js');
  await storage.init();
  await oltStore.init('json');
  const app = createApp();
  app.use(errorHandler);
  await new Promise<void>((r) => (server = app.listen(0, '127.0.0.1', r)));
  terminal = attachOltTerminal(server);
  const port = (server.address() as any).port;
  base = `http://127.0.0.1:${port}`;
  wsBase = `ws://127.0.0.1:${port}/ws/olt-terminal`;

  adminToken = (await call('POST', '/api/auth/login', { username: 'admin', password: 'AdminPass123' })).json.token;
  assert.ok(adminToken);
  const created = await call(
    'POST',
    '/api/users',
    { username: 'teknisi1', name: 'Teknisi', password: 'Teknisi12345', role: 'technician', allowedMenus: ['olt'] },
    adminToken
  );
  assert.equal(created.status, 201, JSON.stringify(created.json));
  techToken = (await call('POST', '/api/auth/login', { username: 'teknisi1', password: 'Teknisi12345' })).json.token;
  assert.ok(techToken);
});

after(async () => {
  terminal.close();
  await new Promise((r) => server.close(r));
  await new Promise((r) => telnet.close(r));
  await oltStore.flush();
  await storage.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('data bawaan OLT dimuat; tanpa login ditolak', async () => {
  assert.equal((await call('GET', '/api/olt/data')).status, 401);
  const r = await call('GET', '/api/olt/data', undefined, adminToken);
  assert.equal(r.status, 200);
  assert.ok(Object.keys(r.json.data.oltConfigs).length > 0);
  assert.ok(Object.keys(r.json.data.templates).length > 0);
  assert.equal(r.json.data.canEdit, true);
});

test('simpan OLT: password terenkripsi di disk, disembunyikan dari pengguna tanpa hak pengaturan', async () => {
  const cur = (await call('GET', '/api/olt/data', undefined, adminToken)).json.data;
  const oltConfigs = {
    ...cur.oltConfigs,
    'OLT-TEST': {
      code: `OLT-TEST - 127.0.0.1`,
      username: 'oltuser',
      password: 'RahasiaOLT!',
      subtabs: { AREA1: { vlan: 100, ppp_prefix: 'T1', ip_olt: '127.0.0.1', vlanProfile: 'P100', speedProfile: '', template: 'STANDAR' } },
    },
  };
  const saved = await call('PUT', '/api/olt/data', { oltConfigs }, adminToken);
  assert.equal(saved.status, 200, JSON.stringify(saved.json));
  assert.equal(saved.json.data.oltConfigs['OLT-TEST'].password, 'RahasiaOLT!');

  const disk = fs.readFileSync(path.join(tmp, 'olt.json'), 'utf-8');
  assert.ok(!disk.includes('RahasiaOLT!'), 'password tidak boleh tersimpan sebagai teks asli');
  assert.ok(disk.includes('v2:'));

  const tech = await call('GET', '/api/olt/data', undefined, techToken);
  assert.equal(tech.status, 200);
  assert.equal(tech.json.data.oltConfigs['OLT-TEST'].password, '');
  assert.equal(tech.json.data.oltConfigs['OLT-TEST'].hasPassword, true);
  assert.equal(tech.json.data.canEdit, false);

  // Teknisi (hanya menu 'olt') tidak boleh mengubah pengaturan.
  assert.equal((await call('PUT', '/api/olt/data', { speedProfiles: ['X'] }, techToken)).status, 403);
  assert.equal((await call('POST', '/api/olt/seed', {}, techToken)).status, 403);

  // Password yang tidak dikirim dipertahankan.
  const again = (await call('GET', '/api/olt/data', undefined, adminToken)).json.data;
  delete again.oltConfigs['OLT-TEST'].password;
  again.oltConfigs['OLT-TEST'].username = 'oltuser2';
  await call('PUT', '/api/olt/data', { oltConfigs: again.oltConfigs }, adminToken);
  assert.equal(oltStore.getOlt('OLT-TEST').password, 'RahasiaOLT!');
  assert.equal(oltStore.getOlt('OLT-TEST').username, 'oltuser2');

  const audit = storage.getAuditLogs().find((l: any) => l.targetType === 'OLT');
  assert.ok(audit, 'perubahan OLT tercatat di audit log');
});

test('validasi input OLT', async () => {
  const bad = await call('PUT', '/api/olt/data', { oltConfigs: { X: { code: 'X - 1.1.1.1', subtabs: { A: { vlan: 99999 } } } } }, adminToken);
  assert.equal(bad.status, 400);
  const proto = await call('PUT', '/api/olt/data', { templates: JSON.parse('{"__proto__":"x"}') }, adminToken);
  assert.notEqual(proto.status, 500);
});

test('pengguna tanpa menu OLT tidak bisa mengakses modul OLT', async () => {
  await call('POST', '/api/users', { username: 'op2', name: 'Op', password: 'Operator12345', role: 'operator', allowedMenus: ['dashboard'] }, adminToken);
  const t = (await call('POST', '/api/auth/login', { username: 'op2', password: 'Operator12345' })).json.token;
  assert.equal((await call('GET', '/api/olt/data', undefined, t)).status, 403);
});

function openWs(): Promise<{ ws: WebSocket; messages: any[]; waitFor: (pred: (m: any) => boolean, ms?: number) => Promise<any> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsBase);
    const messages: any[] = [];
    const waiters: Array<{ pred: (m: any) => boolean; res: (m: any) => void }> = [];
    ws.on('message', (raw) => {
      const m = JSON.parse(raw.toString());
      messages.push(m);
      for (const w of [...waiters]) {
        if (w.pred(m)) {
          waiters.splice(waiters.indexOf(w), 1);
          w.res(m);
        }
      }
    });
    const waitFor = (pred: (m: any) => boolean, ms = 3000) =>
      new Promise<any>((res, rej) => {
        const found = messages.find(pred);
        if (found) return res(found);
        const t = setTimeout(() => rej(new Error('timeout menunggu pesan WS: ' + JSON.stringify(messages))), ms);
        waiters.push({ pred, res: (m) => (clearTimeout(t), res(m)) });
      });
    ws.once('open', () => resolve({ ws, messages, waitFor }));
    ws.once('error', reject);
  });
}

test('terminal WS: token wajib', async () => {
  const { ws, waitFor } = await openWs();
  const closed = new Promise<number>((r) => ws.once('close', (code) => r(code)));
  ws.send(JSON.stringify({ type: 'connect', oltId: 'OLT-TEST', protocol: 'telnet', port: telnetPort }));
  await waitFor((m) => m.type === 'error');
  assert.equal(await closed, 4001);
});

test('terminal WS: hanya OLT terdaftar, host diambil dari server; auto-login memakai kredensial tersimpan', async () => {
  const { ws, waitFor } = await openWs();
  ws.send(JSON.stringify({ type: 'auth', token: techToken }));
  await waitFor((m) => m.type === 'auth_ok');

  ws.send(JSON.stringify({ type: 'connect', oltId: 'TIDAK-ADA', protocol: 'telnet', port: telnetPort, ip: '8.8.8.8' }));
  await waitFor((m) => m.type === 'connection_status' && m.error === 'OLT tidak ditemukan');

  ws.send(JSON.stringify({ type: 'connect', oltId: 'OLT-TEST', protocol: 'telnet', port: telnetPort }));
  await waitFor((m) => m.type === 'connection_status' && m.connected === true);
  await waitFor((m) => m.type === 'data' && String(m.data).includes('Username:'));
  await waitFor((m) => m.type === 'state' && m.data === 'USERNAME');

  ws.send(JSON.stringify({ type: 'autologin' }));
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !telnetReceived.join('').includes('RahasiaOLT!')) {
    await new Promise((r) => setTimeout(r, 50));
  }
  const all = telnetReceived.join('');
  assert.ok(all.includes('oltuser2\r'), all);
  assert.ok(all.includes('RahasiaOLT!\r'), all);

  ws.send(JSON.stringify({ type: 'input', data: 'show gpon onu state\r' }));
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(telnetReceived.join('').includes('show gpon onu state'));

  const log = storage.getAuditLogs().find((l: any) => l.action === 'CONNECT' && l.targetName === 'OLT-TEST');
  assert.ok(log, 'koneksi terminal tercatat di audit log');
  ws.close();
});

test('test-connection hanya untuk OLT terdaftar', async () => {
  const ok = await call('GET', `/api/olt/test-connection?olt=OLT-TEST&port=${telnetPort}`, undefined, techToken);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.data.reachable, true);
  const nf = await call('GET', `/api/olt/test-connection?olt=NOPE&port=23`, undefined, techToken);
  assert.equal(nf.status, 404);
});
