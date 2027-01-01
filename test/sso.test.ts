import nodeTest, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'http';
import jwt from 'jsonwebtoken';
import { mysqlEnabled, skipReason, useTestDatabase, resetTestDatabase, dropTestDatabase, queryTestDatabase } from './helpers/testDb.js';

const test = (name: string, fn: () => Promise<void>) => nodeTest(name, { skip: skipReason }, fn);
const dbName = useTestDatabase('sso');
Object.assign(process.env, {
  NODE_ENV: 'test',
  JWT_SECRET: 'j'.repeat(48),
  ENCRYPTION_KEY: 'e'.repeat(48),
  ADMIN_PASSWORD: 'AdminPass123',
  LOGIN_MAX_FAILURES_PER_IP: '4',
  LOG_LEVEL: 'error',
  GAMAN_SSO_EXCHANGE_TOKEN: 'x'.repeat(40),
  GAMAN_MENU_TOKEN: 'm'.repeat(40),
  SSO_JWT_EXPIRES_IN: '8h',
});

let base = '';
let server: http.Server;
let whusnet: http.Server;
let storage: any;
let guard: any;
let config: any;
let adminToken = '';
/** kode -> jawaban Whusnet tiruan; `session` = ID sesi Whusnet */
const people = new Map<string, any>();
let lastAuth = '';

const code = (c: string) => c.repeat(64);
async function call(method: string, url: string, body?: unknown, token?: string) {
  const res = await fetch(`${base}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
}
const ticketFor = async (c: string) => (await call('POST', '/api/auth/sso', { code: code(c) })).json.linkTicket;
/** Masuk lewat SSO termasuk memasukkan password GAMAN, seperti user yang baru login di Whusnet. */
const signIn = async (c: string, username: string, password: string) => {
  const r = await call('POST', '/api/auth/sso/link', { linkTicket: await ticketFor(c), username, password });
  assert.equal(r.status, 200, JSON.stringify(r.json));
  return r.json.token as string;
};
const menus = async (id: string, token = 'm'.repeat(40), session = 'sesi-laptop') => {
  const res = await fetch(`${base}/api/auth/sso/menus/${id}`, { headers: { Authorization: `Bearer ${token}`, 'X-Whusnet-Session': session } });
  return { status: res.status, json: (await res.json().catch(() => ({}))) as any };
};

before(async () => {
  if (!mysqlEnabled) return;
  await resetTestDatabase(dbName);
  whusnet = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      lastAuth = req.headers.authorization || '';
      const user = people.get(JSON.parse(raw).code);
      res.writeHead(user ? 200 : 401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(user ? { user: { id: user.id, name: user.name }, session: user.session } : { message: 'x' }));
    });
  });
  await new Promise<void>((r) => whusnet.listen(0, '127.0.0.1', r));

  config = (await import('../server/config.js')).config;
  config.sso.whusnetInternalUrl = `http://127.0.0.1:${(whusnet.address() as any).port}`;
  storage = (await import('../server/storage.js')).storage;
  guard = (await import('../server/rateLimit.js')).loginGuard;
  const { createApp, errorHandler } = await import('../server/app.js');
  await storage.init();
  const app = createApp();
  app.use(errorHandler);
  await new Promise<void>((r) => (server = app.listen(0, '127.0.0.1', r)));
  base = `http://127.0.0.1:${(server.address() as any).port}`;

  adminToken = (await call('POST', '/api/auth/login', { username: 'admin', password: 'AdminPass123' })).json.token;
  for (const username of ['budi', 'sari']) {
    const r = await call('POST', '/api/users', { username, name: username, role: 'operator', password: 'Rahasia123', allowedMenus: ['secrets', 'olt_settings'] }, adminToken);
    assert.ok(r.status < 300, JSON.stringify(r.json));
  }
  people.set(code('a'), { id: '17', name: 'Budi', session: 'sesi-laptop' });
  people.set(code('b'), { id: '18', name: 'Orang Lain', session: 'sesi-lain' });
});

after(async () => {
  if (!mysqlEnabled) return;
  server.close();
  server.closeAllConnections();
  whusnet.close();
  whusnet.closeAllConnections();
  await storage.close();
  await dropTestDatabase(dbName);
});

test('Kode ditolak Whusnet atau bentuknya salah: 401 tanpa token', async () => {
  for (const c of [code('z'), 'pendek', undefined]) {
    const r = await call('POST', '/api/auth/sso', { code: c });
    assert.equal(r.status, 401);
    assert.equal(r.json.token, undefined);
  }
});

test('Belum terhubung: 409 dengan tiket yang tidak bisa dipakai sebagai login', async () => {
  const r = await call('POST', '/api/auth/sso', { code: code('a') });
  assert.equal(r.status, 409);
  assert.equal(r.json.token, undefined);
  assert.equal(lastAuth, `Bearer ${'x'.repeat(40)}`);
  assert.equal((await call('GET', '/api/auth/me', undefined, r.json.linkTicket)).status, 401);
  // Sebaliknya, token login biasa bukan tiket penghubung.
  assert.equal((await call('POST', '/api/auth/sso/link', { linkTicket: adminToken, username: 'budi', password: 'Rahasia123' })).status, 410);
});

test('Password salah saat menghubungkan ikut dihitung loginGuard', async () => {
  const linkTicket = await ticketFor('a');
  for (let i = 0; i < 4; i++) {
    assert.equal((await call('POST', '/api/auth/sso/link', { linkTicket, username: 'budi', password: 'salah' })).status, 401);
  }
  assert.equal((await call('POST', '/api/auth/sso/link', { linkTicket, username: 'budi', password: 'Rahasia123' })).status, 429);
  for (const ip of ['127.0.0.1', '::ffff:127.0.0.1']) guard.success(ip, 'budi');
});

test('Sesudah password dimasukkan, sesi Whusnet yang sama masuk otomatis dengan umur sesi SSO', async () => {
  const link = await call('POST', '/api/auth/sso/link', { linkTicket: await ticketFor('a'), username: 'budi', password: 'Rahasia123' });
  assert.equal(link.status, 200, JSON.stringify(link.json));
  assert.equal((await queryTestDatabase(dbName, "SELECT ssoId FROM users WHERE username = 'budi'"))[0].ssoId, '17');

  const again = await call('POST', '/api/auth/sso', { code: code('a') });
  assert.equal(again.status, 200);
  assert.equal(again.json.user.username, 'budi');
  const d = jwt.decode(again.json.token) as jwt.JwtPayload;
  assert.equal(d.exp! - d.iat!, 8 * 3600);
  assert.equal((await call('GET', '/api/auth/me', undefined, again.json.token)).status, 200);
});

test('Hubungan yang sudah ada tidak pernah ditimpa', async () => {
  const other = await call('POST', '/api/auth/sso/link', { linkTicket: await ticketFor('b'), username: 'budi', password: 'Rahasia123' });
  assert.equal(other.status, 409);
  // Tiket milik user 17 yang masih berlaku tidak bisa dipakai untuk akun kedua.
  const { generateSsoLinkTicket } = await import('../server/auth.js');
  const second = await call('POST', '/api/auth/sso/link', { linkTicket: generateSsoLinkTicket('17', 'sesi-laptop'), username: 'sari', password: 'Rahasia123' });
  assert.equal(second.status, 409);
  assert.ok(!storage.getUser('sari').ssoId);
});

test('Daftar menu: butuh token, mengikuti hak akses GAMAN', async () => {
  assert.equal((await menus('17', 'salah')).status, 401);
  assert.deepEqual((await menus('17')).json, { success: true, linked: true, menus: ['secrets'] });
  assert.deepEqual((await menus('999')).json, { success: true, linked: false, menus: [] });
  // Sesi yang belum memasukkan password (atau tidak disebut) tidak mendapat daftar menu.
  for (const s of ['sesi-belum', '']) assert.deepEqual((await menus('17', undefined, s)).json, { success: true, linked: true, menus: [] });

  await storage.updateUser(storage.getUser('admin').id, { ssoId: '1' });
  people.set(code('d'), { id: '1', name: 'Admin', session: 'sesi-admin' });
  await signIn('d', 'admin', 'AdminPass123');
  const admin = (await menus('1', undefined, 'sesi-admin')).json.menus;
  assert.ok(admin.includes('database') && !admin.includes('olt_settings'));

  const saved = config.sso.menuToken;
  config.sso.menuToken = '';
  assert.equal((await menus('17', '')).status, 401);
  config.sso.menuToken = saved;
});

test('Akun GAMAN nonaktif ditolak dan tidak punya menu', async () => {
  const id = storage.getUser('budi').id;
  await storage.updateUser(id, { status: 'suspended' });
  assert.equal((await call('POST', '/api/auth/sso', { code: code('a') })).status, 403);
  assert.deepEqual((await menus('17')).json.menus, []);
  await storage.updateUser(id, { status: 'active' });
});

test('Ganti password mempertahankan sesi SSO; putus hubungan mematikannya, login biasa tetap jalan', async () => {
  const sso = (await call('POST', '/api/auth/sso', { code: code('a') })).json.token;
  const changed = await call('POST', '/api/auth/change-password', { currentPassword: 'Rahasia123', newPassword: 'Rahasia456' }, sso);
  const d = jwt.decode(changed.json.token) as jwt.JwtPayload;
  assert.equal(d.sso, '17');
  const direct = (await call('POST', '/api/auth/login', { username: 'budi', password: 'Rahasia456' })).json.token;

  const id = storage.getUser('budi').id;
  assert.equal((await call('DELETE', `/api/users/${id}/sso`, undefined, direct)).status, 403);
  assert.equal((await call('DELETE', `/api/users/${id}/sso`, undefined, adminToken)).status, 200);
  assert.equal((await call('GET', '/api/auth/me', undefined, changed.json.token)).status, 401);
  assert.equal((await call('GET', '/api/auth/me', undefined, direct)).status, 200);
});

const whusnetLogout = (session: unknown, token = 'm'.repeat(40)) => call('POST', '/api/auth/sso/logout', { session }, token);
const me = async (token: string) => (await call('GET', '/api/auth/me', undefined, token)).status;

test('Logout Whusnet mematikan sesi GAMAN dari sesi itu saja', async () => {
  await storage.updateUser(storage.getUser('budi').id, { ssoId: '17' });
  people.set(code('h'), { id: '17', name: 'Budi', session: 'sesi-hp' });
  people.set(code('n'), { id: '17', name: 'Budi', session: 'sesi-baru' });
  const laptop = await signIn('a', 'budi', 'Rahasia456');
  const hp = await signIn('h', 'budi', 'Rahasia456');
  const direct = (await call('POST', '/api/auth/login', { username: 'budi', password: 'Rahasia456' })).json.token;

  assert.equal((await whusnetLogout('sesi-laptop', 'salah')).status, 401);
  assert.equal((await whusnetLogout(undefined)).status, 400);
  assert.equal(await me(laptop), 200);

  assert.equal((await whusnetLogout('sesi-laptop')).status, 200);
  assert.equal(await me(laptop), 401);
  assert.equal(await me(hp), 200);
  assert.equal(await me(direct), 200);

  // Kode yang terbit sebelum logout tetapi baru ditukar sesudahnya tidak menghidupkan sesi lagi.
  const late = await call('POST', '/api/auth/sso', { code: code('a') });
  assert.equal(await me(late.json.token), 401);
  assert.equal(late.status, 409);

  // Login ulang di Whusnet = sesi baru: password GAMAN diminta lagi walau akun sudah terhubung.
  const relogin = await call('POST', '/api/auth/sso', { code: code('n') });
  assert.equal(relogin.status, 409);
  assert.equal(relogin.json.code, 'SSO_PASSWORD_REQUIRED');
  assert.equal(relogin.json.token, undefined);
  const link = (username: string, password: string) => call('POST', '/api/auth/sso/link', { linkTicket: relogin.json.linkTicket, username, password });
  assert.equal((await link('budi', 'salah')).status, 401);
  assert.equal((await link('sari', 'Rahasia123')).status, 409); // akun GAMAN orang lain
  assert.equal((await call('POST', '/api/auth/sso', { code: code('n') })).status, 409);
  assert.deepEqual((await menus('17', undefined, 'sesi-baru')).json.menus, []);

  assert.equal((await link('budi', 'Rahasia456')).status, 200);
  assert.deepEqual((await menus('17', undefined, 'sesi-baru')).json.menus, ['secrets']);
  assert.equal((await call('POST', '/api/auth/sso', { code: code('n') })).status, 200);
});

test('Password direset superadmin: sesi Whusnet yang sudah dikonfirmasi harus memasukkan password baru', async () => {
  const user = storage.getUser('budi');
  const { hashPassword } = await import('../server/crypto.js');
  assert.equal((await call('POST', '/api/auth/sso', { code: code('n') })).status, 200);
  await storage.updateUser(user.id, { passwordHash: await hashPassword('Direset123') });
  assert.equal((await call('POST', '/api/auth/sso', { code: code('n') })).status, 409);
  await storage.updateUser(user.id, { passwordHash: user.passwordHash });
});

test('Konfirmasi password berlaku sepanjang umur sesi SSO, lalu diminta lagi', async () => {
  people.set(code('k'), { id: '17', name: 'Budi', session: 'sesi-tua' });
  await signIn('k', 'budi', 'Rahasia456');
  const realNow = Date.now;
  Date.now = () => realNow() + 8 * 3600_000 + 1000;
  try {
    assert.equal((await call('POST', '/api/auth/sso', { code: code('k') })).status, 409);
  } finally {
    Date.now = realNow;
  }
});

test('Sesudah logout, tiket hubungkan akun tidak bisa dipakai', async () => {
  const linkTicket = await ticketFor('b');
  await whusnetLogout('sesi-lain');
  assert.equal((await call('POST', '/api/auth/sso/link', { linkTicket, username: 'sari', password: 'Rahasia123' })).status, 410);
});

test('Ganti password tidak melepas token dari sesi Whusnet', async () => {
  people.set(code('p'), { id: '17', name: 'Budi', session: 'sesi-ganti' });
  const token = await signIn('p', 'budi', 'Rahasia456');
  const changed = (await call('POST', '/api/auth/change-password', { currentPassword: 'Rahasia456', newPassword: 'Rahasia789' }, token)).json.token;
  assert.equal(await me(changed), 200);
  // User baru saja membuktikan password-nya; memuat ulang halaman tidak menanyakannya lagi.
  assert.equal((await call('POST', '/api/auth/sso', { code: code('p') })).status, 200);
  await whusnetLogout('sesi-ganti');
  assert.equal(await me(changed), 401);
});

test('Token SSO tanpa ID sesi dan jawaban Whusnet tanpa ID sesi ditolak', async () => {
  const user = storage.getUser('budi');
  const { generateToken } = await import('../server/auth.js');
  const { sid, exp, iat, ...claims } = jwt.decode(generateToken(user, 'x')) as jwt.JwtPayload;
  assert.equal(await me(jwt.sign(claims, config.jwtSecret, { expiresIn: '1h' })), 401);

  people.set(code('t'), { id: '17', name: 'Budi' });
  assert.equal((await call('POST', '/api/auth/sso', { code: code('t') })).status, 502);
});

test('Logout Whusnet menutup terminal OLT yang sedang terbuka', async () => {
  people.set(code('w'), { id: '1', name: 'Admin', session: 'sesi-terminal' });
  people.set(code('v'), { id: '1', name: 'Admin', session: 'sesi-terminal-lain' });
  const { attachOltTerminal } = await import('../server/olt/terminal.js');
  const terminal = attachOltTerminal(server);
  const open = async (c: string) => {
    const token = await signIn(c, 'admin', 'AdminPass123');
    const ws = new WebSocket(`${base.replace('http', 'ws')}/ws/olt-terminal`);
    const closed = new Promise<number>((r) => ws.addEventListener('close', (e) => r(e.code)));
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'auth', token })));
      ws.addEventListener('message', (e) => (JSON.parse(String(e.data)).type === 'auth_ok' ? resolve() : reject(new Error(String(e.data)))), { once: true });
    });
    return { ws, closed };
  };
  const mine = await open('w');
  const other = await open('v');
  await whusnetLogout('sesi-terminal');
  assert.equal(await mine.closed, 4001);
  assert.equal(other.ws.readyState, WebSocket.OPEN);
  other.ws.close();
  await other.closed;
  terminal.close();
});

test('Pencabutan bertahan setelah GAMAN dimulai ulang dan dibersihkan saat kedaluwarsa', async () => {
  await storage.revokeSsoSession('sesi-lama', Date.now() - 1000);
  people.set(code('r'), { id: '17', name: 'Budi', session: 'sesi-restart' });
  await signIn('r', 'budi', 'Rahasia789');
  await storage.__resetForTests();
  await storage.init();
  assert.equal(storage.isSsoSessionRevoked('sesi-laptop'), true);
  assert.equal(storage.isSsoSessionRevoked('sesi-lama'), false);
  // Konfirmasi password juga bertahan: GAMAN yang dimulai ulang tidak menanyai semua orang lagi.
  assert.equal((await call('POST', '/api/auth/sso', { code: code('r') })).status, 200);
  assert.equal((await queryTestDatabase(dbName, "SELECT COUNT(*) AS n FROM sso_revoked_sessions WHERE sid = 'sesi-lama'"))[0].n, 0);
});

test('Whusnet mati: 502, bukan sesi habis', async () => {
  const saved = config.sso.whusnetInternalUrl;
  config.sso.whusnetInternalUrl = 'http://127.0.0.1:1';
  assert.equal((await call('POST', '/api/auth/sso', { code: code('a') })).status, 502);
  config.sso.whusnetInternalUrl = saved;
});
