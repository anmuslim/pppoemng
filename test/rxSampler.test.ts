import { test } from 'node:test';
import assert from 'node:assert/strict';
import { compactSeries, stepRx, toCenti, fromCenti, type RxPoint, type RxTrack } from '../server/olt/monitor/rxSampler.ts';

const MIN = 60_000;
const opts = { deltaDb: 0.5, heartbeatMs: 180 * MIN };
const v = (rx: number | null, tx: number | null = 2, oltRx: number | null = null) => ({ rx, tx, oltRx });

/** Jalankan beberapa siklus (tiap 30 menit) untuk satu ONU; null = offline. */
function run(values: Array<ReturnType<typeof v> | null>) {
  let tr: RxTrack | undefined;
  const out: RxPoint[] = [];
  values.forEach((cur, i) => {
    const r = stepRx(tr, cur, i * 30 * MIN, opts);
    tr = r.track;
    out.push(...r.out);
  });
  return out.map((p) => ({ m: p.t / MIN, rx: p.rx }));
}

test('nilai stabil: simpan pertama lalu hanya tiap heartbeat', () => {
  const out = run(Array.from({ length: 13 }, (_, i) => v(-20 + (i % 2) * 0.2)));
  assert.deepEqual(
    out.map((p) => p.m),
    [0, 180, 360]
  );
});

test('perubahan >= 0.5 dB: titik tahan (siklus sebelumnya) + nilai baru', () => {
  const out = run([v(-20), v(-20.1), v(-20.2), v(-24), v(-24.1)]);
  assert.deepEqual(out, [
    { m: 0, rx: -20 },
    { m: 60, rx: -20.2 },
    { m: 90, rx: -24 },
  ]);
});

test('perubahan langsung pada siklus berikutnya tidak menggandakan titik', () => {
  const out = run([v(-20), v(-21), v(-22)]);
  assert.deepEqual(
    out.map((p) => p.m),
    [0, 30, 60]
  );
});

test('ONU offline: titik tahan + penanda jeda, lalu online lagi langsung disimpan', () => {
  const out = run([v(-20), v(-20), v(-20), null, null, v(-20)]);
  assert.deepEqual(out, [
    { m: 0, rx: -20 },
    { m: 60, rx: -20 },
    { m: 90, rx: null },
    { m: 150, rx: -20 },
  ]);
});

test('Rx di OLT dan Tx juga dipantau; muncul/hilangnya nilai dihitung perubahan', () => {
  let tr: RxTrack | undefined;
  const seq = [v(-20, 2, -25), v(-20, 2, -25.6), v(-20, 2, null), v(-20, 1.2, null)];
  const kept = seq.map((cur, i) => {
    const r = stepRx(tr, cur, i * 30 * MIN, opts);
    tr = r.track;
    return r.out.length;
  });
  assert.deepEqual(kept, [1, 1, 1, 1]);
});

test('compactSeries: data lama 30 menit dipadatkan, jeda panjang diberi penanda', () => {
  const pts: RxPoint[] = [];
  for (let i = 0; i < 48; i++) pts.push({ t: i * 30 * MIN, rx: -19.5, tx: 2.1, oltRx: null });
  // ONU mati 3 jam lalu kembali dengan redaman lebih buruk.
  for (let i = 54; i < 60; i++) pts.push({ t: i * 30 * MIN, rx: -23, tx: 2.1, oltRx: null });
  const out = compactSeries(pts, { ...opts, gapMs: 75 * MIN, sampleMs: 30 * MIN });
  assert.ok(out.length < 15, `terlalu banyak titik: ${out.length}`);
  const gap = out.find((p) => p.rx === null);
  assert.equal(gap?.t, 47 * 30 * MIN + 30 * MIN);
  assert.equal(out[out.length - 1].t, 59 * 30 * MIN, 'nilai terakhir tetap ada');
  assert.equal(out.find((p) => p.t === 54 * 30 * MIN)?.rx, -23);
  const ts = out.map((p) => p.t);
  assert.deepEqual(ts, [...ts].sort((a, b) => a - b), 'urut waktu');
  assert.equal(new Set(ts).size, ts.length, 'tanpa waktu ganda');
});

test('konversi dBm×100', () => {
  assert.equal(toCenti(-23.456), -2346);
  assert.equal(toCenti(null), null);
  assert.equal(toCenti(NaN), null);
  assert.equal(fromCenti(-2346), -23.46);
  assert.equal(fromCenti(null), null);
});
