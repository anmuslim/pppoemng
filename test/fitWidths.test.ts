import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fitWidths, type Col, type Measure } from '../src/views/olt/monitor/DataTable.tsx';

// Pengukur tiruan: 7px per huruf, 8px bila mono, 10px bila tebal.
const m: Measure = (t, s = {}) => t.length * (s.bold ? 10 : s.mono ? 8 : 7);
type R = { name: string; sn: string };
const rows: R[] = [
  { name: 'ani', sn: 'ZTEG00000001' },
  { name: 'PELANGGAN_DENGAN_NAMA_SANGAT_PANJANG', sn: 'X' },
];

test('lebar bawaan mengikuti isi terpanjang + padding; judul jadi batas bawah', () => {
  const cols: Col<R>[] = [
    { id: 'sn', label: 'Serial', width: 150, fit: (r, mm) => mm(r.sn, { mono: true }) },
    { id: 'name', label: 'Nama', width: 200, sort: (r) => r.name, fit: (r, mm) => mm(r.name, { bold: true }) },
    { id: 'pad', label: 'Judul kolom sangat panjang', width: 50, fit: () => 5 },
    { id: 'act', label: '', width: 90 },
  ];
  const w = fitWidths(cols, rows, m);
  assert.equal(w.sn, 12 * 8 + 24 + 4 + 2); // sel pertama dapat pl-4
  assert.equal(w.name, 36 * 10 + 24 + 2);
  assert.equal(w.pad, Math.ceil(26 * 10 + 6 + 24 + 2)); // judul lebih lebar dari isi
  assert.equal(w.act, undefined, 'kolom tanpa fit memakai width');
});

test('dibatasi maxWidth / minWidth; tanpa data tidak ada lebar otomatis', () => {
  const cols: Col<R>[] = [
    { id: 'name', label: '', width: 200, maxWidth: 300, fit: (r, mm) => mm(r.name, { bold: true }) },
    { id: 'sn', label: '', width: 100, minWidth: 200, fit: () => 10 },
  ];
  const w = fitWidths(cols, rows, m);
  assert.equal(w.name, 300);
  assert.equal(w.sn, 200);
  assert.deepEqual(fitWidths(cols, [], m), {});
});
