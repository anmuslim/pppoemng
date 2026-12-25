import { test } from 'node:test';
import assert from 'node:assert/strict';
import { oltLevel, allowedOnuActions, canOnuAction } from '../server/olt/monitor/access.js';
import { parseOltAccessJson } from '../server/storage.js';
import type { AuthPayload } from '../server/auth.js';

const user = (p: Partial<AuthPayload>): AuthPayload => ({
  userId: 'u1',
  username: 'u1',
  name: 'U1',
  role: 'operator',
  allowedMenus: ['olt_monitor'],
  oltAccess: null,
  ...p,
});

test('oltLevel: superadmin & Pengaturan OLT selalu write di semua OLT', () => {
  assert.equal(oltLevel(user({ role: 'superadmin', allowedMenus: [] }), 'x'), 'write');
  const restricted = { mode: 'selected' as const, level: 'read' as const, devices: {} };
  assert.equal(oltLevel(user({ allowedMenus: ['olt_settings'], oltAccess: restricted }), 'x'), 'write');
});

test('oltLevel: tanpa menu Monitoring OLT = none', () => {
  assert.equal(oltLevel(user({ allowedMenus: ['dashboard'] }), 'x'), 'none');
  assert.equal(oltLevel(undefined, 'x'), 'none');
});

test('oltLevel: bawaan (null) = semua OLT, hanya lihat', () => {
  assert.equal(oltLevel(user({}), 'apa-saja'), 'read');
});

test('oltLevel: mode all memakai satu level', () => {
  assert.equal(oltLevel(user({ oltAccess: { mode: 'all', level: 'write', devices: {} } }), 'x'), 'write');
  assert.equal(oltLevel(user({ oltAccess: { mode: 'all', level: 'read', devices: { x: 'write' } } }), 'x'), 'read');
});

test('oltLevel: mode selected hanya OLT terpilih, level per OLT', () => {
  const a = {
    mode: 'selected' as const,
    level: 'write' as const,
    devices: { a: 'read' as const, b: 'write' as const },
  };
  assert.equal(oltLevel(user({ oltAccess: a }), 'a'), 'read');
  assert.equal(oltLevel(user({ oltAccess: a }), 'b'), 'write');
  assert.equal(oltLevel(user({ oltAccess: a }), 'c'), 'none');
});

test('parseOltAccessJson: aman untuk data rusak / lama', () => {
  assert.equal(parseOltAccessJson(null), null);
  assert.equal(parseOltAccessJson(''), null);
  assert.equal(parseOltAccessJson('{rusak'), null);
  assert.deepEqual(parseOltAccessJson('{"mode":"selected","devices":{"a":"write","b":"admin"}}'), {
    mode: 'selected',
    level: 'read',
    devices: { a: 'write', b: 'read' },
  });
});

test('level reboot: hanya reboot ONU; write semua aksi; read tanpa aksi', () => {
  const a = { mode: 'selected' as const, level: 'read' as const, devices: { a: 'reboot' as const } };
  assert.equal(oltLevel(user({ oltAccess: a }), 'a'), 'reboot');
  assert.deepEqual(allowedOnuActions('reboot'), ['reboot']);
  assert.equal(canOnuAction('reboot', 'reboot'), true);
  for (const x of ['rename', 'disable', 'enable', 'delete'] as const) assert.equal(canOnuAction('reboot', x), false);
  assert.deepEqual(allowedOnuActions('write'), ['reboot', 'rename', 'disable', 'enable', 'delete']);
  assert.deepEqual(allowedOnuActions('read'), []);
  assert.deepEqual(allowedOnuActions('none'), []);
});

test('parseOltAccessJson: level reboot tersimpan', () => {
  assert.deepEqual(parseOltAccessJson('{"mode":"all","level":"reboot"}'), { mode: 'all', level: 'reboot', devices: {} });
  assert.deepEqual(parseOltAccessJson('{"mode":"selected","devices":{"a":"reboot"}}')?.devices, { a: 'reboot' });
});
