import React, { useCallback, useEffect, useRef, useState } from 'react';
import type { Terminal as XTerm } from '@xterm/xterm';
import { Search, RotateCw, Copy, Terminal, Server } from './Icons.tsx';
import { X, Download } from 'lucide-react';
import { useToast } from '../../components/common/Toast.tsx';
import { api } from '../../api/client.ts';
import type { OltTerminalSession } from './types.ts';

/**
 * Log sesi Terminal Telnet: siapa login ke OLT mana & kapan. Klik baris untuk melihat
 * SELURUH isi layar terminal selama sesi itu (diputar ulang di terminal read-only,
 * lengkap dengan warna), bisa disalin atau diunduh sebagai .txt.
 */

const PAGE = 50;

const fmtTime = (iso: string | null) =>
  iso
    ? new Date(iso).toLocaleString('id-ID', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      })
    : '—';

const fmtDuration = (s: OltTerminalSession, now: number) => {
  const end = s.endedAt ? Date.parse(s.endedAt) : s.active ? now : NaN;
  const ms = end - Date.parse(s.startedAt);
  if (!Number.isFinite(ms) || ms < 0) return '—';
  const sec = Math.floor(ms / 1000);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const r = sec % 60;
  return h ? `${h}j ${m}m ${r}d` : m ? `${m}m ${r}d` : `${r}d`;
};

const fmtSize = (n: number) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`);

/** Teks polos untuk unduhan/salin: buang kode warna/kursor ANSI & terapkan backspace. */
export function transcriptToText(raw: string): string {
  let t = raw
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\x1b[@-Z\\-_]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '');
  // "abc\b \b" -> "ab"
  for (let i = 0; i < 5 && t.includes('\b'); i++) t = t.replace(/[^\n\b]\b/g, '').replace(/[^\n\b] \b/g, '');
  return t.replace(/[\b\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
}

const SourceBadge: React.FC<{ s: OltTerminalSession }> = ({ s }) => (
  <span
    className={`inline-block px-1.5 py-0.5 rounded-md border text-[10px] font-semibold ${
      s.source === 'generator'
        ? 'bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-950/40 dark:text-violet-300 dark:border-violet-900'
        : 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-900'
    }`}
  >
    {s.source === 'generator' ? 'Generator' : 'Terminal Telnet'}
  </span>
);

const StatusBadge: React.FC<{ s: OltTerminalSession }> = ({ s }) => {
  const [label, cls] = s.active
    ? ['Aktif', 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-400 dark:border-emerald-900']
    : !s.connected
    ? ['Gagal', 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/40 dark:text-rose-400 dark:border-rose-900']
    : !s.endedAt
    ? ['Terputus', 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-400 dark:border-amber-900']
    : ['Selesai', 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-zinc-800 dark:text-zinc-300 dark:border-zinc-700'];
  return (
    <span
      title={s.endReason || (!s.endedAt && !s.active ? 'Sesi tidak ditutup normal (server berhenti / restart)' : '')}
      className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[10px] font-semibold ${cls}`}
    >
      {s.active && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />}
      {label}
    </span>
  );
};

interface Props {
  ticket: string;
  /** true bila panel log sedang tampil (dimuat ulang setiap kali dibuka). */
  visible: boolean;
  onActivity: () => void;
}

export const OltTerminalLogs: React.FC<Props> = ({ ticket, visible, onActivity }) => {
  const toast = useToast();
  const [items, setItems] = useState<OltTerminalSession[]>([]);
  const [total, setTotal] = useState(0);
  const [canSeeAll, setCanSeeAll] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [debounced, setDebounced] = useState('');
  const [source, setSource] = useState<'' | 'terminal' | 'generator'>('');
  const [openId, setOpenId] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 350);
    return () => clearTimeout(t);
  }, [query]);

  const load = useCallback(
    async (offset = 0) => {
      setLoading(true);
      setError('');
      try {
        const res = await api.olt.terminalSessions(ticket, {
          limit: PAGE,
          offset,
          q: debounced || undefined,
          source: source || undefined,
        });
        setItems((prev) => (offset ? [...prev, ...res.data.items] : res.data.items));
        setTotal(res.data.total);
        setCanSeeAll(res.data.canSeeAll);
        setNow(Date.now());
      } catch (err: any) {
        setError(err?.message || 'Gagal memuat log sesi');
      } finally {
        setLoading(false);
      }
    },
    [ticket, debounced, source]
  );

  useEffect(() => {
    if (visible) load(0);
  }, [visible, load]);

  return (
    <div
      className="rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-xs overflow-hidden"
      onMouseDown={onActivity}
      onKeyDown={onActivity}
      onWheel={onActivity}
    >
      <div className="p-3 border-b border-slate-200 dark:border-zinc-800 flex flex-wrap items-center gap-2">
        <div>
          <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Log Sesi Terminal</h3>
          <p className="text-[11px] text-slate-500 dark:text-zinc-400">
            {canSeeAll ? 'Semua pengguna' : 'Sesi milik Anda'} · {total} sesi · klik baris untuk melihat isi layar
          </p>
        </div>
        <div className="ml-auto flex items-center gap-2">
          <select
            value={source}
            onChange={(e) => setSource(e.target.value as typeof source)}
            title="Sumber sesi"
            className="px-2 py-1.5 rounded-lg text-xs outline-none border bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white"
          >
            <option value="">Semua sumber</option>
            <option value="terminal">Terminal Telnet</option>
            <option value="generator">Generator</option>
          </select>
          <div className="relative">
            <Search className="w-3.5 h-3.5 absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Cari pengguna / OLT / IP"
              className="pl-8 pr-3 py-1.5 w-56 rounded-lg text-xs outline-none border bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white focus:border-sky-500"
            />
          </div>
          <button
            type="button"
            onClick={() => load(0)}
            disabled={loading}
            className="px-2.5 py-1.5 rounded-lg border text-xs font-semibold flex items-center gap-1 border-slate-300 dark:border-zinc-700 text-slate-700 dark:text-zinc-300 hover:bg-slate-50 dark:hover:bg-zinc-800 disabled:opacity-50"
          >
            <RotateCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Muat ulang</span>
          </button>
        </div>
      </div>

      {error && <div className="px-3 py-2 text-xs text-rose-600 dark:text-rose-400 border-b border-slate-200 dark:border-zinc-800">{error}</div>}

      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="bg-slate-50 dark:bg-zinc-900/60 text-slate-500 dark:text-zinc-400">
            <tr className="text-left">
              <th className="px-3 py-2 font-semibold">Mulai</th>
              <th className="px-3 py-2 font-semibold">Pengguna</th>
              <th className="px-3 py-2 font-semibold">OLT</th>
              <th className="px-3 py-2 font-semibold">Sumber</th>
              <th className="px-3 py-2 font-semibold">Durasi</th>
              <th className="px-3 py-2 font-semibold">Status</th>
              <th className="px-3 py-2 font-semibold">Keterangan</th>
              <th className="px-3 py-2 font-semibold text-right">Isi layar</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 dark:divide-zinc-800">
            {items.map((s) => (
              <tr
                key={s.id}
                tabIndex={0}
                onClick={() => setOpenId(s.id)}
                onKeyDown={(e) => e.key === 'Enter' && setOpenId(s.id)}
                className="cursor-pointer hover:bg-sky-50/60 dark:hover:bg-zinc-800/60 focus:outline-none focus:bg-sky-50 dark:focus:bg-zinc-800"
              >
                <td className="px-3 py-2 whitespace-nowrap font-mono text-[11px]">{fmtTime(s.startedAt)}</td>
                <td className="px-3 py-2 whitespace-nowrap">
                  <span className="font-semibold text-slate-900 dark:text-white">{s.username}</span>
                  {s.clientIp && <span className="block text-[10px] text-slate-400 font-mono">{s.clientIp}</span>}
                </td>
                <td className="px-3 py-2 whitespace-nowrap">
                  <span className="font-semibold">{s.oltId}</span>
                  <span className="block text-[10px] text-slate-400 font-mono">
                    {s.protocol.toUpperCase()} {s.host}:{s.port}
                  </span>
                </td>
                <td className="px-3 py-2 whitespace-nowrap">
                  <SourceBadge s={s} />
                </td>
                <td className="px-3 py-2 whitespace-nowrap font-mono text-[11px]">{fmtDuration(s, now)}</td>
                <td className="px-3 py-2">
                  <StatusBadge s={s} />
                </td>
                <td className="px-3 py-2 text-slate-500 dark:text-zinc-400 max-w-[260px] truncate" title={s.endReason || ''}>
                  {s.active ? 'Sedang berjalan' : s.endReason || (!s.endedAt ? 'Server berhenti / restart' : '')}
                </td>
                <td className="px-3 py-2 text-right font-mono text-[11px] whitespace-nowrap">
                  {fmtSize(s.bytes)}
                  {s.truncated && <span className="ml-1 text-amber-600" title="Melebihi batas rekam per sesi">*</span>}
                </td>
              </tr>
            ))}
            {!loading && items.length === 0 && (
              <tr>
                <td colSpan={8} className="px-3 py-10 text-center text-slate-400">
                  Belum ada log sesi terminal.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      {items.length < total && (
        <div className="p-3 border-t border-slate-200 dark:border-zinc-800 text-center">
          <button
            type="button"
            onClick={() => load(items.length)}
            disabled={loading}
            className="px-3 py-1.5 rounded-lg border text-xs font-semibold border-slate-300 dark:border-zinc-700 text-slate-700 dark:text-zinc-300 hover:bg-slate-50 dark:hover:bg-zinc-800 disabled:opacity-50"
          >
            {loading ? 'Memuat...' : `Muat lebih banyak (${total - items.length} lagi)`}
          </button>
        </div>
      )}

      {openId && (
        <SessionDetail
          ticket={ticket}
          id={openId}
          onClose={() => setOpenId(null)}
          onActivity={onActivity}
          onError={(m) => toast.error('Gagal membuka log sesi', m)}
        />
      )}
    </div>
  );
};

/* ----------------------------- Detail sesi ----------------------------- */

const SessionDetail: React.FC<{
  ticket: string;
  id: string;
  onClose: () => void;
  onActivity: () => void;
  onError: (msg: string) => void;
}> = ({ ticket, id, onClose, onActivity, onError }) => {
  const toast = useToast();
  const [data, setData] = useState<(OltTerminalSession & { transcript: string }) | null>(null);
  const [loading, setLoading] = useState(true);
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<{ fit: () => void } | null>(null);
  // Callback dari induk berubah tiap render (hitung mundur idle): simpan di ref agar tidak memicu muat ulang.
  const cb = useRef({ onClose, onError });
  cb.current = { onClose, onError };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.olt.terminalSession(ticket, id);
      setData(res.data);
    } catch (err: any) {
      cb.current.onError(err?.message || '');
      cb.current.onClose();
    } finally {
      setLoading(false);
    }
  }, [ticket, id]);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && cb.current.onClose();
    window.addEventListener('keydown', onKey);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      window.removeEventListener('keydown', onKey);
      document.body.style.overflow = prev;
    };
  }, []);

  // Putar ulang isi layar di terminal read-only (warna, --More--, backspace tampil seperti aslinya).
  useEffect(() => {
    if (!data || !containerRef.current) return;
    let cancelled = false;
    let ro: ResizeObserver | undefined;
    (async () => {
      const [{ Terminal: TerminalLib }, { FitAddon }] = await Promise.all([import('@xterm/xterm'), import('@xterm/addon-fit')]);
      if (cancelled || !containerRef.current) return;
      termRef.current?.dispose();
      containerRef.current.innerHTML = '';
      const term = new TerminalLib({
        disableStdin: true,
        cursorBlink: false,
        cursorStyle: 'bar',
        fontSize: 12,
        fontFamily: 'JetBrains Mono, Consolas, monospace',
        scrollback: 200_000,
        theme: { background: '#050505', foreground: '#e4e4e7', selectionBackground: 'rgba(16, 185, 129, 0.35)' },
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(containerRef.current);
      termRef.current = term;
      fitRef.current = fit;
      try {
        fit.fit();
      } catch {
        /* abaikan */
      }
      term.write(data.transcript || '\x1b[90m(Tidak ada isi layar yang terekam)\x1b[0m');
      ro = new ResizeObserver(() => {
        try {
          fit.fit();
        } catch {
          /* abaikan */
        }
      });
      ro.observe(containerRef.current);
    })();
    return () => {
      cancelled = true;
      ro?.disconnect();
    };
  }, [data]);

  useEffect(
    () => () => {
      termRef.current?.dispose();
      termRef.current = null;
    },
    []
  );

  const plain = () => (data ? transcriptToText(data.transcript) : '');

  const copyAll = () => {
    onActivity();
    navigator.clipboard
      ?.writeText(plain())
      .then(() => toast.success('Isi layar sesi disalin'))
      .catch(() => toast.error('Browser menolak akses clipboard'));
  };

  const download = () => {
    if (!data) return;
    onActivity();
    const header =
      `Sesi Terminal OLT\n` +
      `Pengguna : ${data.username} (${data.clientIp || '-'})\n` +
      `OLT      : ${data.oltId} ${data.protocol.toUpperCase()} ${data.host}:${data.port}\n` +
      `Sumber   : ${data.source === 'generator' ? 'Generator (Live Terminal)' : 'Terminal Telnet'}\n` +
      `Mulai    : ${data.startedAt}\n` +
      `Selesai  : ${data.endedAt || (data.active ? '(masih berjalan)' : '-')}\n` +
      `Ket.     : ${data.endReason || '-'}\n` +
      `${'-'.repeat(60)}\n`;
    const blob = new Blob([header + plain()], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `terminal-${data.oltId}-${data.username}-${data.startedAt.replace(/[:.]/g, '-')}.txt`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  const meta = (label: string, value: React.ReactNode) => (
    <div className="min-w-0">
      <div className="text-[10px] text-slate-400 dark:text-zinc-500 font-semibold">{label}</div>
      <div className="text-xs text-slate-800 dark:text-zinc-200 truncate">{value}</div>
    </div>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-0 sm:p-4" onMouseDown={onActivity} onWheel={onActivity}>
      <div className="absolute inset-0 bg-slate-900/60 backdrop-blur-sm" onClick={onClose} />
      <div className="relative w-full max-w-6xl h-full sm:h-[90dvh] flex flex-col bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-none sm:rounded-xl shadow-2xl overflow-hidden">
        <div className="p-4 border-b border-slate-200 dark:border-zinc-800 flex items-start gap-3">
          <Terminal className="w-5 h-5 text-emerald-500 mt-0.5" />
          <div className="flex-1 min-w-0">
            <h3 className="text-sm font-semibold text-slate-900 dark:text-white flex items-center gap-2">
              <span>
                Sesi {data?.username || ''} → {data?.oltId || ''}
              </span>
              {data && <SourceBadge s={data} />}
              {data && <StatusBadge s={data} />}
            </h3>
            {data && (
              <div className="mt-2 grid grid-cols-2 md:grid-cols-6 gap-3">
                {meta('Pengguna', `${data.username}${data.clientIp ? ` · ${data.clientIp}` : ''}`)}
                {meta(
                  'OLT',
                  <span className="inline-flex items-center gap-1">
                    <Server className="w-3 h-3" /> {data.protocol.toUpperCase()} {data.host}:{data.port}
                  </span>
                )}
                {meta('Mulai', fmtTime(data.startedAt))}
                {meta('Selesai', data.active ? 'Masih berjalan' : fmtTime(data.endedAt))}
                {meta('Durasi', fmtDuration(data, Date.now()))}
                {meta('Keterangan', <span title={data.endReason || ''}>{data.endReason || '—'}</span>)}
              </div>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            {data?.active && (
              <button
                type="button"
                onClick={load}
                title="Ambil isi layar terbaru"
                className="p-2 rounded-lg border border-slate-300 dark:border-zinc-700 text-slate-600 dark:text-zinc-300 hover:bg-slate-50 dark:hover:bg-zinc-800"
              >
                <RotateCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
              </button>
            )}
            <button
              type="button"
              onClick={copyAll}
              disabled={!data}
              title="Salin seluruh isi layar (teks polos)"
              className="p-2 rounded-lg border border-slate-300 dark:border-zinc-700 text-slate-600 dark:text-zinc-300 hover:bg-slate-50 dark:hover:bg-zinc-800 disabled:opacity-40"
            >
              <Copy className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={download}
              disabled={!data}
              title="Unduh sebagai .txt"
              className="p-2 rounded-lg border border-slate-300 dark:border-zinc-700 text-slate-600 dark:text-zinc-300 hover:bg-slate-50 dark:hover:bg-zinc-800 disabled:opacity-40"
            >
              <Download className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={onClose}
              title="Tutup"
              className="p-2 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-zinc-800"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>
        <div className="olt-terminal flex-1 min-h-0 bg-[#050505] relative">
          {loading && !data && (
            <div className="absolute inset-0 flex items-center justify-center text-xs text-zinc-400">Memuat isi layar...</div>
          )}
          <div ref={containerRef} className="absolute inset-0 p-2" />
        </div>
        {data?.truncated && (
          <div className="px-4 py-1.5 text-[11px] border-t border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300">
            Isi layar sesi ini melebihi batas rekam per sesi; bagian akhir tidak tersimpan.
          </div>
        )}
      </div>
    </div>
  );
};
