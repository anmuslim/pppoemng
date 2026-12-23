import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Loader2, RefreshCw, AlertTriangle, Clock, Search, Download, X } from 'lucide-react';
import { api } from '../../../api/client.ts';
import type { VlanEntry, VlanPortEntry, VlanResponse } from '../monitorTypes.ts';
import { btnCls, cardCls, downloadCsv, fmtTime, inputCls, ponSortKey } from './shared.ts';
import { DataTable, useSortedRows, Col } from './DataTable.tsx';

const chipCls = {
  tagged: 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-900',
  untagged:
    'bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-950/40 dark:text-violet-300 dark:border-violet-900',
};

const Chips: React.FC<{ ports: string[]; kind: 'tagged' | 'untagged'; onPick: (p: string) => void }> = ({
  ports,
  kind,
  onPick,
}) =>
  ports.length ? (
    <div className="flex flex-wrap gap-1 whitespace-normal">
      {ports.map((p) => (
        <button
          key={p}
          type="button"
          onClick={() => onPick(p)}
          title={`Tampilkan semua VLAN di ${p}`}
          className={`px-1.5 py-0.5 rounded border font-mono text-[10px] hover:brightness-95 ${chipCls[kind]}`}
        >
          {p}
        </button>
      ))}
    </div>
  ) : (
    <span className="text-slate-400">-</span>
  );

/** Sub-menu "VLAN": database VLAN OLT + ke port mana VLAN mengarah (tagged / untagged). */
export const VlanPanel: React.FC<{ deviceId: string; deviceName: string }> = ({ deviceId, deviceName }) => {
  const [data, setData] = useState<VlanResponse | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [view, setView] = useState<'vlan' | 'port'>('vlan');
  const [q, setQ] = useState('');
  const [portFilter, setPortFilter] = useState('');
  const token = useRef(0);

  const load = useCallback(
    async (force = false) => {
      const t = ++token.current;
      setLoading(true);
      try {
        const r = await api.oltMonitor.vlans(deviceId, force);
        if (t !== token.current) return;
        setData(r.data);
        setErr(null);
      } catch (e: any) {
        if (t === token.current) setErr(e.message);
      } finally {
        if (t === token.current) setLoading(false);
      }
    },
    [deviceId]
  );

  useEffect(() => {
    setData(null);
    setPortFilter('');
    load();
  }, [load]);

  const vlanCols = useMemo<Col<VlanEntry>[]>(
    () => [
      { id: 'vid', label: 'VLAN ID', width: 90, align: 'right', sort: (v) => v.vid },
      { id: 'name', label: 'Nama', width: 160, sort: (v) => v.name || null },
      { id: 'desc', label: 'Deskripsi', width: 160, sort: (v) => v.desc || null },
      { id: 'tagged', label: 'Tagged di port', width: 300, sort: (v) => v.tagged.length || null },
      { id: 'untagged', label: 'Untagged di port', width: 260, sort: (v) => v.untagged.length || null },
      {
        id: 'count',
        label: 'Jumlah port',
        width: 100,
        align: 'right',
        sort: (v) => v.tagged.length + v.untagged.length,
      },
    ],
    []
  );
  const portCols = useMemo<Col<VlanPortEntry>[]>(
    () => [
      { id: 'port', label: 'Port', width: 180, sort: (p) => ponSortKey(p.port) },
      { id: 'mode', label: 'Mode', width: 90, sort: (p) => p.mode || null },
      { id: 'pvid', label: 'PVID', width: 70, align: 'right', sort: (p) => p.pvid },
      { id: 'tagged', label: 'VLAN tagged', width: 320, sort: (p) => p.tagged || null },
      { id: 'untagged', label: 'VLAN untagged', width: 220, sort: (p) => p.untagged || null },
    ],
    []
  );

  const needle = q.trim().toLowerCase();
  const vlanRows = useMemo(() => {
    const rows = data?.vlans || [];
    return rows.filter((v) => {
      if (portFilter && !v.tagged.includes(portFilter) && !v.untagged.includes(portFilter)) return false;
      if (!needle) return true;
      return (
        String(v.vid) === needle ||
        v.name.toLowerCase().includes(needle) ||
        v.desc.toLowerCase().includes(needle) ||
        v.tagged.some((p) => p.toLowerCase().includes(needle)) ||
        v.untagged.some((p) => p.toLowerCase().includes(needle))
      );
    });
  }, [data, needle, portFilter]);
  const portRows = useMemo(() => {
    const rows = data?.ports || [];
    return rows.filter((p) => {
      if (portFilter && p.port !== portFilter) return false;
      if (!needle) return true;
      return (
        p.port.toLowerCase().includes(needle) ||
        p.mode.toLowerCase().includes(needle) ||
        String(p.pvid ?? '') === needle ||
        p.tagged.includes(needle) ||
        p.untagged.includes(needle)
      );
    });
  }, [data, needle, portFilter]);
  const vlanSort = useSortedRows(vlanRows, vlanCols, 'olt_vlans', { col: 'vid', dir: 'asc' });
  const portSort = useSortedRows(portRows, portCols, 'olt_vlan_ports', { col: 'port', dir: 'asc' });

  const exportCsv = () => {
    const name = `vlan_${deviceName.replace(/[^\w.-]+/g, '_')}`;
    if (view === 'vlan') {
      downloadCsv(
        `${name}.csv`,
        ['VLAN ID', 'Nama', 'Deskripsi', 'Tagged', 'Untagged'],
        vlanSort.sorted.map((v) => [v.vid, v.name, v.desc, v.tagged.join(' '), v.untagged.join(' ')])
      );
    } else {
      downloadCsv(
        `${name}_port.csv`,
        ['Port', 'Mode', 'PVID', 'VLAN tagged', 'VLAN untagged'],
        portSort.sorted.map((p) => [p.port, p.mode, p.pvid ?? '', p.tagged, p.untagged])
      );
    }
  };

  const pickPort = (p: string) => {
    setPortFilter(p);
    setQ('');
  };

  const viewBtn = (id: 'vlan' | 'port', label: string) => (
    <button
      type="button"
      onClick={() => setView(id)}
      className={`px-3 py-1.5 text-xs font-semibold ${
        view === id
          ? 'bg-sky-600 text-white'
          : 'text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-800'
      }`}
    >
      {label}
    </button>
  );

  if (!data) {
    return (
      <div className={`${cardCls} p-4`}>
        {err ? (
          <div className="space-y-3">
            <div className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900 text-xs text-rose-700 dark:text-rose-300 flex gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0" /> {err}
            </div>
            <button className={btnCls} onClick={() => load(true)} disabled={loading}>
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} /> Coba lagi
            </button>
          </div>
        ) : (
          <div className="py-12 flex flex-col items-center gap-2">
            <Loader2 className="w-6 h-6 text-sky-500 animate-spin" />
            <p className="text-xs text-slate-500 dark:text-zinc-400">Membaca database VLAN dari OLT...</p>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="space-y-3">
      <div className={`${cardCls} p-3 space-y-3`}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-[11px] text-slate-500 dark:text-zinc-400 flex items-center gap-1">
            <Clock className="w-3 h-3" /> {fmtTime(data.readAt)}
            {data.cached ? ' (cache)' : ''}
            {data.source && <> · sumber: {data.source}</>}
          </div>
          <div className="flex items-center gap-2">
            <button className={btnCls} onClick={exportCsv} disabled={!data.supported}>
              <Download className="w-3.5 h-3.5" /> CSV
            </button>
            <button className={btnCls} onClick={() => load(true)} disabled={loading}>
              <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />{' '}
              {loading ? 'Membaca...' : 'Refresh'}
            </button>
          </div>
        </div>
        {data.supported && (
          <div className="flex flex-wrap items-center gap-2">
            <div className="inline-flex rounded-lg border border-slate-300 dark:border-zinc-700 overflow-hidden">
              {viewBtn('vlan', `Per VLAN (${data.vlans.length})`)}
              {viewBtn('port', `Per port (${data.ports.length})`)}
            </div>
            <div className="relative flex-1 min-w-[200px] max-w-sm">
              <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Cari VLAN ID, nama, atau port..."
                className={`${inputCls} !py-1.5 !text-xs pl-8`}
              />
            </div>
            {portFilter && (
              <span className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-sky-50 dark:bg-sky-950/40 text-xs text-sky-700 dark:text-sky-300">
                Port: <b className="font-mono">{portFilter}</b>
                <button type="button" onClick={() => setPortFilter('')} aria-label="Hapus filter port">
                  <X className="w-3 h-3" />
                </button>
              </span>
            )}
            <span className="text-[11px] text-slate-500 dark:text-zinc-400 flex items-center gap-2">
              <span className={`px-1.5 rounded border ${chipCls.tagged}`}>tagged</span>
              <span className={`px-1.5 rounded border ${chipCls.untagged}`}>untagged</span>
            </span>
          </div>
        )}
      </div>

      {data.warnings.length > 0 && (
        <div className="text-[11px] text-amber-700 dark:text-amber-300 px-1">{data.warnings.join(' · ')}</div>
      )}
      {err && <div className="text-[11px] text-rose-600 dark:text-rose-400 px-1">Pembacaan terakhir gagal: {err}</div>}

      {!data.supported ? (
        <div className={`${cardCls} p-6 text-center text-xs text-slate-500 dark:text-zinc-400`}>
          Database VLAN tidak tersedia lewat SNMP pada OLT ini.
        </div>
      ) : view === 'vlan' ? (
        <div className={`${cardCls} overflow-hidden`}>
          <DataTable
            tableKey="olt_vlans"
            cols={vlanCols}
            sort={vlanSort.sort}
            onSort={vlanSort.toggle}
            maxHeight="70vh"
          >
            <tbody className="divide-y divide-slate-100 dark:divide-zinc-800 tabular-nums align-top">
              {vlanSort.sorted.map((v) => (
                <tr key={v.vid} className="hover:bg-slate-50 dark:hover:bg-zinc-800/60">
                  <td className="px-3 py-1.5 pl-4 text-right font-mono font-bold text-slate-800 dark:text-zinc-100">
                    {v.vid}
                  </td>
                  <td className="px-3 py-1.5 text-slate-700 dark:text-zinc-200">{v.name || '-'}</td>
                  <td className="px-3 py-1.5 text-slate-500 dark:text-zinc-400">{v.desc || '-'}</td>
                  <td className="px-3 py-1.5">
                    <Chips ports={v.tagged} kind="tagged" onPick={pickPort} />
                  </td>
                  <td className="px-3 py-1.5">
                    <Chips ports={v.untagged} kind="untagged" onPick={pickPort} />
                  </td>
                  <td className="px-3 py-1.5 text-right">{v.tagged.length + v.untagged.length}</td>
                </tr>
              ))}
              {!vlanSort.sorted.length && (
                <tr>
                  <td colSpan={6} className="px-4 py-6 text-center text-slate-500 dark:text-zinc-400">
                    Tidak ada VLAN yang cocok.
                  </td>
                </tr>
              )}
            </tbody>
          </DataTable>
        </div>
      ) : (
        <div className={`${cardCls} overflow-hidden`}>
          <DataTable
            tableKey="olt_vlan_ports"
            cols={portCols}
            sort={portSort.sort}
            onSort={portSort.toggle}
            maxHeight="70vh"
          >
            <tbody className="divide-y divide-slate-100 dark:divide-zinc-800 tabular-nums align-top">
              {portSort.sorted.map((p) => (
                <tr key={p.port} className="hover:bg-slate-50 dark:hover:bg-zinc-800/60">
                  <td className="px-3 py-1.5 pl-4 font-mono font-semibold text-slate-800 dark:text-zinc-100">
                    {p.port}
                  </td>
                  <td className="px-3 py-1.5">{p.mode || '-'}</td>
                  <td className="px-3 py-1.5 text-right">{p.pvid ?? '-'}</td>
                  <td className="px-3 py-1.5 font-mono whitespace-normal break-all text-sky-700 dark:text-sky-300">
                    {p.tagged || '-'}
                  </td>
                  <td className="px-3 py-1.5 font-mono whitespace-normal break-all text-violet-700 dark:text-violet-300">
                    {p.untagged || '-'}
                  </td>
                </tr>
              ))}
              {!portSort.sorted.length && (
                <tr>
                  <td colSpan={5} className="px-4 py-6 text-center text-slate-500 dark:text-zinc-400">
                    {data.ports.length
                      ? 'Tidak ada port yang cocok.'
                      : 'OLT tidak menyediakan konfigurasi VLAN per port.'}
                  </td>
                </tr>
              )}
            </tbody>
          </DataTable>
        </div>
      )}
    </div>
  );
};
