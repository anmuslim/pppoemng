import React, { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, ChevronsUpDown } from 'lucide-react';

/**
 * Tabel ringan untuk Monitoring OLT:
 *  - klik judul kolom = urutkan (naik → turun → kembali ke urutan awal),
 *  - tarik tepi kanan judul kolom = ubah lebar, klik ganda = lebar bawaan.
 * Urutan & lebar kolom diingat per tabel (localStorage).
 */

export type SortDir = 'asc' | 'desc';
export interface SortState {
  col: string;
  dir: SortDir;
}

export interface Col<T> {
  id: string;
  label: React.ReactNode;
  /** Lebar bawaan (px). */
  width: number;
  minWidth?: number;
  align?: 'left' | 'right' | 'center';
  title?: string;
  /** Nilai untuk pengurutan; tanpa ini kolom tidak bisa diurutkan. null/'' selalu di akhir. */
  sort?: (row: T) => string | number | null | undefined;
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

  return { sorted, sort, toggle };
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
}

export function DataTable<T>({ tableKey, cols, sort, onSort, children, maxHeight }: DataTableProps<T>) {
  const storeKey = `pppoe_cols_${tableKey}`;
  const [widths, setWidths] = useState<Record<string, number>>(() => load(storeKey, {}));
  useEffect(() => save(storeKey, Object.keys(widths).length ? widths : null), [storeKey, widths]);

  const widthOf = (c: Col<T>) => widths[c.id] ?? c.width;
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
              return (
                <th
                  key={c.id}
                  scope="col"
                  title={c.title}
                  aria-sort={active ? (sort!.dir === 'asc' ? 'ascending' : 'descending') : undefined}
                  className="relative px-3 py-2 font-semibold select-none whitespace-nowrap overflow-hidden first:pl-4"
                >
                  {c.sort && onSort ? (
                    <button
                      type="button"
                      onClick={() => onSort(c.id)}
                      className={`w-full flex items-center gap-1 ${justify} ${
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
                    <div className={`flex ${justify}`}>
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
