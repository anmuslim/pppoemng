import { test } from 'node:test';
import assert from 'node:assert/strict';
import { orderColumns, moveColumn } from '../src/views/olt/monitor/DataTable.tsx';

type C = { id: string; fixed?: boolean };
const mk = (ids: string[]): C[] => ids.map((id) => ({ id, fixed: id === 'act' }));
const ids = (cs: C[]) => cs.map((c) => c.id);
// Urutan bawaan tabel ONU (oltRx hanya ada di ZTE C6xx / C-Data).
const onu = mk(['pos', 'name', 'rx', 'oltRx', 'status', 'serial', 'lastonline', 'type', 'act']);
const onuNoOlt = mk(['pos', 'name', 'rx', 'status', 'serial', 'lastonline', 'type', 'act']);

test('tanpa urutan tersimpan = urutan bawaan', () => {
  assert.deepEqual(ids(orderColumns(onu, null)), ids(onu));
});

test('seret kolom: sisi kiri/kanan, kolom fixed tidak ikut, kembali ke bawaan = null', () => {
  const o = orderColumns(onu, null);
  const a = moveColumn(onu, o, 'type', 'name', 'before')!;
  assert.deepEqual(a, ['pos', 'type', 'name', 'rx', 'oltRx', 'status', 'serial', 'lastonline']);
  const b = moveColumn(onu, o, 'pos', 'type', 'after')!;
  assert.deepEqual(b, ['name', 'rx', 'oltRx', 'status', 'serial', 'lastonline', 'type', 'pos']);
  assert.equal(moveColumn(onu, o, 'act', 'pos', 'before'), undefined, 'Aksi tidak bisa dipindah');
  assert.equal(moveColumn(onu, o, 'pos', 'act', 'before'), undefined, 'tidak bisa dijatuhkan ke Aksi');
  const back = orderColumns(onu, a);
  assert.equal(moveColumn(onu, back, 'type', 'lastonline', 'after'), null, 'kembali ke bawaan');
  assert.deepEqual(ids(orderColumns(onu, a)).at(-1), 'act', 'Aksi tetap di ujung');
});

test('kolom kondisional: tersimpan tanpa oltRx lalu OLT C6xx -> oltRx disisipkan setelah Redaman', () => {
  const saved = ['type', 'pos', 'name', 'rx', 'status', 'serial', 'lastonline'];
  assert.deepEqual(ids(orderColumns(onu, saved)), [
    'type',
    'pos',
    'name',
    'rx',
    'oltRx',
    'status',
    'serial',
    'lastonline',
    'act',
  ]);
  // Urutan tersimpan berisi oltRx tetapi OLT ini tidak punya kolomnya: diabaikan.
  const withOlt = ['oltRx', 'type', 'pos', 'name', 'rx', 'status', 'serial', 'lastonline'];
  assert.deepEqual(ids(orderColumns(onuNoOlt, withOlt)), [
    'type',
    'pos',
    'name',
    'rx',
    'status',
    'serial',
    'lastonline',
    'act',
  ]);
});

test('urutan tersimpan rusak (id asing / duplikat) tidak merusak tabel', () => {
  const out = ids(orderColumns(onu, ['zzz', 'rx', 'rx', 'pos']));
  assert.equal(out.length, onu.length);
  assert.equal(new Set(out).size, onu.length);
  assert.ok(out.indexOf('rx') < out.indexOf('pos'), 'urutan tersimpan dipakai');
  assert.equal(out[out.indexOf('rx') + 1], 'oltRx', 'kolom baru tetap di sebelah tetangga bawaannya');
  assert.equal(out.at(-1), 'act');
});
