import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fmtDur, fmtOnuUptime, onuUptime } from '../src/views/olt/monitor/shared.ts';

const NOW = Date.parse('2026-12-25T12:00:00Z');

test('fmtDur: ringkas per satuan', () => {
  assert.equal(fmtDur(30), '<1m');
  assert.equal(fmtDur(8 * 60), '8m');
  assert.equal(fmtDur(5 * 3600 + 12 * 60), '5j 12m');
  assert.equal(fmtDur(3 * 86400 + 4 * 3600 + 59 * 60), '3h 4j');
});

test('onuUptime: dari onlineSince (pasti) atau firstSeen (minimal); offline = null', () => {
  const st = { onlineSince: '2026-12-25T09:30:00Z', firstSeen: '2026-12-20T00:00:00Z' };
  assert.deepEqual(onuUptime({ status: 'online' }, st, NOW), { sec: 9000, exact: true, since: st.onlineSince, source: 'pantau' });
  assert.equal(fmtOnuUptime(onuUptime({ status: 'online' }, st, NOW)), '2j 30m');
  const lama = { onlineSince: null, firstSeen: '2026-12-22T12:00:00Z' };
  assert.equal(fmtOnuUptime(onuUptime({ status: 'online' }, lama, NOW)), '≥ 3h 0j');
  assert.equal(onuUptime({ status: 'los' }, st, NOW), null);
  assert.equal(onuUptime({ status: 'online' }, undefined, NOW), null);
  assert.equal(fmtOnuUptime(null), '-');
});

test('onuUptime: uptime dari OLT dipakai bila lebih baru dari catatan pemantauan (dan sebaliknya)', () => {
  const st = { onlineSince: '2026-12-25T09:30:00Z', firstSeen: '2026-12-20T00:00:00Z' };
  // ONU reboot singkat jam 11:00 yang lolos dari polling: OLT lebih baru.
  assert.deepEqual(onuUptime({ status: 'online', upSince: '2026-12-25T11:00:00Z' }, st, NOW), {
    sec: 3600, exact: true, since: '2026-12-25T11:00:00Z', source: 'olt',
  });
  // Terputus tanpa reboot jam 09:30: ONU sudah menyala sejak 3 hari lalu, pemantauan lebih baru.
  assert.equal(onuUptime({ status: 'online', upSince: '2026-12-22T00:00:00Z' }, st, NOW)?.source, 'pantau');
  // Belum ada catatan pemantauan, tapi OLT melapor: pasti (tanpa ≥).
  const u = onuUptime({ status: 'online', upSince: '2026-12-24T12:00:00Z' }, { onlineSince: null, firstSeen: '2026-12-20T00:00:00Z' }, NOW);
  assert.equal(fmtOnuUptime(u), '1h 0j');
});
