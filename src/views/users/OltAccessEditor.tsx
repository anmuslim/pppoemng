import React from 'react';
import { Gauge, Loader2, AlertTriangle, Eye, Zap, RotateCcw } from 'lucide-react';
import type { OltAccess, OltAccessLevel } from '../../types/index.ts';

export interface OltOption {
  id: string;
  name: string;
  vendorLabel: string;
  host: string;
}

export const DEFAULT_OLT_ACCESS: OltAccess = { mode: 'all', level: 'read', devices: {} };

const LEVELS: Array<{ id: OltAccessLevel; label: string; icon: React.ReactNode; hint: string }> = [
  { id: 'read', label: 'Lihat', icon: <Eye className="w-3 h-3" />, hint: 'Status ONU, redaman, port, VLAN, kejadian' },
  {
    id: 'reboot',
    label: 'Reboot ONU',
    icon: <RotateCcw className="w-3 h-3" />,
    hint: 'Lihat + reboot ONU saja (tanpa ubah nama/nonaktif/hapus ONU dan aksi port)',
  },
  {
    id: 'write',
    label: 'Lihat & aksi',
    icon: <Zap className="w-3 h-3" />,
    hint: 'Ditambah: reboot/ubah nama/nonaktif/hapus ONU, aktif/nonaktif port PON',
  },
];

const LevelToggle: React.FC<{ value: OltAccessLevel; onChange: (v: OltAccessLevel) => void; disabled?: boolean }> = ({
  value,
  onChange,
  disabled,
}) => (
  <div className="inline-flex rounded-md border border-slate-300 dark:border-zinc-700 overflow-hidden shrink-0">
    {LEVELS.map((l) => (
      <button
        key={l.id}
        type="button"
        disabled={disabled}
        title={l.hint}
        onClick={() => onChange(l.id)}
        className={`inline-flex items-center gap-1 px-2 py-1 text-[10px] font-semibold disabled:opacity-40 ${
          value === l.id
            ? l.id === 'write'
              ? 'bg-amber-500 text-white'
              : l.id === 'reboot'
                ? 'bg-violet-600 text-white'
                : 'bg-sky-600 text-white'
            : 'bg-white dark:bg-zinc-800 text-slate-600 dark:text-zinc-300 hover:bg-slate-100 dark:hover:bg-zinc-700'
        }`}
      >
        {l.icon}
        {l.label}
      </button>
    ))}
  </div>
);

/** Pembatasan Monitoring OLT per user: OLT mana saja + hak lihat / lihat & reboot ONU / lihat & aksi. */
export const OltAccessEditor: React.FC<{
  value: OltAccess | null;
  onChange: (v: OltAccess) => void;
  devices: OltOption[] | null;
  loading: boolean;
  loadError: string | null;
}> = ({ value, onChange, devices, loading, loadError }) => {
  const v = value || DEFAULT_OLT_ACCESS;
  const selectedCount = Object.keys(v.devices).length;
  const knownIds = new Set((devices || []).map((d) => d.id));
  const orphan = Object.keys(v.devices).filter((id) => devices && !knownIds.has(id)).length;

  const setDevice = (id: string, level: OltAccessLevel | null) => {
    const next = { ...v.devices };
    if (level) next[id] = level;
    else delete next[id];
    onChange({ ...v, devices: next });
  };
  const selectAll = (level: OltAccessLevel) =>
    onChange({ ...v, devices: Object.fromEntries((devices || []).map((d) => [d.id, level])) });

  const modeBtn = (mode: 'all' | 'selected', label: string, desc: string) => (
    <button
      type="button"
      onClick={() => onChange({ ...v, mode })}
      className={`flex-1 p-2 rounded-lg border text-left ${
        v.mode === mode
          ? 'border-sky-500 bg-sky-50 dark:bg-sky-950/40 text-sky-900 dark:text-sky-200'
          : 'border-slate-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 text-slate-600 dark:text-zinc-300'
      }`}
    >
      <div className="font-semibold text-xs">{label}</div>
      <div className="text-[10px] text-slate-500 dark:text-zinc-400">{desc}</div>
    </button>
  );

  return (
    <div className="p-3.5 bg-slate-50 dark:bg-zinc-850 rounded-xl border border-slate-200 dark:border-zinc-800 space-y-3">
      <div className="pb-1.5 border-b border-slate-200 dark:border-zinc-750">
        <span className="font-semibold text-slate-800 dark:text-zinc-200 flex items-center gap-1.5">
          <Gauge className="w-3.5 h-3.5 text-sky-500" /> Akses Monitoring OLT
        </span>
        <span className="text-[10px] text-slate-400">
          Batasi OLT yang bisa dibuka pengguna ini dan apakah boleh menjalankan aksi ke OLT.
        </span>
      </div>

      <div className="flex gap-2">
        {modeBtn('all', 'Semua OLT', 'Termasuk OLT yang ditambahkan nanti')}
        {modeBtn('selected', 'OLT tertentu', 'Hanya OLT yang dicentang di bawah')}
      </div>

      {v.mode === 'all' ? (
        <div className="flex items-center justify-between gap-3">
          <span className="text-slate-600 dark:text-zinc-300">Hak untuk semua OLT</span>
          <LevelToggle value={v.level} onChange={(level) => onChange({ ...v, level })} />
        </div>
      ) : (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-2 text-[10px]">
            <span className="text-slate-500 dark:text-zinc-400">
              {selectedCount} OLT dipilih
              {orphan > 0 && ` (${orphan} OLT sudah dihapus)`}
            </span>
            {devices && devices.length > 0 && (
              <span className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => selectAll('read')}
                  className="font-semibold text-sky-600 dark:text-sky-400 hover:underline"
                >
                  Semua: lihat
                </button>
                <span className="text-slate-300 dark:text-zinc-600">|</span>
                <button
                  type="button"
                  onClick={() => selectAll('reboot')}
                  className="font-semibold text-violet-600 dark:text-violet-400 hover:underline"
                >
                  Semua: reboot
                </button>
                <span className="text-slate-300 dark:text-zinc-600">|</span>
                <button
                  type="button"
                  onClick={() => selectAll('write')}
                  className="font-semibold text-amber-600 dark:text-amber-400 hover:underline"
                >
                  Semua: aksi
                </button>
                <span className="text-slate-300 dark:text-zinc-600">|</span>
                <button
                  type="button"
                  onClick={() => onChange({ ...v, devices: {} })}
                  className="font-semibold text-slate-500 hover:underline"
                >
                  Kosongkan
                </button>
              </span>
            )}
          </div>
          {loading && (
            <div className="flex items-center gap-1.5 text-slate-500 dark:text-zinc-400">
              <Loader2 className="w-3.5 h-3.5 animate-spin" /> Memuat daftar OLT...
            </div>
          )}
          {loadError && <div className="text-rose-600 dark:text-rose-400">Gagal memuat daftar OLT: {loadError}</div>}
          {devices && devices.length === 0 && (
            <div className="text-slate-500 dark:text-zinc-400">Belum ada OLT di Monitoring OLT.</div>
          )}
          {devices && devices.length > 0 && (
            <div className="max-h-56 overflow-y-auto space-y-1 pr-1">
              {devices.map((d) => {
                const level = v.devices[d.id];
                return (
                  <div
                    key={d.id}
                    className={`flex items-center gap-2 p-1.5 rounded-lg border ${
                      level
                        ? 'border-sky-300 dark:border-sky-800 bg-white dark:bg-zinc-800'
                        : 'border-slate-200 dark:border-zinc-750 bg-slate-100/50 dark:bg-zinc-900/40'
                    }`}
                  >
                    <label className="flex items-center gap-2 flex-1 min-w-0 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={!!level}
                        onChange={(e) => setDevice(d.id, e.target.checked ? 'read' : null)}
                        className="rounded-xs text-sky-600 focus:ring-sky-500 w-3.5 h-3.5 shrink-0"
                      />
                      <span className="min-w-0">
                        <span
                          className={`block truncate font-semibold ${level ? 'text-slate-900 dark:text-white' : 'text-slate-500 dark:text-zinc-400'}`}
                        >
                          {d.name}
                        </span>
                        <span className="block truncate text-[10px] text-slate-400">
                          {d.vendorLabel} · {d.host}
                        </span>
                      </span>
                    </label>
                    <LevelToggle value={level || 'read'} disabled={!level} onChange={(l) => setDevice(d.id, l)} />
                  </div>
                );
              })}
            </div>
          )}
          {selectedCount === 0 && !loading && (
            <div className="flex items-center gap-1.5 text-amber-700 dark:text-amber-300 text-[11px]">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0" /> Belum ada OLT dipilih: pengguna tidak akan melihat OLT
              apa pun.
            </div>
          )}
        </div>
      )}
    </div>
  );
};

/** Ringkasan singkat untuk tabel user. */
export function describeOltAccess(a: OltAccess | null | undefined): string {
  if (!a) return 'Semua OLT · lihat';
  const label = (l: OltAccessLevel) => (l === 'write' ? 'lihat & aksi' : l === 'reboot' ? 'lihat & reboot ONU' : 'lihat');
  if (a.mode === 'all') return `Semua OLT · ${label(a.level)}`;
  const n = Object.keys(a.devices).length;
  const w = Object.values(a.devices).filter((l) => l === 'write').length;
  const r = Object.values(a.devices).filter((l) => l === 'reboot').length;
  const parts = [w ? `${w} dengan aksi` : '', r ? `${r} reboot ONU` : ''].filter(Boolean);
  return `${n} OLT · ${parts.length ? parts.join(', ') : 'lihat'}`;
}
