import React, { useMemo, useRef, useState } from 'react';
import type { OnuHistory } from '../monitorTypes.ts';
import { fmtDateTime } from './shared.ts';

/**
 * Grafik riwayat redaman (dBm) satu ONU: garis Rx ONU (slot kategori 1, biru) dan,
 * bila ada, Rx di sisi OLT (slot 2, oranye). Garis ambang lemah/kritis abu-abu putus-putus
 * berlabel. Crosshair + tooltip saat hover; tabel tersedia lewat tombol "Tabel".
 */

/** Penanda jeda (ONU offline): semua nilai kosong → garis diputus. */
const isGap = (p: { rx: number | null; tx: number | null; oltRx: number | null }) =>
  p.rx === null && p.tx === null && p.oltRx === null;

const W = 640;
const H = 220;
const M = { top: 12, right: 64, bottom: 26, left: 40 };

const SERIES = [
  { key: 'rx' as const, label: 'Rx ONU', cls: 'stroke-[#257de0] dark:stroke-[#338ced]', dot: 'fill-[#257de0] dark:fill-[#338ced]', sw: 'bg-[#257de0] dark:bg-[#338ced]' },
  { key: 'oltRx' as const, label: 'Rx di OLT', cls: 'stroke-[#f47230] dark:stroke-[#e76624]', dot: 'fill-[#f47230] dark:fill-[#e76624]', sw: 'bg-[#f47230] dark:bg-[#e76624]' },
];

export const RxHistoryChart: React.FC<{
  data: OnuHistory['rx'];
  weak: number;
  critical: number;
}> = ({ data, weak, critical }) => {
  const [hover, setHover] = useState<number | null>(null);
  const [showTable, setShowTable] = useState(false);
  const svgRef = useRef<SVGSVGElement>(null);

  const pts = useMemo(() => data.map((d) => ({ ...d, t: Date.parse(d.ts) })).filter((d) => !Number.isNaN(d.t)), [data]);
  const active = SERIES.filter((s) => pts.some((p) => p[s.key] !== null));

  const geo = useMemo(() => {
    if (!pts.length) return null;
    const vals = pts.flatMap((p) => active.map((s) => p[s.key]).filter((v): v is number => v !== null));
    let lo = Math.min(...vals, critical) - 1;
    let hi = Math.max(...vals, weak) + 1;
    lo = Math.floor(lo);
    hi = Math.ceil(hi);
    const t0 = pts[0].t;
    const t1 = pts[pts.length - 1].t === t0 ? t0 + 60_000 : pts[pts.length - 1].t;
    const x = (t: number) => M.left + ((t - t0) / (t1 - t0)) * (W - M.left - M.right);
    const y = (v: number) => M.top + ((hi - v) / (hi - lo)) * (H - M.top - M.bottom);
    const step = hi - lo > 12 ? 4 : 2;
    const ticks: number[] = [];
    for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) ticks.push(v);
    const xt = [0, 0.25, 0.5, 0.75, 1].map((f) => t0 + f * (t1 - t0));
    return { x, y, ticks, xt, lo, hi };
  }, [pts, active, weak, critical]);

  if (!pts.length || !geo) {
    return (
      <div className="text-xs text-slate-500 dark:text-zinc-400 py-8 text-center">
        Belum ada sampel redaman. Redaman dicatat otomatis selama ONU online (saat nilainya berubah, dan tiap
        beberapa jam bila stabil).
      </div>
    );
  }

  const path = (key: 'rx' | 'oltRx') => {
    let d = '';
    let pen = false;
    for (const p of pts) {
      const v = p[key];
      if (v === null) {
        pen = false;
        continue;
      }
      d += `${pen ? 'L' : 'M'}${geo.x(p.t).toFixed(1)},${geo.y(v).toFixed(1)}`;
      pen = true;
    }
    return d;
  };

  const onMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const r = svgRef.current?.getBoundingClientRect();
    if (!r) return;
    const px = ((e.clientX - r.left) / r.width) * W;
    let best = 0;
    let bd = Infinity;
    pts.forEach((p, i) => {
      const dd = Math.abs(geo.x(p.t) - px);
      if (dd < bd) {
        bd = dd;
        best = i;
      }
    });
    setHover(best);
  };

  const hp = hover !== null ? pts[hover] : null;
  const spanDays = (pts[pts.length - 1].t - pts[0].t) / 86400_000;
  const xFmt = (t: number) =>
    new Date(t).toLocaleString('id-ID', spanDays > 2 ? { day: '2-digit', month: 'short' } : { hour: '2-digit', minute: '2-digit' });

  return (
    <div>
      <div className="flex items-center justify-between mb-1">
        <div className="flex items-center gap-3 text-[11px] text-slate-600 dark:text-zinc-300">
          {active.length > 1 &&
            active.map((s) => (
              <span key={s.key} className="inline-flex items-center gap-1">
                <span className={`inline-block w-3 h-0.5 rounded ${s.sw}`} /> {s.label}
              </span>
            ))}
          <span className="text-slate-400 dark:text-zinc-500">{pts.filter((p) => !isGap(p)).length} sampel</span>
        </div>
        <button
          onClick={() => setShowTable((v) => !v)}
          className="text-[11px] font-semibold text-sky-600 dark:text-sky-400 hover:underline"
        >
          {showTable ? 'Grafik' : 'Tabel'}
        </button>
      </div>

      {showTable ? (
        <div className="max-h-56 overflow-auto border border-slate-200 dark:border-zinc-800 rounded-lg">
          <table className="w-full text-[11px]">
            <thead className="sticky top-0 bg-slate-50 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400">
              <tr>
                <th className="text-left px-3 py-1.5 font-semibold">Waktu</th>
                <th className="text-right px-3 py-1.5 font-semibold">Rx ONU</th>
                <th className="text-right px-3 py-1.5 font-semibold">Tx ONU</th>
                <th className="text-right px-3 py-1.5 font-semibold">Rx di OLT</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-zinc-800 tabular-nums text-slate-700 dark:text-zinc-200">
              {[...pts].reverse().map((p) =>
                isGap(p) ? (
                  <tr key={p.ts} className="text-slate-400 dark:text-zinc-500">
                    <td className="px-3 py-1">{fmtDateTime(p.ts)}</td>
                    <td className="px-3 py-1 text-right italic" colSpan={3}>
                      offline / tidak terbaca
                    </td>
                  </tr>
                ) : (
                  <tr key={p.ts}>
                    <td className="px-3 py-1">{fmtDateTime(p.ts)}</td>
                    <td className="px-3 py-1 text-right">{p.rx?.toFixed(2) ?? '-'}</td>
                    <td className="px-3 py-1 text-right">{p.tx?.toFixed(2) ?? '-'}</td>
                    <td className="px-3 py-1 text-right">{p.oltRx?.toFixed(2) ?? '-'}</td>
                  </tr>
                )
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="relative">
          <svg
            ref={svgRef}
            viewBox={`0 0 ${W} ${H}`}
            className="w-full h-auto select-none"
            onMouseMove={onMove}
            onMouseLeave={() => setHover(null)}
            role="img"
            aria-label="Grafik riwayat redaman ONU dalam dBm"
          >
            {/* grid & sumbu */}
            {geo.ticks.map((v) => (
              <g key={v}>
                <line x1={M.left} x2={W - M.right} y1={geo.y(v)} y2={geo.y(v)} className="stroke-slate-100 dark:stroke-zinc-800" strokeWidth={1} />
                <text x={M.left - 6} y={geo.y(v) + 3} textAnchor="end" className="fill-slate-400 dark:fill-zinc-500 text-[10px]">
                  {v}
                </text>
              </g>
            ))}
            {geo.xt.map((t, i) => (
              <text
                key={i}
                x={geo.x(t)}
                y={H - 8}
                textAnchor={i === 0 ? 'start' : i === geo.xt.length - 1 ? 'end' : 'middle'}
                className="fill-slate-400 dark:fill-zinc-500 text-[10px]"
              >
                {xFmt(t)}
              </text>
            ))}
            {/* ambang */}
            {[
              { v: weak, label: `lemah ${weak}` },
              { v: critical, label: `kritis ${critical}` },
            ]
              .filter((r) => r.v >= geo.lo && r.v <= geo.hi)
              .map((r) => (
                <g key={r.label}>
                  <line
                    x1={M.left}
                    x2={W - M.right}
                    y1={geo.y(r.v)}
                    y2={geo.y(r.v)}
                    className="stroke-slate-400 dark:stroke-zinc-500"
                    strokeWidth={1}
                    strokeDasharray="4 4"
                  />
                  <text x={W - M.right + 4} y={geo.y(r.v) + 3} className="fill-slate-500 dark:fill-zinc-400 text-[10px]">
                    {r.label}
                  </text>
                </g>
              ))}
            {/* garis data */}
            {active.map((s) => (
              <path key={s.key} d={path(s.key)} fill="none" className={s.cls} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" />
            ))}
            {pts.length === 1 &&
              active.map((s) =>
                pts[0][s.key] !== null ? (
                  <circle key={s.key} cx={geo.x(pts[0].t)} cy={geo.y(pts[0][s.key]!)} r={4} className={s.dot} />
                ) : null
              )}
            {/* crosshair */}
            {hp && (
              <g>
                <line x1={geo.x(hp.t)} x2={geo.x(hp.t)} y1={M.top} y2={H - M.bottom} className="stroke-slate-300 dark:stroke-zinc-600" strokeWidth={1} />
                {active.map((s) =>
                  hp[s.key] !== null ? (
                    <circle
                      key={s.key}
                      cx={geo.x(hp.t)}
                      cy={geo.y(hp[s.key]!)}
                      r={4}
                      className={`${s.dot} stroke-white dark:stroke-zinc-900`}
                      strokeWidth={2}
                    />
                  ) : null
                )}
              </g>
            )}
          </svg>
          {hp && (
            <div
              className="pointer-events-none absolute top-1 px-2 py-1.5 rounded-md bg-white dark:bg-zinc-800 border border-slate-200 dark:border-zinc-700 shadow text-[11px] text-slate-700 dark:text-zinc-200 tabular-nums"
              style={{
                left: `${(geo.x(hp.t) / W) * 100}%`,
                transform: geo.x(hp.t) > W / 2 ? 'translateX(calc(-100% - 8px))' : 'translateX(8px)',
              }}
            >
              <div className="font-semibold mb-0.5">{fmtDateTime(hp.ts)}</div>
              {isGap(hp) && <div className="italic text-slate-500 dark:text-zinc-400">offline / tidak terbaca</div>}
              {!isGap(hp) && active.map((s) => (
                <div key={s.key} className="flex items-center gap-1.5">
                  <span className={`inline-block w-2 h-2 rounded-full ${s.sw}`} />
                  {s.label}: <b>{hp[s.key] === null ? '-' : `${hp[s.key]!.toFixed(2)} dBm`}</b>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
