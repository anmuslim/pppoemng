import nodeTest, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'net';
import type http from 'http';
import { WebSocket } from 'ws';
import { mysqlEnabled, skipReason, useTestDatabase, resetTestDatabase, dropTestDatabase, queryTestDatabase } from './helpers/testDb.js';

/** Modul Aktivasi OLT: API data, hak akses, enkripsi password, dan terminal WebSocket. */

const test = (name: string, fn: () => Promise<void>) => nodeTest(name, { skip: skipReason }, fn);
const dbName = useTestDatabase('olt');
Object.assign(process.env, {
  NODE_ENV: 'test',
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
  if (!mysqlEnabled) return;
  await resetTestDatabase(dbName);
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
  await oltStore.init();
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
  if (!mysqlEnabled) return;
  terminal.close();
  await new Promise((r) => server.close(r));
  await new Promise((r) => telnet.close(r));
  await oltStore.flush();
  await storage.close();
  await dropTestDatabase(dbName);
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

  const disk = JSON.stringify(await queryTestDatabase(dbName, "SELECT v FROM olt_data WHERE k = 'oltConfigs'"));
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

  // Sesi Live Terminal Generator ikut direkam (sumber 'generator'); kredensial auto-login tidak direkam.
  const ticket = (await call('POST', '/api/olt/terminal/unlock', { username: 'teknisi1', password: 'Teknisi12345' }, techToken)).json.data
    .ticket;
  const h = { Authorization: `Bearer ${techToken}`, 'X-Terminal-Ticket': ticket };
  let item: any;
  const until = Date.now() + 5000;
  while (Date.now() < until && !item) {
    const r = (await (await fetch(`${base}/api/olt/terminal/sessions?source=generator`, { headers: h })).json()) as any;
    item = r.data.items.find((x: any) => x.oltId === 'OLT-TEST' && x.endedAt);
    if (!item) await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(item, 'sesi generator tercatat');
  assert.equal(item.source, 'generator');
  const det = (await (await fetch(`${base}/api/olt/terminal/sessions/${item.id}`, { headers: h })).json()) as any;
  assert.ok(det.data.transcript.includes('Username:'), det.data.transcript);
  assert.ok(det.data.transcript.includes('>> show gpon onu state'), 'perintah yang dikirim ikut terekam');
  assert.ok(!det.data.transcript.includes('RahasiaOLT!'), 'password auto-login tidak terekam');
});

test('buka kunci Terminal Telnet: wajib login aplikasi akun sendiri; tiket bukan token login', async () => {
  const wrong = await call('POST', '/api/olt/terminal/unlock', { username: 'teknisi1', password: 'salah' }, techToken);
  assert.equal(wrong.status, 400, 'password salah -> 400 (bukan 401 yang membuat klien logout)');
  const other = await call('POST', '/api/olt/terminal/unlock', { username: 'admin', password: 'AdminPass123' }, techToken);
  assert.equal(other.status, 400, 'tidak boleh memakai login akun lain');
  const ok = await call('POST', '/api/olt/terminal/unlock', { username: 'Teknisi1', password: 'Teknisi12345' }, techToken);
  assert.equal(ok.status, 200, JSON.stringify(ok.json));
  assert.ok(ok.json.data.ticket);
  assert.equal((await call('GET', '/api/olt/data', undefined, ok.json.data.ticket)).status, 401);
});

test('terminal WS interaktif: tanpa tiket ditolak (4003); dengan tiket Telnet penuh (echo, NAWS, CR LF)', async () => {
  const denied = await openWs();
  const deniedClose = new Promise<number>((r) => denied.ws.once('close', (code) => r(code)));
  denied.ws.send(JSON.stringify({ type: 'auth', token: techToken, mode: 'interactive', ticket: 'palsu' }));
  assert.equal(await deniedClose, 4003);

  // OLT palsu yang bernegosiasi seperti OLT sungguhan: WILL ECHO, WILL SGA, DO NAWS.
  const got: number[] = [];
  const fake = net.createServer((sock) => {
    sock.on('error', () => undefined);
    sock.write(Buffer.from([255, 251, 1, 255, 251, 3, 255, 253, 31]));
    sock.write('Username:');
    sock.on('data', (d) => got.push(...d));
  });
  await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
  const fakePort = (fake.address() as any).port;
  try {
    const ticket = (await call('POST', '/api/olt/terminal/unlock', { username: 'teknisi1', password: 'Teknisi12345' }, techToken)).json
      .data.ticket;
    const { ws, waitFor } = await openWs();
    ws.send(JSON.stringify({ type: 'auth', token: techToken, mode: 'interactive', ticket }));
    await waitFor((m) => m.type === 'auth_ok');
    ws.send(JSON.stringify({ type: 'connect', oltId: 'OLT-TEST', protocol: 'telnet', port: fakePort, cols: 120, rows: 40 }));
    await waitFor((m) => m.type === 'connection_status' && m.connected === true);
    await waitFor((m) => m.type === 'echo' && m.remote === true);
    const data = await waitFor((m) => m.type === 'data' && String(m.data).includes('Username:'));
    assert.ok(!String(data.data).includes('\xff'), 'byte negosiasi Telnet tidak bocor ke layar');

    ws.send(JSON.stringify({ type: 'input', data: 'admin\r' }));
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !Buffer.from(got).includes(Buffer.from('admin\r\n'))) await new Promise((r) => setTimeout(r, 30));
    const buf = Buffer.from(got);
    assert.ok(buf.includes(Buffer.from([255, 253, 1])), 'membalas DO ECHO');
    assert.ok(buf.includes(Buffer.from([255, 253, 3])), 'membalas DO SGA');
    assert.ok(buf.includes(Buffer.from([255, 250, 31, 0, 120, 0, 40, 255, 240])), 'mengirim ukuran jendela 120x40');
    assert.ok(buf.includes(Buffer.from('admin\r\n')), 'Enter dikirim sebagai CR LF');
    ws.close();

    // Log sesi: tercatat siapa/OLT mana, dan isi layar tersimpan.
    const headers = (t: string, tk: string) => ({ Authorization: `Bearer ${t}`, 'X-Terminal-Ticket': tk });
    assert.equal((await call('GET', '/api/olt/terminal/sessions', undefined, techToken)).status, 403, 'tanpa tiket ditolak');
    let item: any;
    const until = Date.now() + 5000;
    while (Date.now() < until) {
      const r = await fetch(`${base}/api/olt/terminal/sessions?source=terminal`, { headers: headers(techToken, ticket) });
      item = ((await r.json()) as any).data.items.find((x: any) => x.oltId === 'OLT-TEST' && x.endedAt);
      if (item) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(item, 'sesi tercatat & ditutup');
    assert.equal(item.username, 'teknisi1');
    assert.equal(item.connected, true);
    assert.equal(item.port, fakePort);
    assert.equal(item.source, 'terminal');
    const det = (await (await fetch(`${base}/api/olt/terminal/sessions/${item.id}`, { headers: headers(techToken, ticket) })).json()) as any;
    assert.ok(det.data.transcript.includes('Username:'), det.data.transcript);
    assert.ok(det.data.transcript.includes('TELNET TERHUBUNG'), 'pesan status ikut terekam');

    // Admin (Pengaturan OLT) melihat sesi pengguna lain; pengguna tanpa hak itu hanya miliknya.
    const adminTicket = (await call('POST', '/api/olt/terminal/unlock', { username: 'admin', password: 'AdminPass123' }, adminToken)).json
      .data.ticket;
    const adminList = (await (await fetch(`${base}/api/olt/terminal/sessions`, { headers: headers(adminToken, adminTicket) })).json()) as any;
    assert.equal(adminList.data.canSeeAll, true);
    assert.ok(adminList.data.items.some((x: any) => x.id === item.id));
    const techList = (await (await fetch(`${base}/api/olt/terminal/sessions`, { headers: headers(techToken, ticket) })).json()) as any;
    assert.equal(techList.data.canSeeAll, false);
    assert.ok(techList.data.items.every((x: any) => x.username === 'teknisi1'));
  } finally {
    await new Promise((r) => fake.close(r));
  }
});

test('test-connection hanya untuk OLT terdaftar', async () => {
  const ok = await call('GET', `/api/olt/test-connection?olt=OLT-TEST&port=${telnetPort}`, undefined, techToken);
  assert.equal(ok.status, 200);
  assert.equal(ok.json.data.reachable, true);
  const nf = await call('GET', `/api/olt/test-connection?olt=NOPE&port=23`, undefined, techToken);
  assert.equal(nf.status, 404);
});

test('perubahan langsung di MySQL (phpMyAdmin) langsung tampil; password teks asli dienkripsi otomatis', async () => {
  const rows = await queryTestDatabase(dbName, "SELECT v FROM olt_data WHERE k = 'oltConfigs'");
  const cfgs = JSON.parse(rows[0].v);
  cfgs['OLT-PMA'] = { code: 'OLT-PMA - 10.9.9.9', username: 'pma', password: 'PlainPass1', subtabs: {} };
  await queryTestDatabase(dbName, "UPDATE olt_data SET v = ? WHERE k = 'oltConfigs'", [JSON.stringify(cfgs)]);

  const r = await call('GET', '/api/olt/data', undefined, adminToken);
  assert.equal(r.status, 200);
  assert.equal(r.json.data.oltConfigs['OLT-PMA'].password, 'PlainPass1');
  const stored = await queryTestDatabase(dbName, "SELECT v FROM olt_data WHERE k = 'oltConfigs'");
  assert.ok(!stored[0].v.includes('PlainPass1'), 'password teks asli dienkripsi saat dibaca');

  // Isi rusak -> pesan jelas; menyimpan dari aplikasi memperbaikinya.
  await queryTestDatabase(dbName, "UPDATE olt_data SET v = '{rusak' WHERE k = 'templates'");
  const bad = await call('GET', '/api/olt/data', undefined, adminToken);
  assert.equal(bad.status, 500);
  assert.match(bad.json.error, /olt_data\.templates/);
  const fixed = await call('PUT', '/api/olt/data', { templates: r.json.data.templates }, adminToken);
  assert.equal(fixed.status, 200, JSON.stringify(fixed.json));
  assert.equal((await call('GET', '/api/olt/data', undefined, adminToken)).status, 200);
});

test('status database: superadmin melihat koneksi & tabel, tanpa password; pengguna lain ditolak', async () => {
  const r = await call('GET', '/api/system/database', undefined, adminToken);
  assert.equal(r.status, 200, JSON.stringify(r.json));
  assert.equal(r.json.data.connected, true);
  assert.equal(r.json.data.server.database, dbName);
  const olt = r.json.data.tables.find((t: any) => t.name === 'olt_data');
  assert.equal(olt.exists, true);
  assert.equal(olt.rows, 4);
  assert.equal(JSON.stringify(r.json).includes(process.env.DB_PASSWORD || '\u0000'), false, 'password DB tidak dikirim');
  assert.equal((await call('GET', '/api/system/database', undefined, techToken)).status, 403);
  assert.equal((await call('GET', '/api/system/database')).status, 401);
});
