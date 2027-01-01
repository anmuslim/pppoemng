import React, { useState } from 'react';
import { Link2, Loader2 } from 'lucide-react';
import { tellParent } from '../embed.ts';
import { useAuth } from '../context/AuthContext.tsx';

const inputClass =
  'w-full px-3 py-2.5 bg-slate-50 dark:bg-zinc-800 border border-slate-300 dark:border-zinc-700 rounded-xl text-sm text-slate-900 dark:text-white focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500 focus:outline-hidden';

/** Pengganti halaman login saat GAMAN dibuka di dalam Whusnet. */
export const SsoView: React.FC = () => {
  const { sso, linkSso } = useAuth();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      await linkSso(username, password);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Gagal menghubungkan akun.');
      setBusy(false);
    }
  };

  return (
    <div className="min-h-dvh flex items-center justify-center p-4 bg-slate-50 dark:bg-zinc-950 text-slate-900 dark:text-zinc-100">
      <div className="w-full max-w-sm p-6 rounded-2xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900">
        {sso?.kind === 'link' ? (
          <form onSubmit={submit} className="space-y-4">
            <div>
              <h1 className="text-base font-bold">{sso.linked ? 'Masuk ke GAMAN NOC' : 'Hubungkan akun GAMAN Anda'}</h1>
              <p className="mt-1 text-xs text-slate-500 dark:text-zinc-400">
                {sso.name ? `Halo ${sso.name}. ` : ''}{sso.linked
                  ? 'Demi keamanan, masukkan akun GAMAN Anda setiap kali login ke Whusnet.'
                  : 'Masukkan akun GAMAN Anda untuk menghubungkannya ke Whusnet.'}
              </p>
            </div>
            <label className="block text-xs font-medium space-y-1">
              <span>Username GAMAN</span>
              <input className={inputClass} type="text" autoComplete="username" required value={username} onChange={(e) => setUsername(e.target.value)} />
            </label>
            <label className="block text-xs font-medium space-y-1">
              <span>Password GAMAN</span>
              <input className={inputClass} type="password" autoComplete="current-password" required value={password} onChange={(e) => setPassword(e.target.value)} />
            </label>
            {error && (
              <p role="alert" className="text-xs text-rose-600 dark:text-rose-400">
                {error}
              </p>
            )}
            <button
              type="submit"
              disabled={busy}
              className="w-full flex items-center justify-center gap-2 py-2.5 rounded-xl bg-sky-600 hover:bg-sky-700 disabled:opacity-60 text-white text-sm font-semibold"
            >
              {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Link2 className="w-4 h-4" />}
              {sso.linked ? 'Masuk' : 'Hubungkan'}
            </button>
          </form>
        ) : (
          <div role="alert">
            <h1 className="text-base font-bold">Tidak dapat membuka GAMAN NOC</h1>
            <p className="mt-1 text-sm text-slate-600 dark:text-zinc-400">
              {sso?.message || 'Sesi GAMAN sudah berakhir. Muat ulang halaman untuk masuk lagi.'}
            </p>
            <button
              type="button"
              onClick={() => tellParent({ type: 'gaman:reload' })}
              className="mt-4 px-4 py-2 rounded-xl bg-sky-600 hover:bg-sky-700 text-white text-sm font-semibold"
            >
              Coba lagi
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
