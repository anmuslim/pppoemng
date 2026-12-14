import React, { useEffect, useRef, useState } from 'react';
import { DatabaseZap, Loader2 } from 'lucide-react';

interface HealthDb {
  ready: boolean;
  connected: boolean;
  downSince: string | null;
  problem: string | null;
}

/**
 * Banner status database. Aplikasi tetap bisa dibuka saat MySQL putus; banner ini menjelaskan
 * kenapa data tidak bisa disimpan / login belum bisa, dan hilang sendiri saat koneksi pulih.
 * Saat database baru siap, memicu event 'db:ready' agar sesi login dimuat ulang.
 */
export const DbStatusBanner: React.FC = () => {
  const [db, setDb] = useState<HealthDb | null>(null);
  const [serverDown, setServerDown] = useState(false);
  const wasReady = useRef<boolean | null>(null);

  useEffect(() => {
    let timer: number | undefined;
    let stopped = false;
    const check = async () => {
      let next = 15_000;
      try {
        const res = await fetch('/api/health', { cache: 'no-store' });
        const json = await res.json();
        const d: HealthDb | undefined = json?.database;
        if (d) {
          setDb(d);
          setServerDown(false);
          if (wasReady.current === false && d.ready) window.dispatchEvent(new Event('db:ready'));
          wasReady.current = d.ready;
          if (!d.ready || !d.connected) next = 5_000;
        }
      } catch {
        setServerDown(true);
        next = 5_000;
      }
      if (!stopped) timer = window.setTimeout(check, next);
    };
    check();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
    };
  }, []);

  if (serverDown) {
    return (
      <div role="alert" className="bg-rose-50 dark:bg-rose-950/40 border-b border-rose-200 dark:border-rose-900 px-3 sm:px-6 py-2 flex items-center gap-2 text-xs text-rose-800 dark:text-rose-200">
        <Loader2 className="w-4 h-4 shrink-0 animate-spin" />
        <span>Server aplikasi tidak merespons. Mencoba lagi...</span>
      </div>
    );
  }
  if (!db || (db.ready && db.connected)) return null;

  const since = db.downSince ? new Date(db.downSince).toLocaleTimeString('id-ID') : null;
  return (
    <div role="alert" className="bg-amber-50 dark:bg-amber-950/40 border-b border-amber-200 dark:border-amber-900 px-3 sm:px-6 py-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-amber-800 dark:text-amber-200">
      <DatabaseZap className="w-4 h-4 shrink-0" />
      <span className="font-semibold">{db.ready ? 'Database terputus' : 'Database belum tersambung'}</span>
      <span className="flex-1 min-w-[12rem]">
        {db.ready
          ? 'Data yang tampil adalah data terakhir; perubahan tidak dapat disimpan sampai koneksi pulih.'
          : 'Login dan data belum tersedia.'}{' '}
        {db.problem && <span className="opacity-90">Penyebab: {db.problem}</span>}
      </span>
      <span className="inline-flex items-center gap-1 opacity-80">
        <Loader2 className="w-3.5 h-3.5 animate-spin" />
        Menyambung ulang otomatis{since ? ` · sejak ${since}` : ''}
      </span>
    </div>
  );
};
