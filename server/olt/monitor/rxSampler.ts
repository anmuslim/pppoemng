/* ------------------------------------------------------------------ *
 *  Penyaring sampel riwayat redaman ("simpan hanya bila berubah").
 *
 *  Tiap siklus sampel, per ONU diputuskan titik mana yang perlu disimpan:
 *   - nilai pertama / ONU online lagi setelah offline  → simpan;
 *   - Rx, Tx atau Rx di OLT berubah ≥ deltaDb dari titik tersimpan terakhir → simpan.
 *     Nilai siklus sebelumnya ikut disimpan ("titik tahan") agar perubahan tampak
 *     tajam di grafik, bukan landai sepanjang jam-jam tanpa sampel;
 *   - sudah heartbeatMs sejak titik tersimpan terakhir → simpan (bukti masih terbaca);
 *   - ONU offline / hilang → titik tahan + penanda jeda (semua nilai null) agar garis putus.
 *  Murni (tanpa DB) supaya bisa diuji dan dipakai ulang untuk migrasi data lama.
 * ------------------------------------------------------------------ */

export interface RxValues {
  rx: number | null;
  tx: number | null;
  oltRx: number | null;
}

export interface RxPoint extends RxValues {
  /** Waktu (ms epoch). */
  t: number;
}

export interface RxTrack {
  /** Titik tersimpan terakhir (null = belum ada). */
  last: RxPoint | null;
  /** Nilai terbaca pada siklus sebelumnya (null = offline / tidak diketahui). */
  prev: RxPoint | null;
}

export interface RxSamplerOpts {
  deltaDb: number;
  heartbeatMs: number;
}

export const isGap = (p: RxValues) => p.rx === null && p.tx === null && p.oltRx === null;

function changed(a: RxValues, b: RxValues, delta: number): boolean {
  for (const k of ['rx', 'tx', 'oltRx'] as const) {
    const x = a[k];
    const y = b[k];
    if ((x === null) !== (y === null)) return true;
    // Toleransi kecil agar pembulatan 0,01 dB tidak menggeser ambang.
    if (x !== null && y !== null && Math.abs(x - y) >= delta - 1e-9) return true;
  }
  return false;
}

/**
 * Satu siklus untuk satu ONU. `cur` = nilai terbaca (null bila ONU offline / tanpa nilai).
 * Mengembalikan jejak baru dan titik yang harus disimpan (urut waktu).
 */
export function stepRx(
  track: RxTrack | undefined,
  cur: RxValues | null,
  t: number,
  opts: RxSamplerOpts
): { track: RxTrack; out: RxPoint[] } {
  const last = track?.last ?? null;
  const prev = track?.prev ?? null;
  const out: RxPoint[] = [];
  const hold = () => {
    if (prev && last && prev.t > last.t) out.push(prev);
  };

  if (!cur) {
    if (last && !isGap(last)) {
      hold();
      out.push({ t, rx: null, tx: null, oltRx: null });
    }
    return { track: { last: out.length ? out[out.length - 1] : last, prev: null }, out };
  }

  const p: RxPoint = { t, rx: cur.rx, tx: cur.tx, oltRx: cur.oltRx };
  if (!last || isGap(last)) out.push(p);
  else if (changed(last, p, opts.deltaDb)) {
    hold();
    out.push(p);
  } else if (t - last.t >= opts.heartbeatMs) out.push(p);
  return { track: { last: out.length ? p : last, prev: p }, out };
}

/**
 * Padatkan deret sampel lama (urut waktu, satu ONU) dengan aturan yang sama.
 * Jarak antar sampel > gapMs dianggap ONU sempat offline.
 */
export function compactSeries(points: RxPoint[], opts: RxSamplerOpts & { gapMs: number; sampleMs: number }): RxPoint[] {
  let track: RxTrack | undefined;
  const out: RxPoint[] = [];
  let prevT = -Infinity;
  for (const p of points) {
    if (p.t - prevT > opts.gapMs && Number.isFinite(prevT)) {
      const r = stepRx(track, null, prevT + opts.sampleMs, opts);
      track = r.track;
      out.push(...r.out);
    }
    const v = p.rx === null && p.oltRx === null ? null : p;
    const r = stepRx(track, v, p.t, opts);
    track = r.track;
    out.push(...r.out);
    prevT = p.t;
  }
  // Nilai terakhir selalu disimpan agar ujung grafik tetap sesuai data lama.
  if (track?.prev && track.last && track.prev.t > track.last.t) out.push(track.prev);
  return out;
}

/** dBm → bilangan bulat ×100 (SMALLINT). */
export const toCenti = (v: number | null): number | null =>
  v === null || !Number.isFinite(v) ? null : Math.max(-32768, Math.min(32767, Math.round(v * 100)));
export const fromCenti = (v: unknown): number | null =>
  v === null || v === undefined || v === '' ? null : Number(v) / 100;
