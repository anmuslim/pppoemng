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
  assert.deepEqual(onuUptime('online', st, NOW), { sec: 9000, exact: true, since: st.onlineSince });
  assert.equal(fmtOnuUptime(onuUptime('online', st, NOW)), '2j 30m');
  const lama = { onlineSince: null, firstSeen: '2026-12-22T12:00:00Z' };
  assert.equal(fmtOnuUptime(onuUptime('online', lama, NOW)), '≥ 3h 0j');
  assert.equal(onuUptime('los', st, NOW), null);
  assert.equal(onuUptime('online', undefined, NOW), null);
  assert.equal(fmtOnuUptime(null), '-');
});
