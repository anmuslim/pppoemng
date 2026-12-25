import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronsUpDown } from 'lucide-react';

/**
 * Tabel ringan untuk Monitoring OLT:
 *  - klik judul kolom = urutkan (naik → turun → kembali ke urutan awal),
 *  - lebar bawaan kolom ber-`fit` = isi terpanjang (diukur dari data), agar teks tidak terpotong,
 *  - tarik tepi kanan judul kolom = ubah lebar, klik ganda = lebar bawaan,
 *  - seret judul kolom = pindah posisi kolom (bila tabel memakai useColumnOrder), Alt+←/→ dari keyboard.
 * Urutan baris, urutan kolom & lebar kolom diingat per tabel (localStorage).
 */

export type SortDir = 'asc' | 'desc';
export interface SortState {
  col: string;
  dir: SortDir;
}

/** Gaya teks sel untuk pengukuran lebar (sesuaikan dengan kelas Tailwind sel). */
export interface FitStyle {
  /** Ukuran huruf px (bawaan 12 = text-xs). */
  size?: number;
  bold?: boolean;
  mono?: boolean;
}
/** Lebar teks (px) dalam gaya tertentu. */
export type Measure = (text: string, style?: FitStyle) => number;

export interface Col<T> {
  id: string;
  label: React.ReactNode;
  /** Lebar bawaan (px); dipakai bila kolom tanpa `fit` atau data belum ada. */
  width: number;
  minWidth?: number;
  /** Batas lebar otomatis (px). */
  maxWidth?: number;
  /** Lebar isi sel satu baris (tanpa padding sel) → lebar bawaan kolom mengikuti isi terpanjang. */
  fit?: (row: T, measure: Measure) => number;
  align?: 'left' | 'right' | 'center';
  title?: string;
  /** Nilai untuk pengurutan; tanpa ini kolom tidak bisa diurutkan. null/'' selalu di akhir. */
  sort?: (row: T) => string | number | null | undefined;
  /** Kolom tidak bisa dipindah dan tetap di posisi bawaannya (mis. kolom Aksi di ujung kanan). */
  fixed?: boolean;
}

export type DropSide = 'before' | 'after';

/**
 * Susun kolom menurut urutan tersimpan (id kolom). Kolom yang belum ada di urutan tersimpan disisipkan
 * setelah tetangga bawaannya; id tersimpan yang kolomnya tidak ada diabaikan; kolom `fixed` di posisi bawaan.
 */
export function orderColumns<C extends { id: string; fixed?: boolean }>(cols: C[], saved: string[] | null): C[] {
  const def = cols.filter((c) => !c.fixed).map((c) => c.id);
  let ids = def;
  if (saved) {
    const known = new Set(def);
    const result = saved.filter((id, i) => known.has(id) && saved.indexOf(id) === i);
    def.forEach((id, i) => {
      if (result.includes(id)) return;
      const prev = def
        .slice(0, i)
        .reverse()
        .find((x) => result.includes(x));
      result.splice(prev ? result.indexOf(prev) + 1 : 0, 0, id);
    });
    ids = result;
  }
  const byId = new Map(cols.map((c) => [c.id, c]));
  let k = 0;
  return cols.map((c) => (c.fixed ? c : byId.get(ids[k++])!));
}

/** Urutan baru setelah kolom `from` dijatuhkan di sisi `side` kolom `to`; null = sama dengan bawaan. */
export function moveColumn<C extends { id: string; fixed?: boolean }>(
  cols: C[],
  ordered: C[],
  from: string,
  to: string,
  side: DropSide
): string[] | null | undefined {
  const ids = ordered.filter((c) => !c.fixed).map((c) => c.id);
  if (from === to || !ids.includes(from) || !ids.includes(to)) return undefined;
  const next = ids.filter((id) => id !== from);
  next.splice(next.indexOf(to) + (side === 'after' ? 1 : 0), 0, from);
  const def = cols.filter((c) => !c.fixed).map((c) => c.id);
  return next.join() === def.join() ? null : next;
}

/**
 * Urutan kolom yang bisa diatur pengguna (seret judul kolom), diingat per tabel.
 * Kolom baru / kolom yang muncul kondisional (mis. "Rx di OLT") disisipkan di posisi bawaannya,
 * kolom `fixed` selalu di posisi bawaannya. Isi <tbody> harus dirender mengikuti `cols` hasil hook ini.
 */
export function useColumnOrder<T>(tableKey: string, cols: Col<T>[]) {
  const storeKey = `pppoe_colorder_${tableKey}`;
  const [saved, setSaved] = useState<string[] | null>(() => {
    const v = load<unknown>(storeKey, null);
    return Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : null;
  });
  useEffect(() => save(storeKey, saved), [storeKey, saved]);

  const ordered = useMemo(() => orderColumns(cols, saved), [cols, saved]);

  const move = (from: string, to: string, side: DropSide) => {
    const next = moveColumn(cols, ordered, from, to, side);
    if (next !== undefined) setSaved(next);
  };

  return { cols: ordered, move, reset: () => setSaved(null), changed: saved !== null };
}

const load = <V,>(key: string, fallback: V): V => {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as V) : fallback;
  } catch {
    return fallback;
  }
};
const save = (key: string, v: unknown) => {
  try {
    if (v === null) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(v));
  } catch {
    /* abaikan */
  }
};

const collator = new Intl.Collator('id', { numeric: true, sensitivity: 'base' });

/** Urutkan baris menurut kolom yang diklik. Pengurutan stabil; nilai kosong selalu di bawah. */
export function useSortedRows<T>(rows: T[], cols: Col<T>[], tableKey: string, initial: SortState | null = null) {
  const storeKey = `pppoe_sort_${tableKey}`;
  const [sort, setSort] = useState<SortState | null>(() => load<SortState | null>(storeKey, initial));
  useEffect(() => save(storeKey, sort), [storeKey, sort]);

  const getter = sort ? cols.find((c) => c.id === sort.col)?.sort : undefined;
  const sorted = useMemo(() => {
    if (!sort || !getter) return rows;
    const m = sort.dir === 'asc' ? 1 : -1;
    return rows
      .map((r, i) => ({ r, i, v: getter(r) }))
      .sort((a, b) => {
        const an = a.v === null || a.v === undefined || a.v === '' || (typeof a.v === 'number' && Number.isNaN(a.v));
        const bn = b.v === null || b.v === undefined || b.v === '' || (typeof b.v === 'number' && Number.isNaN(b.v));
        if (an || bn) return an && bn ? a.i - b.i : an ? 1 : -1;
        const c =
          typeof a.v === 'number' && typeof b.v === 'number' ? a.v - b.v : collator.compare(String(a.v), String(b.v));
        return c * m || a.i - b.i;
      })
      .map((x) => x.r);
  }, [rows, sort, getter]);

  const toggle = (col: string) =>
    setSort((s) => (!s || s.col !== col ? { col, dir: 'asc' } : s.dir === 'asc' ? { col, dir: 'desc' } : initial));

  return { sorted, sort, toggle, set: setSort };
}

/** true bila lebar layar < 640px (breakpoint `sm` Tailwind); ikut berubah saat layar diputar/diubah. */
export function useIsMobile(): boolean {
  const q = '(max-width: 639.98px)';
  const [m, setM] = useState(() => typeof window !== 'undefined' && !!window.matchMedia?.(q).matches);
  useEffect(() => {
    const mq = window.matchMedia?.(q);
    if (!mq) return;
    const on = () => setM(mq.matches);
    on();
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return m;
}

interface DataTableProps<T> {
  tableKey: string;
  cols: Col<T>[];
  sort?: SortState | null;
  onSort?: (col: string) => void;
  /** Isi <tbody>. */
  children: React.ReactNode;
  /** Tinggi maksimum area gulir (judul kolom menempel di atas). */
  maxHeight?: string;
  /** Aktifkan pindah kolom (seret judul kolom): biasanya `useColumnOrder(...).move`. */
  onMoveCol?: (from: string, to: string, side: DropSide) => void;
  /**
   * Baris untuk mengukur lebar otomatis kolom ber-`fit` (biasanya semua baris, bukan hanya halaman/filter aktif,
   * agar lebar tidak melompat saat mencari atau berpindah halaman).
   */
  fitRows?: T[];
}

/* ---------------- Pengukur lebar teks (canvas, hasil di-cache) ---------------- */

let measureCtx: CanvasRenderingContext2D | null = null;
const fontFamilies = { sans: '', mono: '' };
const measureCache = new Map<string, number>();

function readFamilies() {
  if (typeof document === 'undefined') return;
  const probe = document.createElement('span');
  probe.style.position = 'absolute';
  probe.style.visibility = 'hidden';
  document.body.appendChild(probe);
  fontFamilies.sans = getComputedStyle(probe).fontFamily || 'sans-serif';
  probe.className = 'font-mono';
  fontFamilies.mono = getComputedStyle(probe).fontFamily || 'monospace';
  probe.remove();
}

/** Lebar teks dalam px; 0 bila tidak ada DOM (mis. saat test). */
export const measureText: Measure = (text, style = {}) => {
  if (!text) return 0;
  if (!measureCtx) {
    if (typeof document === 'undefined') return 0;
    measureCtx = document.createElement('canvas').getContext('2d');
    if (!measureCtx) return 0;
    readFamilies();
  }
  const font = `${style.bold ? 600 : 400} ${style.size ?? 12}px ${style.mono ? fontFamilies.mono : fontFamilies.sans}`;
  const k = `${font}|${text}`;
  let w = measureCache.get(k);
  if (w === undefined) {
    measureCtx.font = font;
    w = measureCtx.measureText(text).width;
    if (measureCache.size > 20000) measureCache.clear();
    measureCache.set(k, w);
  }
  return w;
};

/** Padding horizontal sel (px-3) + tambahan sel pertama (first:pl-4). */
const CELL_PAD = 24;
const FIRST_PAD = 4;

/** Lebar otomatis per kolom: maks(judul, isi terpanjang) + padding, dibatasi minWidth..maxWidth. */
export function fitWidths<T>(cols: Col<T>[], rows: T[] | undefined, measure: Measure = measureText): Record<string, number> {
  const out: Record<string, number> = {};
  if (!rows?.length) return out;
  cols.forEach((c, i) => {
    if (!c.fit) return;
    let content = 0;
    for (const r of rows) content = Math.max(content, c.fit(r, measure));
    if (!content) return;
    const pad = CELL_PAD + (i === 0 ? FIRST_PAD : 0);
    // Judul: teks tebal + ikon urut (12px + jarak 4px) + pegangan ubah lebar.
    const head = typeof c.label === 'string' ? measure(c.label, { bold: true }) + (c.sort ? 16 : 0) + 6 : 0;
    const w = Math.ceil(Math.max(content, head) + pad + 2);
    out[c.id] = Math.min(c.maxWidth ?? 640, Math.max(c.minWidth ?? 48, w));
  });
  return out;
}

export function DataTable<T>({ tableKey, cols, sort, onSort, children, maxHeight, onMoveCol, fitRows }: DataTableProps<T>) {
  const storeKey = `pppoe_cols_${tableKey}`;
  const [widths, setWidths] = useState<Record<string, number>>(() => load(storeKey, {}));
  useEffect(() => save(storeKey, Object.keys(widths).length ? widths : null), [storeKey, widths]);

  // Ukur ulang setelah web font selesai dimuat (lebar huruf bisa berubah).
  const [fontsVer, setFontsVer] = useState(0);
  useEffect(() => {
    let alive = true;
    (document as any).fonts?.ready?.then(() => {
      if (!alive) return;
      measureCache.clear();
      measureCtx = null;
      setFontsVer((v) => v + 1);
    });
    return () => {
      alive = false;
    };
  }, []);
  const auto = useMemo(() => fitWidths(cols, fitRows), [cols, fitRows, fontsVer]);

  const widthOf = (c: Col<T>) => widths[c.id] ?? auto[c.id] ?? c.width;
  const total = cols.reduce((n, c) => n + widthOf(c), 0);

  const startResize = (c: Col<T>) => (e: React.PointerEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = widthOf(c);
    const min = c.minWidth ?? 48;
    const move = (ev: PointerEvent) =>
      setWidths((w) => ({ ...w, [c.id]: Math.max(min, Math.round(startW + ev.clientX - startX)) }));
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  };

  // Pindah kolom memakai pointer event (bukan drag & drop HTML5): tetap jalan saat diseret dari tombol
  // judul kolom, di semua browser. Klik tanpa geser tetap = urutkan.
  const thRefs = useRef(new Map<string, HTMLTableCellElement>());
  const [drag, setDrag] = useState<{ id: string; over: { id: string; side: DropSide } | null } | null>(null);
  const suppressClick = useRef(false);
  const canMove = (c: Col<T>) => !!onMoveCol && !c.fixed;

  const startDrag = (c: Col<T>) => (e: React.PointerEvent) => {
    if (!canMove(c) || e.button !== 0) return;
    const startX = e.clientX;
    let active = false;
    let over: { id: string; side: DropSide } | null = null;
    const move = (ev: PointerEvent) => {
      if (!active) {
        if (Math.abs(ev.clientX - startX) < 6) return;
        active = true;
        document.body.style.cursor = 'grabbing';
        document.body.style.userSelect = 'none';
      }
      over = null;
      for (const col of cols) {
        if (col.fixed) continue;
        const r = thRefs.current.get(col.id)?.getBoundingClientRect();
        if (r && ev.clientX >= r.left && ev.clientX < r.right) {
          over = { id: col.id, side: ev.clientX < r.left + r.width / 2 ? 'before' : 'after' };
          break;
        }
      }
      setDrag({ id: c.id, over });
    };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      if (active) {
        // Klik yang menyusul pointerup jangan dianggap "urutkan".
        suppressClick.current = true;
        window.setTimeout(() => (suppressClick.current = false), 0);
        if (over && over.id !== c.id) onMoveCol!(c.id, over.id, over.side);
      }
      setDrag(null);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  };

  // Keyboard: Alt+← / Alt+→ pada judul kolom = geser satu posisi.
  const keyMove = (c: Col<T>) => (e: React.KeyboardEvent) => {
    if (!canMove(c) || !e.altKey || (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight')) return;
    e.preventDefault();
    const movable = cols.filter((x) => !x.fixed);
    const i = movable.findIndex((x) => x.id === c.id);
    const j = e.key === 'ArrowLeft' ? i - 1 : i + 1;
    if (j < 0 || j >= movable.length) return;
    onMoveCol!(c.id, movable[j].id, e.key === 'ArrowLeft' ? 'before' : 'after');
  };

  const resetWidth = (c: Col<T>) => () =>
    setWidths((w) => {
      const { [c.id]: _drop, ...rest } = w;
      return rest;
    });

  return (
    <div className="overflow-auto" style={maxHeight ? { maxHeight } : undefined}>
      {/* Lebar tetap per kolom; kolom pengisi terakhir menyerap sisa ruang. */}
      <table
        className="text-xs [&_td]:overflow-hidden [&_td]:text-ellipsis"
        style={{ tableLayout: 'fixed', width: '100%', minWidth: total }}
      >
        <colgroup>
          {cols.map((c) => (
            <col key={c.id} style={{ width: widthOf(c) }} />
          ))}
          <col />
        </colgroup>
        <thead
          className={`bg-slate-50 dark:bg-zinc-800 text-slate-500 dark:text-zinc-400 ${maxHeight ? 'sticky top-0 z-10' : ''}`}
        >
          <tr>
            {cols.map((c) => {
              const active = sort?.col === c.id;
              const align = c.align || 'left';
              const justify =
                align === 'right' ? 'justify-end' : align === 'center' ? 'justify-center' : 'justify-start';
              const movable = canMove(c);
              const dropHere = drag?.over?.id === c.id && drag.id !== c.id ? drag.over.side : null;
              const hint = movable ? 'Seret untuk memindah kolom · Alt+←/→' : '';
              return (
                <th
                  key={c.id}
                  ref={(el) => {
                    if (el) thRefs.current.set(c.id, el);
                    else thRefs.current.delete(c.id);
                  }}
                  scope="col"
                  title={[c.title, hint].filter(Boolean).join(' · ') || undefined}
                  aria-sort={active ? (sort!.dir === 'asc' ? 'ascending' : 'descending') : undefined}
                  onPointerDown={startDrag(c)}
                  onKeyDown={keyMove(c)}
                  className={`relative px-3 py-2 font-semibold select-none whitespace-nowrap overflow-hidden first:pl-4 ${
                    movable ? 'cursor-grab' : ''
                  } ${drag?.id === c.id ? 'opacity-40' : ''} ${
                    dropHere === 'before'
                      ? 'shadow-[inset_3px_0_0_0_#0ea5e9]'
                      : dropHere === 'after'
                        ? 'shadow-[inset_-3px_0_0_0_#0ea5e9]'
                        : ''
                  }`}
                >
                  {c.sort && onSort ? (
                    <button
                      type="button"
                      onClick={() => !suppressClick.current && onSort(c.id)}
                      className={`w-full flex items-center gap-1 ${movable ? 'cursor-grab' : ''} ${justify} ${
                        active ? 'text-sky-700 dark:text-sky-400' : 'hover:text-slate-800 dark:hover:text-zinc-100'
                      }`}
                    >
                      <span className="truncate">{c.label}</span>
                      {active ? (
                        sort!.dir === 'asc' ? (
                          <ArrowUp className="w-3 h-3 shrink-0" />
                        ) : (
                          <ArrowDown className="w-3 h-3 shrink-0" />
                        )
                      ) : (
                        <ChevronsUpDown className="w-3 h-3 shrink-0 opacity-40" />
                      )}
                    </button>
                  ) : (
                    <div className={`flex ${justify}`} tabIndex={movable ? 0 : undefined}>
                      <span className="truncate">{c.label}</span>
                    </div>
                  )}
                  <span
                    role="separator"
                    aria-orientation="vertical"
                    aria-label={`Ubah lebar kolom`}
                    title="Tarik untuk mengubah lebar · klik ganda untuk lebar bawaan"
                    onPointerDown={startResize(c)}
                    onDoubleClick={resetWidth(c)}
                    className="absolute top-0 right-0 h-full w-2 cursor-col-resize after:absolute after:right-0 after:top-1/4 after:h-1/2 after:w-px after:bg-slate-300 dark:after:bg-zinc-600 hover:after:w-0.5 hover:after:bg-sky-500"
                  />
                </th>
              );
            })}
            <th aria-hidden className="p-0" />
          </tr>
        </thead>
        {children}
      </table>
    </div>
  );
}
