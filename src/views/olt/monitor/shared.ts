import type { OltVendor, OnuAction, OnuStatus } from '../monitorTypes.ts';

/** Konstanta & helper tampilan bersama untuk menu Monitoring OLT. */

export const VENDOR_BADGE: Record<OltVendor, string> = {
  zte: 'bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300',
  zte6: 'bg-indigo-100 text-indigo-700 dark:bg-indigo-900/40 dark:text-indigo-300',
  cdata: 'bg-violet-100 text-violet-700 dark:bg-violet-900/40 dark:text-violet-300',
  vsol: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300',
};
export const VENDOR_SHORT: Record<OltVendor, string> = { zte: 'ZTE C3xx', zte6: 'ZTE C6xx', cdata: 'C-DATA', vsol: 'VSOL' };

export const STATUS_STYLE: Record<OnuStatus | 'missing', string> = {
  online: 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300',
  offline: 'bg-slate-200 text-slate-700 dark:bg-zinc-700 dark:text-zinc-200',
  los: 'bg-rose-100 text-rose-700 dark:bg-rose-900/40 dark:text-rose-300',
  dyinggasp: 'bg-orange-100 text-orange-700 dark:bg-orange-900/40 dark:text-orange-300',
  authfail: 'bg-fuchsia-100 text-fuchsia-700 dark:bg-fuchsia-900/40 dark:text-fuchsia-300',
  syncing: 'bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-300',
  unknown: 'bg-slate-100 text-slate-500 dark:bg-zinc-800 dark:text-zinc-400',
  missing: 'bg-slate-100 text-slate-500 dark:bg-zinc-800 dark:text-zinc-400 line-through',
};

export const STATUS_LABEL: Record<string, string> = {
  online: 'Online',
  offline: 'Offline',
  los: 'LOS',
  dyinggasp: 'Dying Gasp',
  authfail: 'Auth gagal',
  syncing: 'Sinkronisasi',
  unknown: 'Tidak diketahui',
  missing: 'Hilang',
  new: 'Baru',
};

export const ACTION_TEXT: Record<OnuAction, { label: string; confirm: string; destructive: boolean }> = {
  reboot: {
    label: 'Reboot',
    confirm: 'ONU akan direstart. Internet pelanggan terputus sebentar (± 1–3 menit).',
    destructive: false,
  },
  rename: { label: 'Ubah nama', confirm: '', destructive: false },
  disable: {
    label: 'Nonaktifkan',
    confirm: 'ONU dikunci (lock) di OLT: layanan pelanggan berhenti sampai diaktifkan kembali.',
    destructive: true,
  },
  enable: { label: 'Aktifkan', confirm: 'ONU dibuka kembali (unlock) di OLT.', destructive: false },
  delete: {
    label: 'Hapus ONU',
    confirm: 'ONU dihapus dari konfigurasi OLT (termasuk layanannya). Harus didaftarkan ulang agar bisa dipakai lagi.',
    destructive: true,
  },
};

export const cardCls = 'bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-xl';
export const inputCls =
  'w-full px-3 py-2 text-sm rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-900 dark:text-zinc-100 focus:outline-none focus:ring-2 focus:ring-sky-500';
export const btnCls =
  'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-300 dark:border-zinc-700 text-xs font-semibold text-slate-700 dark:text-zinc-200 hover:bg-slate-100 dark:hover:bg-zinc-800 disabled:opacity-60';
export const btnPrimaryCls =
  'inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-semibold disabled:opacity-60';
export const selectCls =
  'px-2 py-1.5 text-xs rounded-lg border border-slate-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-slate-700 dark:text-zinc-200';

export function fmtUptime(sec: number | null | undefined): string {
  if (sec === null || sec === undefined) return '-';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return d > 0 ? `${d}h ${h}j ${m}m` : `${h}j ${m}m`;
}

/** Durasi ringkas: "3h 4j", "5j 12m", "8m", "<1m". */
export function fmtDur(sec: number): string {
  if (sec < 60) return '<1m';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return d > 0 ? `${d}h ${h}j` : h > 0 ? `${h}j ${m}m` : `${m}m`;
}

/**
 * Uptime ONU (lama online sejak terakhir terhubung). Sumber:
 *  - pemantauan: awal sesi online yang tercatat (st.onlineSince),
 *  - OLT: waktu ONU terakhir menyala (o.upSince, ZTE C3xx zxGponOnuSysUpTime).
 * Keduanya batas bawah "terhubung sejak" → dipakai yang lebih baru (mis. ONU reboot singkat yang lolos dari
 * polling tetap terlihat dari OLT; terputus tanpa reboot tetap terlihat dari pemantauan).
 * `exact: false` = tidak ada keduanya, ONU sudah online sejak sebelum dipantau → minimal sejak pertama terlihat.
 */
export function onuUptime(
  o: { status: string; upSince?: string | null },
  st: { onlineSince?: string | null; firstSeen: string | null } | undefined,
  now = Date.now()
): { sec: number; exact: boolean; since: string; source: 'olt' | 'pantau' | 'pertama' } | null {
  if (o.status !== 'online') return null;
  const ts = (v?: string | null) => (v ? Date.parse(v) : NaN);
  const cands: Array<{ t: number; since: string; source: 'olt' | 'pantau' }> = [];
  if (!Number.isNaN(ts(o.upSince))) cands.push({ t: ts(o.upSince), since: o.upSince!, source: 'olt' });
  if (!Number.isNaN(ts(st?.onlineSince))) cands.push({ t: ts(st!.onlineSince), since: st!.onlineSince!, source: 'pantau' });
  const best = cands.sort((a, b) => b.t - a.t)[0];
  if (best) return { sec: Math.max(0, Math.floor((now - best.t) / 1000)), exact: true, since: best.since, source: best.source };
  const t = ts(st?.firstSeen);
  if (Number.isNaN(t)) return null;
  return { sec: Math.max(0, Math.floor((now - t) / 1000)), exact: false, since: st!.firstSeen!, source: 'pertama' };
}

/** Teks uptime ONU: "3h 4j" atau "≥ 3h 4j" (online sejak sebelum dipantau). */
export const fmtOnuUptime = (u: ReturnType<typeof onuUptime>) => (u ? `${u.exact ? '' : '≥ '}${fmtDur(u.sec)}` : '-');

export function fmtTime(iso?: string | null): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleTimeString('id-ID', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function fmtDateTime(iso?: string | null): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('id-ID', { day: '2-digit', month: 'short', year: '2-digit', hour: '2-digit', minute: '2-digit' });
}

/** "5 menit lalu", "3 jam lalu", "2 hari lalu". */
export function fmtAgo(iso?: string | null): string {
  if (!iso) return '-';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '-';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return 'baru saja';
  if (s < 3600) return `${Math.floor(s / 60)} menit lalu`;
  if (s < 86400) return `${Math.floor(s / 3600)} jam lalu`;
  return `${Math.floor(s / 86400)} hari lalu`;
}

export function fmtBps(bps: number | null | undefined): string {
  if (bps === null || bps === undefined) return '-';
  const u = ['bps', 'Kbps', 'Mbps', 'Gbps', 'Tbps'];
  let v = bps;
  let i = 0;
  while (v >= 1000 && i < u.length - 1) {
    v /= 1000;
    i++;
  }
  return `${v >= 100 || i === 0 ? v.toFixed(0) : v.toFixed(1)} ${u[i]}`;
}

export function rxClass(rx: number | null, weak: number, critical: number): string {
  if (rx === null) return 'text-slate-400 dark:text-zinc-500';
  if (rx < critical) return 'text-rose-600 dark:text-rose-400 font-bold';
  if (rx < weak) return 'text-amber-600 dark:text-amber-400 font-semibold';
  if (rx > -8) return 'text-amber-600 dark:text-amber-400 font-semibold';
  return 'text-emerald-600 dark:text-emerald-400';
}

export const csvCell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  // Cegah formula injection saat dibuka di Excel.
  const safe = /^[=+\-@]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s) ? `'${s}` : s;
  return `"${safe.replace(/"/g, '""')}"`;
};

export function downloadCsv(filename: string, head: string[], rows: unknown[][]) {
  const lines = [head, ...rows].map((r) => r.map(csvCell).join(','));
  const blob = new Blob(['\ufeff' + lines.join('\r\n')], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export const ponSortKey = (p: string) => p.replace(/\d+/g, (d) => d.padStart(5, '0'));

export const safeName = (s: string) => (s || 'olt').replace(/[^\w.-]+/g, '_');
