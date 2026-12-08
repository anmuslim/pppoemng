import React, { useMemo, useState } from 'react';
import { Cpu, ArrowUp, ArrowDown, ArrowUpDown, GripVertical } from 'lucide-react';
import { OverviewData } from '../../types/index.ts';
import { parseUptimeSeconds } from '../../utils/uptime.ts';

type RouterSummary = OverviewData['routerSummaries'][number];

interface ColumnDef {
  id: string;
  label: string;
  align?: 'right';
  /** Value used for sorting; omit for non-sortable columns. */
  sortValue?: (r: RouterSummary) => number | string;
  render: (r: RouterSummary) => React.ReactNode;
}

const ORDER_KEY = 'pppoe_dash_router_cols';
const SORT_KEY = 'pppoe_dash_router_sort';

type SortState = { id: string; dir: 'asc' | 'desc' } | null;

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

export const RouterSummaryTable: React.FC<{
  routers: RouterSummary[] | undefined;
  onManageSecrets: (routerId: string) => void;
}> = ({ routers, onManageSecrets }) => {
  const columns = useMemo<ColumnDef[]>(
    () => [
      {
        id: 'name',
        label: 'Nama Router',
        sortValue: (r) => r.name.toLowerCase(),
        render: (r) => (
          <>
            <div className="font-semibold text-slate-900 dark:text-white">{r.name}</div>
            <div className="text-[10px] text-slate-400 font-sans">{r.boardName || 'RouterOS'}</div>
          </>
        ),
      },
      {
        id: 'status',
        label: 'Status',
        sortValue: (r) => (r.status === 'online' ? 1 : 0),
        render: (r) => {
          const isOnline = r.status === 'online';
          return (
            <span
              className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                isOnline
                  ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-300'
                  : 'bg-rose-50 text-rose-700 dark:bg-rose-950 dark:text-rose-300'
              }`}
            >
              <span className={`w-1.5 h-1.5 rounded-full ${isOnline ? 'bg-emerald-500' : 'bg-rose-500'}`} />
              {isOnline ? 'Online' : 'Offline'}
            </span>
          );
        },
      },
      {
        id: 'active',
        label: 'User Aktif / Secret',
        sortValue: (r) => r.activeCount,
        render: (r) => {
          const pct = r.secretCount > 0 ? Math.round((r.activeCount / r.secretCount) * 100) : 0;
          return (
            <div className="tabular-nums">
              <div>
                <strong>{r.activeCount}</strong> / {r.secretCount} ({pct}%)
              </div>
              <div className="w-28 bg-slate-200 dark:bg-zinc-700 h-1.5 rounded-full mt-1.5 overflow-hidden">
                <div className="bg-emerald-500 h-full rounded-full transition-all" style={{ width: `${Math.min(100, pct)}%` }} />
              </div>
            </div>
          );
        },
      },
      {
        id: 'cpu',
        label: 'Beban CPU',
        sortValue: (r) => r.cpuLoad,
        render: (r) => (
          <div className="tabular-nums">
            <div className="flex items-center gap-2">
              <Cpu className="w-3.5 h-3.5 text-slate-400" />
              <span>{r.cpuLoad}%</span>
            </div>
            <div className="w-20 bg-slate-200 dark:bg-zinc-700 h-1.5 rounded-full mt-1.5 overflow-hidden">
              <div
                className={`h-full rounded-full ${r.cpuLoad > 75 ? 'bg-rose-500' : r.cpuLoad > 50 ? 'bg-amber-500' : 'bg-sky-500'}`}
                style={{ width: `${Math.min(100, r.cpuLoad)}%` }}
              />
            </div>
          </div>
        ),
      },
      {
        id: 'ram',
        label: 'Free RAM',
        sortValue: (r) => r.freeMemory,
        render: (r) => (
          <span className="tabular-nums">
            {r.freeMemory} MB / {r.totalMemory} MB
          </span>
        ),
      },
      {
        id: 'uptime',
        label: 'Uptime',
        sortValue: (r) => parseUptimeSeconds(r.uptime),
        render: (r) => <span className="tabular-nums text-slate-600 dark:text-zinc-400">{r.uptime}</span>,
      },
      {
        id: 'actions',
        label: 'Aksi Cepat',
        align: 'right',
        render: (r) => (
          <button
            onClick={() => onManageSecrets(r.id)}
            className="px-2.5 py-1 text-[11px] font-semibold text-sky-600 dark:text-sky-400 hover:bg-sky-50 dark:hover:bg-sky-950/40 rounded-md border border-sky-200 dark:border-sky-800 transition-colors cursor-pointer"
          >
            Kelola Secrets
          </button>
        ),
      },
    ],
    [onManageSecrets]
  );

  const [order, setOrder] = useState<string[]>(() => readJson<string[]>(ORDER_KEY, []));
  const [sort, setSort] = useState<SortState>(() => readJson<SortState>(SORT_KEY, null));
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dragOverId, setDragOverId] = useState<string | null>(null);

  // Saved order first (ignoring stale ids), then any columns not in the saved order
  const orderedColumns = useMemo(() => {
    const byId = new Map(columns.map((c) => [c.id, c]));
    const saved = order.filter((id) => byId.has(id));
    const rest = columns.filter((c) => !saved.includes(c.id)).map((c) => c.id);
    return [...saved, ...rest].map((id) => byId.get(id)!);
  }, [columns, order]);

  const sortedRows = useMemo(() => {
    const rows = routers ?? [];
    const col = sort && columns.find((c) => c.id === sort.id);
    if (!sort || !col?.sortValue) return rows;
    const get = col.sortValue;
    const mul = sort.dir === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => {
      const va = get(a);
      const vb = get(b);
      return (typeof va === 'number' && typeof vb === 'number' ? va - vb : String(va).localeCompare(String(vb))) * mul;
    });
  }, [routers, sort, columns]);

  // Cycle: ascending -> descending -> unsorted
  const toggleSort = (id: string) => {
    const next: SortState = !sort || sort.id !== id ? { id, dir: 'asc' } : sort.dir === 'asc' ? { id, dir: 'desc' } : null;
    setSort(next);
    localStorage.setItem(SORT_KEY, JSON.stringify(next));
  };

  const handleDrop = (targetId: string) => {
    if (draggedId && draggedId !== targetId) {
      const ids = orderedColumns.map((c) => c.id);
      const from = ids.indexOf(draggedId);
      const to = ids.indexOf(targetId);
      ids.splice(from, 1);
      ids.splice(to, 0, draggedId);
      setOrder(ids);
      localStorage.setItem(ORDER_KEY, JSON.stringify(ids));
    }
    setDraggedId(null);
    setDragOverId(null);
  };

  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-xs border-collapse">
        <thead>
          <tr className="border-b border-slate-200 dark:border-zinc-800 text-slate-600 dark:text-zinc-400 text-[11px] font-semibold bg-slate-50/50 dark:bg-zinc-850/50">
            {orderedColumns.map((col) => {
              const sortable = Boolean(col.sortValue);
              const active = sort?.id === col.id;
              return (
                <th
                  key={col.id}
                  draggable
                  onDragStart={(e) => {
                    setDraggedId(col.id);
                    e.dataTransfer.effectAllowed = 'move';
                  }}
                  onDragOver={(e) => {
                    e.preventDefault();
                    if (dragOverId !== col.id) setDragOverId(col.id);
                  }}
                  onDragLeave={() => setDragOverId((prev) => (prev === col.id ? null : prev))}
                  onDrop={(e) => {
                    e.preventDefault();
                    handleDrop(col.id);
                  }}
                  onDragEnd={() => {
                    setDraggedId(null);
                    setDragOverId(null);
                  }}
                  onClick={sortable ? () => toggleSort(col.id) : undefined}
                  aria-sort={active ? (sort!.dir === 'asc' ? 'ascending' : 'descending') : undefined}
                  title={sortable ? 'Klik untuk urutkan, tarik untuk memindah kolom' : 'Tarik untuk memindah kolom'}
                  className={`py-2.5 px-3 select-none group/th transition-colors ${sortable ? 'cursor-pointer hover:text-slate-900 dark:hover:text-white' : 'cursor-grab'} ${
                    draggedId === col.id ? 'opacity-40' : ''
                  } ${dragOverId === col.id && draggedId && draggedId !== col.id ? 'bg-sky-100 dark:bg-sky-950/60' : ''}`}
                >
                  <span className={`inline-flex items-center gap-1 ${col.align === 'right' ? 'flex-row-reverse w-full' : ''}`}>
                    <GripVertical className="w-3 h-3 text-slate-300 dark:text-zinc-600 opacity-0 group-hover/th:opacity-100 cursor-grab shrink-0" />
                    <span>{col.label}</span>
                    {sortable &&
                      (active ? (
                        sort!.dir === 'asc' ? (
                          <ArrowUp className="w-3 h-3 text-sky-600 dark:text-sky-400" />
                        ) : (
                          <ArrowDown className="w-3 h-3 text-sky-600 dark:text-sky-400" />
                        )
                      ) : (
                        <ArrowUpDown className="w-3 h-3 opacity-0 group-hover/th:opacity-50" />
                      ))}
                  </span>
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody className="divide-y divide-slate-100 dark:divide-zinc-800 font-mono text-slate-700 dark:text-zinc-200">
          {sortedRows.length > 0 ? (
            sortedRows.map((r) => (
              <tr key={r.id} className="hover:bg-slate-50 dark:hover:bg-zinc-800/50 transition-colors">
                {orderedColumns.map((col) => (
                  <td key={col.id} className={`py-3 px-3 ${col.align === 'right' ? 'text-right' : ''}`}>
                    {col.render(r)}
                  </td>
                ))}
              </tr>
            ))
          ) : (
            <tr>
              <td colSpan={orderedColumns.length} className="py-8 text-center text-slate-400">
                Memuat data router...
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
};
