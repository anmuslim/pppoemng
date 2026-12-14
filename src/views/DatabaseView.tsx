import React, { useCallback, useEffect, useState } from 'react';
import { HardDrive, RefreshCw, CheckCircle2, XCircle, AlertTriangle, Server, Table2, Activity } from 'lucide-react';
import { api, DatabaseStatus } from '../api/client.ts';

/** Pengaturan > Status Database: koneksi MySQL, pool, dan tabel aplikasi (khusus superadmin). */

const TABLE_LABELS: Record<string, string> = {
  users: 'Pengguna aplikasi',
  routers: 'Router MikroTik',
  audit_logs: 'Riwayat aktivitas',
  recent_events: 'Event sesi PPPoE',
  demo_data: 'Data router demo',
  olt_data: 'Aktivasi OLT (OLT, area, template, shortcut, speed)',
};

function fmtBytes(n?: number) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = n;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${u[i]}`;
}

function fmtUptime(sec?: number) {
  if (sec === undefined) return '—';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return d > 0 ? `${d} hari ${h} jam` : h > 0 ? `${h} jam ${m} mnt` : `${m} mnt`;
}

function fmtTime(iso?: string | null) {
  if (!iso) return '—';
  const d = new Date(iso.includes('T') ? iso : iso.replace(' ', 'T'));
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString('id-ID');
}

const Card: React.FC<{ title: string; icon: React.ReactNode; children: React.ReactNode; className?: string }> = ({
  title,
  icon,
  children,
  className = '',
}) => (
  <div className={`bg-white dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-xl shadow-xs ${className}`}>
    <div className="px-4 py-3 border-b border-slate-200 dark:border-zinc-800 flex items-center gap-2">
      <span className="text-slate-400 dark:text-zinc-500">{icon}</span>
      <h3 className="text-sm font-semibold text-slate-800 dark:text-zinc-100">{title}</h3>
    </div>
    <div className="p-4">{children}</div>
  </div>
);

const Row: React.FC<{ label: string; value: React.ReactNode; mono?: boolean }> = ({ label, value, mono }) => (
  <div className="flex items-start justify-between gap-4 py-1.5 text-xs">
    <span className="text-slate-500 dark:text-zinc-400">{label}</span>
    <span className={`text-right text-slate-800 dark:text-zinc-200 font-medium break-all ${mono ? 'font-mono' : ''}`}>{value}</span>
  </div>
);

export const DatabaseView: React.FC = () => {
  const [status, setStatus] = useState<DatabaseStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [auto, setAuto] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.system.database();
      setStatus(res.data);
      setError('');
    } catch (err: any) {
      setError(err?.message || 'Gagal memuat status database.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  useEffect(() => {
    if (!auto) return;
    const t = window.setInterval(load, 15_000);
    return () => window.clearInterval(t);
  }, [auto, load]);

  const s = status;
  const missing = s?.tables.filter((t) => !t.exists) || [];
  const writeProblem = !!s && s.app.failedWrites > 0 && !!s.app.lastWriteError;

  return (
    <div className="space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-slate-900 dark:text-white flex items-center gap-2">
            <HardDrive className="w-5 h-5 text-sky-500" />
            <span>Status Database</span>
          </h2>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mt-0.5">
            Semua data aplikasi (pengguna, router, riwayat, Aktivasi OLT) disimpan di MySQL
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-zinc-400 select-none cursor-pointer">
            <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} className="accent-sky-600" />
            Perbarui otomatis (15 dtk)
          </label>
          <button
            onClick={load}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg bg-sky-600 hover:bg-sky-500 text-white disabled:opacity-60 transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Tes Koneksi
          </button>
        </div>
      </div>

      {error && (
        <div className="p-3 rounded-lg border border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/40 text-xs text-rose-700 dark:text-rose-300">
          {error}
        </div>
      )}

      {s && (
        <>
          {/* Ringkasan koneksi */}
          <div
            className={`p-4 rounded-xl border flex flex-col sm:flex-row sm:items-center gap-3 ${
              s.connected
                ? 'border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/30'
                : 'border-rose-200 dark:border-rose-900/60 bg-rose-50 dark:bg-rose-950/30'
            }`}
          >
            {s.connected ? (
              <CheckCircle2 className="w-8 h-8 text-emerald-500 shrink-0" />
            ) : (
              <XCircle className="w-8 h-8 text-rose-500 shrink-0" />
            )}
            <div className="flex-1 min-w-0">
              <p className={`text-sm font-semibold ${s.connected ? 'text-emerald-800 dark:text-emerald-300' : 'text-rose-800 dark:text-rose-300'}`}>
                {s.connected ? 'Terhubung ke MySQL' : 'Tidak terhubung ke MySQL'}
              </p>
              <p className="text-xs text-slate-600 dark:text-zinc-400 mt-0.5 break-all">
                {s.connected
                  ? `${s.server.user}@${s.server.host}:${s.server.port} / ${s.server.database} · respons ${s.latencyMs} ms`
                  : s.error || 'Periksa layanan MySQL dan pengaturan DB_* di file .env server.'}
              </p>
              {s.connected && s.error && <p className="text-xs text-amber-700 dark:text-amber-300 mt-1">{s.error}</p>}
            </div>
            <span className="text-[11px] text-slate-500 dark:text-zinc-500">Dicek {fmtTime(s.checkedAt)}</span>
          </div>

          {!s.connected && (
            <div className="p-3 rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 text-xs text-amber-800 dark:text-amber-300 flex gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span>
                Aplikasi tetap menampilkan data terakhir yang dimuat, tetapi perubahan (tambah/ubah/hapus) akan gagal sampai
                database tersambung kembali. Koneksi dicoba ulang otomatis.
              </span>
            </div>
          )}

          {writeProblem && (
            <div className="p-3 rounded-lg border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 text-xs text-amber-800 dark:text-amber-300 flex gap-2">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <span className="break-all">
                {s.app.failedWrites} penulisan latar belakang gagal sejak aplikasi berjalan. Terakhir ({fmtTime(s.app.lastWriteError!.at)}):{' '}
                {s.app.lastWriteError!.message}
              </span>
            </div>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
            <Card title="Server MySQL" icon={<Server className="w-4 h-4" />}>
              <Row label="Host" value={`${s.server.host}:${s.server.port}`} mono />
              <Row label="Database" value={s.server.database} mono />
              <Row label="User" value={s.server.user} mono />
              <Row label="Versi" value={s.version || '—'} />
              <Row label="Uptime server" value={fmtUptime(s.uptimeSec)} />
              <Row label="Charset" value={s.charset || '—'} />
            </Card>

            <Card title="Koneksi" icon={<Activity className="w-4 h-4" />}>
              <Row label="Waktu respons" value={s.latencyMs !== undefined ? `${s.latencyMs} ms` : '—'} />
              <Row label="Pool aplikasi (terbuka / maks)" value={`${s.pool.open} / ${s.pool.size}`} />
              <Row label="Koneksi menganggur" value={s.pool.idle} />
              <Row label="Antrean menunggu koneksi" value={s.pool.queued} />
              <Row
                label="Koneksi di server (semua aplikasi)"
                value={s.threadsConnected !== undefined ? `${s.threadsConnected}${s.maxConnections ? ` / ${s.maxConnections}` : ''}` : '—'}
              />
            </Card>

            <Card title="Aplikasi" icon={<HardDrive className="w-4 h-4" />}>
              <Row label="Penyimpanan" value="MySQL (tanpa file JSON)" />
              <Row label="Penulisan dalam antrean" value={s.app.pendingWrites} />
              <Row
                label="Penulisan gagal"
                value={<span className={s.app.failedWrites ? 'text-rose-600 dark:text-rose-400' : ''}>{s.app.failedWrites}</span>}
              />
              <Row label="Data OLT terakhir dibaca" value={fmtTime(s.app.oltLastLoadedAt)} />
              <Row label="Di memori" value={`${s.app.cached.users} user · ${s.app.cached.routers} router`} />
            </Card>
          </div>

          <Card title="Tabel Aplikasi" icon={<Table2 className="w-4 h-4" />} className="overflow-hidden">
            {missing.length > 0 && s.connected && (
              <p className="mb-3 text-xs text-amber-700 dark:text-amber-300">
                Tabel belum ada: {missing.map((t) => t.name).join(', ')}. Jalankan <code className="font-mono">npm run db:init</code> lalu
                restart aplikasi.
              </p>
            )}
            <div className="overflow-x-auto -mx-4 -mb-4">
              <table className="w-full text-xs">
                <thead>
                  <tr className="text-left text-slate-500 dark:text-zinc-400 border-b border-slate-200 dark:border-zinc-800 bg-slate-50 dark:bg-zinc-900/60">
                    <th className="px-4 py-2 font-medium">Tabel</th>
                    <th className="px-4 py-2 font-medium">Isi</th>
                    <th className="px-4 py-2 font-medium text-right">Baris</th>
                    <th className="px-4 py-2 font-medium text-right">Ukuran</th>
                    <th className="px-4 py-2 font-medium">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {s.tables.map((t) => (
                    <tr key={t.name} className="border-b last:border-0 border-slate-100 dark:border-zinc-800/70">
                      <td className="px-4 py-2 font-mono text-slate-800 dark:text-zinc-200">{t.name}</td>
                      <td className="px-4 py-2 text-slate-600 dark:text-zinc-400">{TABLE_LABELS[t.name] || '—'}</td>
                      <td className="px-4 py-2 text-right tabular-nums text-slate-800 dark:text-zinc-200">
                        {t.exists ? (t.rows ?? 0).toLocaleString('id-ID') : '—'}
                      </td>
                      <td className="px-4 py-2 text-right tabular-nums text-slate-600 dark:text-zinc-400">
                        {t.exists ? fmtBytes(t.sizeBytes) : '—'}
                      </td>
                      <td className="px-4 py-2">
                        {!s.connected ? (
                          <span className="text-slate-400 dark:text-zinc-500">—</span>
                        ) : t.exists ? (
                          <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                            <CheckCircle2 className="w-3.5 h-3.5" /> OK
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1 text-amber-600 dark:text-amber-400">
                            <AlertTriangle className="w-3.5 h-3.5" /> Belum ada
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Card>

          <p className="text-[11px] text-slate-500 dark:text-zinc-500">
            Pengaturan koneksi diubah lewat file <code className="font-mono">.env</code> di server (DB_HOST, DB_PORT, DB_USER, DB_PASSWORD,
            DB_NAME), lalu restart aplikasi. Data Aktivasi OLT dibaca ulang dari tabel <code className="font-mono">olt_data</code> setiap kali
            menu dibuka, jadi perubahan lewat phpMyAdmin langsung tampil.
          </p>
        </>
      )}

      {!s && loading && (
        <div className="h-0.5 w-full bg-slate-100 dark:bg-zinc-900 overflow-hidden rounded">
          <div className="h-full bg-gradient-to-r from-sky-500 via-indigo-500 to-sky-400 animate-progress-indeterminate" />
        </div>
      )}
    </div>
  );
};
