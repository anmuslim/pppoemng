import React, { useCallback, useEffect, useRef, useState } from 'react';
import { setBusy } from '../../embed.ts';
import type { Terminal as XTerm } from '@xterm/xterm';
import type { FitAddon as XFitAddon } from '@xterm/addon-fit';
import { Terminal, PlugZap, Unplug, Trash2, Copy, KeyRound, Lock, Server } from './Icons.tsx';
import { useAuth } from '../../context/AuthContext.tsx';
import { useToast } from '../../components/common/Toast.tsx';
import { api, getStoredToken } from '../../api/client.ts';
import type { OLTConfig } from './types.ts';
import { OltTerminalLogs } from './OltTerminalLogs.tsx';

/**
 * Tab "Terminal Telnet": terminal CLI OLT interaktif penuh (ketik langsung dari keyboard,
 * seperti klien telnet/PuTTY). Untuk membuka tab ini pengguna wajib memasukkan ulang login
 * aplikasi; server memberi tiket yang diwajibkan oleh WebSocket mode 'interactive'.
 *
 * Komponen ini selalu tetap ter-mount selama halaman OLT pernah dibuka (disembunyikan saja),
 * sehingga sesi Telnet & isi layar tidak hilang saat pindah tab / menu.
 * 3 menit tanpa aksi pengguna -> sesi diputus & tab dikunci kembali (server juga menegakkan 3 menit).
 * Setiap sesi direkam di server; daftar & isi layarnya bisa dilihat di "Log Sesi".
 */

const IDLE_MS = 3 * 60_000;
type ConnStatus = 'offline' | 'connecting' | 'connected';

/** Echo lokal bila OLT tidak meng-echo sendiri (tidak mengirim WILL ECHO). */
const localEcho = (d: string) =>
  d
    .replace(/\x7f/g, '\b \b')
    .replace(/\r/g, '\r\n')
    .replace(/\x1b\[[0-9;]*[A-Za-z~]/g, '')
    .replace(/[\x00-\x07\x0b\x0c\x0e-\x1f]/g, '');

const fmtLeft = (ms: number) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};

interface Props {
  /** true bila tab ini sedang tampil. */
  active: boolean;
  oltConfigs: Record<string, OLTConfig>;
}

export const OltTelnetTerminal: React.FC<Props> = ({ active, oltConfigs }) => {
  const { user } = useAuth();
  const toast = useToast();

  // ---- Gerbang login ----
  const [ticket, setTicket] = useState<string | null>(null);
  const ticketRef = useRef<string | null>(null);
  const [gateUser, setGateUser] = useState('');
  const [gatePass, setGatePass] = useState('');
  const [gateBusy, setGateBusy] = useState(false);
  const [gateError, setGateError] = useState('');
  const [lockReason, setLockReason] = useState('');

  // ---- Koneksi ----
  const [oltId, setOltId] = useState('');
  const [protocol, setProtocol] = useState<'telnet' | 'ssh'>('telnet');
  const [port, setPort] = useState('23');
  const [status, setStatus] = useState<ConnStatus>('offline');
  const [fontSize, setFontSize] = useState(13);
  const [idleLeft, setIdleLeft] = useState(IDLE_MS);
  const [view, setView] = useState<'terminal' | 'logs'>('terminal');

  const statusRef = useRef<ConnStatus>('offline');
  const remoteEchoRef = useRef(true);
  const lastErrorRef = useRef('');
  const wsRef = useRef<WebSocket | null>(null);
  const termRef = useRef<XTerm | null>(null);
  const fitRef = useRef<XFitAddon | null>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const lastActivityRef = useRef(Date.now());

  const setConn = (s: ConnStatus) => {
    statusRef.current = s;
    setStatus(s);
  };

  // Whusnet meminta konfirmasi sebelum meninggalkan halaman selama sesi terhubung.
  useEffect(() => {
    setBusy('telnet', status === 'connected');
    return () => setBusy('telnet', false);
  }, [status]);

  // Pilih OLT pertama bila belum ada / OLT terpilih sudah dihapus.
  useEffect(() => {
    const keys = Object.keys(oltConfigs);
    if (keys.length && (!oltId || !oltConfigs[oltId])) setOltId(keys[0]);
  }, [oltConfigs, oltId]);

  const markActivity = useCallback(() => {
    lastActivityRef.current = Date.now();
    setIdleLeft(IDLE_MS);
  }, []);

  const send = useCallback((obj: unknown) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }, []);

  const closeWs = useCallback(() => {
    const ws = wsRef.current;
    wsRef.current = null;
    if (ws) {
      try {
        ws.close(1000, 'client');
      } catch {
        /* abaikan */
      }
    }
    statusRef.current = 'offline';
    setStatus('offline');
  }, []);

  const lock = useCallback(
    (reason: string) => {
      closeWs();
      ticketRef.current = null;
      setTicket(null);
      setGatePass('');
      setLockReason(reason);
      try {
        termRef.current?.reset();
      } catch {
        /* abaikan */
      }
    },
    [closeWs]
  );

  const doFit = useCallback(() => {
    const el = containerRef.current;
    const fit = fitRef.current;
    if (!el || !fit || el.offsetWidth === 0 || el.offsetHeight === 0) return;
    try {
      fit.fit();
    } catch {
      /* abaikan */
    }
  }, []);

  // ---- Inisialisasi xterm (sekali, setelah pertama kali dibuka kuncinya) ----
  useEffect(() => {
    if (!ticket || termRef.current || !containerRef.current) return;
    let cancelled = false;
    (async () => {
      // Dimuat dari paket npm (bukan CDN) agar tetap jalan di jaringan NOC tanpa internet.
      const [{ Terminal: TerminalLib }, { FitAddon }] = await Promise.all([
        import('@xterm/xterm'),
        import('@xterm/addon-fit'),
      ]);
      if (cancelled || termRef.current || !containerRef.current) return;
      const term = new TerminalLib({
        cursorBlink: true,
        fontSize,
        fontFamily: 'JetBrains Mono, Consolas, monospace',
        scrollback: 5000,
        theme: {
          background: '#050505',
          foreground: '#e4e4e7',
          cursor: '#10b981',
          selectionBackground: 'rgba(16, 185, 129, 0.35)',
        },
      });
      const fit = new FitAddon();
      term.loadAddon(fit);
      term.open(containerRef.current);
      termRef.current = term;
      fitRef.current = fit;

      // Ketikan keyboard dikirim apa adanya (Enter, Tab, panah, Ctrl+C, Ctrl+Z, dst.).
      term.onData((data) => {
        if (statusRef.current !== 'connected') return;
        const ws = wsRef.current;
        if (!ws || ws.readyState !== WebSocket.OPEN) return;
        markActivity();
        if (!remoteEchoRef.current) term.write(localEcho(data));
        ws.send(JSON.stringify({ type: 'input', data }));
      });
      term.onResize(({ cols, rows }) => send({ type: 'resize', cols, rows }));

      // Ctrl+Shift+C = salin seleksi (Ctrl+C tetap dikirim ke OLT sebagai interrupt).
      term.attachCustomKeyEventHandler((e) => {
        if (e.type === 'keydown' && e.ctrlKey && e.shiftKey && (e.key === 'C' || e.key === 'c')) {
          const sel = term.getSelection();
          if (sel) navigator.clipboard?.writeText(sel).catch(() => undefined);
          return false;
        }
        return true;
      });

      term.writeln('\x1b[1;36mTerminal Telnet OLT\x1b[0m — pilih OLT lalu klik \x1b[1;32mConnect\x1b[0m.');
      term.writeln('\x1b[90mKetik langsung dari keyboard. Ctrl+Shift+C = salin, Ctrl+V / klik kanan = tempel.\x1b[0m');
      term.writeln('\x1b[90mSesi diputus otomatis setelah 3 menit tanpa aktivitas.\x1b[0m\r\n');
      requestAnimationFrame(doFit);
    })();
    return () => {
      cancelled = true;
    };
    // fontSize hanya nilai awal; perubahan berikutnya diterapkan oleh efek di bawah.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticket, doFit, markActivity, send]);

  // Ukuran mengikuti kontainer & font.
  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => doFit());
    ro.observe(el);
    return () => ro.disconnect();
  }, [doFit]);

  useEffect(() => {
    if (termRef.current) termRef.current.options.fontSize = fontSize;
    requestAnimationFrame(doFit);
  }, [fontSize, doFit]);

  // Saat tab tampil kembali: ukur ulang & fokuskan keyboard ke terminal.
  useEffect(() => {
    if (!active || !ticket || view !== 'terminal') return;
    const id = requestAnimationFrame(() => {
      doFit();
      termRef.current?.focus();
    });
    return () => cancelAnimationFrame(id);
  }, [active, ticket, view, doFit]);

  // ---- Batas idle 3 menit (tetap berjalan walau pengguna pindah menu) ----
  useEffect(() => {
    if (!ticket) return;
    const t = setInterval(() => {
      const left = IDLE_MS - (Date.now() - lastActivityRef.current);
      if (left <= 0) {
        lock(
          statusRef.current !== 'offline'
            ? 'Sesi Telnet diputus otomatis karena 3 menit tanpa aktivitas.'
            : 'Terminal dikunci kembali karena 3 menit tanpa aktivitas.'
        );
      } else {
        setIdleLeft(left);
      }
    }, 1000);
    return () => clearInterval(t);
  }, [ticket, lock]);

  // Bersihkan saat logout / halaman OLT benar-benar dilepas.
  useEffect(
    () => () => {
      try {
        wsRef.current?.close();
      } catch {
        /* abaikan */
      }
      wsRef.current = null;
      try {
        termRef.current?.dispose();
      } catch {
        /* abaikan */
      }
      termRef.current = null;
      fitRef.current = null;
    },
    []
  );

  // ---- Aksi ----
  const unlock = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!gateUser.trim() || !gatePass) {
      setGateError('Username dan password wajib diisi.');
      return;
    }
    setGateBusy(true);
    setGateError('');
    try {
      const res = await api.olt.unlockTerminal({ username: gateUser.trim(), password: gatePass });
      ticketRef.current = res.data.ticket;
      setTicket(res.data.ticket);
      setGatePass('');
      setLockReason('');
      markActivity();
    } catch (err: any) {
      setGateError(err?.message || 'Gagal memverifikasi login.');
    } finally {
      setGateBusy(false);
    }
  };

  const connect = () => {
    if (!ticketRef.current) return;
    if (!oltId || !oltConfigs[oltId]) return toast.error('Pilih OLT terlebih dahulu');
    const token = getStoredToken();
    if (!token) return toast.error('Sesi login tidak ditemukan. Silakan login ulang.');

    markActivity();
    closeWs();
    setConn('connecting');
    remoteEchoRef.current = true;
    lastErrorRef.current = '';

    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/ws/olt-terminal`);
    wsRef.current = ws;
    const isCurrent = () => wsRef.current === ws;
    const targetPort = port.trim() || (protocol === 'ssh' ? '22' : '23');

    ws.onopen = () => {
      const term = termRef.current;
      ws.send(JSON.stringify({ type: 'auth', token, mode: 'interactive', ticket: ticketRef.current }));
      ws.send(
        JSON.stringify({ type: 'connect', oltId, protocol, port: targetPort, cols: term?.cols, rows: term?.rows })
      );
    };
    ws.onmessage = (e) => {
      if (!isCurrent()) return;
      let d: any;
      try {
        d = JSON.parse(e.data);
      } catch {
        return;
      }
      if (d.type === 'connection_status') {
        setConn(d.connected ? 'connected' : 'offline');
        if (d.connected) termRef.current?.focus();
      } else if (d.type === 'data' || d.type === 'status') {
        termRef.current?.write(d.data || '');
      } else if (d.type === 'echo') {
        remoteEchoRef.current = Boolean(d.remote);
      } else if (d.type === 'error') {
        lastErrorRef.current = d.message || '';
        termRef.current?.writeln(`\r\n\x1b[1;31m[DITOLAK: ${d.message}]\x1b[0m`);
      }
    };
    ws.onerror = () => {
      if (!isCurrent()) return;
      termRef.current?.writeln('\r\n\x1b[1;31m[WEBSOCKET ERROR: Gagal terhubung ke server]\x1b[0m');
    };
    ws.onclose = (ev) => {
      if (!isCurrent()) return;
      wsRef.current = null;
      setConn('offline');
      if (ev.code === 4003) {
        lock(lastErrorRef.current || 'Verifikasi terminal tidak berlaku lagi. Masukkan ulang login aplikasi.');
      } else if (ev.reason === 'idle') {
        termRef.current?.writeln('\x1b[33m[Sesi Telnet diputus otomatis: 3 menit tanpa ketikan di terminal]\x1b[0m\r\n');
      } else {
        termRef.current?.writeln('\r\n\x1b[33m[SESI TERMINAL DITUTUP]\x1b[0m\r\n');
      }
    };
  };

  const disconnect = () => {
    markActivity();
    closeWs();
    termRef.current?.writeln('\r\n\x1b[33m[DISCONNECTED]\x1b[0m\r\n');
  };

  const autoLogin = () => {
    markActivity();
    send({ type: 'autologin' });
    termRef.current?.focus();
  };

  const copySelection = () => {
    markActivity();
    const sel = termRef.current?.getSelection();
    if (!sel) return toast.info('Blok/seleksi teks di terminal terlebih dahulu');
    navigator.clipboard
      ?.writeText(sel)
      .then(() => toast.success('Teks terseleksi berhasil disalin'))
      .catch(() => toast.error('Browser menolak akses clipboard'));
  };

  const clearScreen = () => {
    markActivity();
    termRef.current?.clear();
    termRef.current?.focus();
  };

  const connected = status === 'connected';
  const busy = status !== 'offline';
  const oltIds = Object.keys(oltConfigs);
  const btn =
    'px-2.5 py-1 border rounded-md text-[11px] font-semibold flex items-center gap-1 transition-colors disabled:opacity-40';

  return (
    <div className="space-y-3">
      {/* Gerbang login: wajib memasukkan ulang login aplikasi */}
      {!ticket && (
        <div className="max-w-md mx-auto mt-6 rounded-xl border border-slate-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 p-6 shadow-xs">
          <div className="flex items-center gap-2 mb-1">
            <Lock className="w-4 h-4 text-amber-500" />
            <h3 className="text-sm font-semibold text-slate-900 dark:text-white">Terminal Telnet terkunci</h3>
          </div>
          <p className="text-xs text-slate-500 dark:text-zinc-400 mb-4">
            Masukkan login aplikasi GAMAN NOC
            {user?.username ? (
              <>
                {' '}(akun <span className="font-mono font-semibold">{user.username}</span>)
              </>
            ) : null}{' '}
            untuk membuka terminal OLT.
          </p>
          {lockReason && (
            <div className="mb-3 px-3 py-2 rounded-lg text-xs border border-amber-200 dark:border-amber-900/60 bg-amber-50 dark:bg-amber-950/30 text-amber-800 dark:text-amber-300">
              {lockReason}
            </div>
          )}
          <form onSubmit={unlock} className="space-y-3" autoComplete="on">
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-300 mb-1" htmlFor="olt-term-user">
                Username
              </label>
              <input
                id="olt-term-user"
                autoComplete="username"
                value={gateUser}
                onChange={(e) => setGateUser(e.target.value)}
                className="w-full px-3 py-2 rounded-lg text-xs outline-none border bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-700 dark:text-zinc-300 mb-1" htmlFor="olt-term-pass">
                Password
              </label>
              <input
                id="olt-term-pass"
                type="password"
                autoComplete="current-password"
                value={gatePass}
                onChange={(e) => setGatePass(e.target.value)}
                className="w-full px-3 py-2 rounded-lg text-xs outline-none border bg-white dark:bg-zinc-800 border-slate-300 dark:border-zinc-700 text-slate-900 dark:text-white focus:ring-2 focus:ring-sky-500/20 focus:border-sky-500"
              />
            </div>
            {gateError && <p className="text-xs text-rose-600 dark:text-rose-400">{gateError}</p>}
            <button
              type="submit"
              disabled={gateBusy}
              className="w-full py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold disabled:opacity-50"
            >
              {gateBusy ? 'Memverifikasi...' : 'Buka Terminal'}
            </button>
          </form>
        </div>
      )}

      {ticket && (
        <div className="flex items-center gap-1 p-1 w-fit bg-slate-100 dark:bg-zinc-900 border border-slate-200 dark:border-zinc-800 rounded-lg">
          {(
            [
              ['terminal', 'Terminal'],
              ['logs', 'Log Sesi'],
            ] as const
          ).map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => {
                markActivity();
                setView(id);
              }}
              className={`px-3 py-1.5 rounded-md text-xs font-medium flex items-center gap-1.5 ${
                view === id
                  ? 'bg-white dark:bg-zinc-800 text-sky-600 dark:text-sky-400 shadow-2xs'
                  : 'text-slate-600 dark:text-zinc-400 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <span>{label}</span>
              {id === 'terminal' && connected && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />}
            </button>
          ))}
        </div>
      )}

      {ticket && view === 'logs' && (
        <OltTerminalLogs ticket={ticket} visible={active && view === 'logs'} onActivity={markActivity} />
      )}

      {/* Terminal: tetap ter-mount (disembunyikan saat terkunci / melihat log) agar xterm & sesi tidak hilang */}
      <section
        className={`olt-terminal rounded-xl border border-zinc-800 bg-[#050505] overflow-hidden flex flex-col ${
          ticket && view === 'terminal' ? '' : 'hidden'
        }`}
      >
        <div className="p-2.5 border-b border-zinc-800 bg-zinc-950 flex flex-wrap items-center gap-2">
          <div className="flex items-center gap-2 mr-auto min-w-0">
            <span
              className={`shrink-0 w-2.5 h-2.5 rounded-full ${
                connected ? 'bg-emerald-500' : status === 'connecting' ? 'bg-amber-500 animate-pulse' : 'bg-red-500'
              }`}
            />
            <span className="text-[11px] font-semibold text-emerald-400 truncate">
              {connected ? `Terhubung: ${oltId}` : status === 'connecting' ? 'Menyambungkan...' : 'Offline'}
            </span>
            {ticket && (
              <span
                title="Sesi diputus & terminal dikunci otomatis bila tidak ada aktivitas"
                className={`text-[10px] px-1.5 py-0.5 rounded-md font-mono border ${
                  idleLeft <= 30_000
                    ? 'bg-rose-950/60 text-rose-300 border-rose-800/60'
                    : 'bg-zinc-800 text-zinc-400 border-zinc-700'
                }`}
              >
                idle {fmtLeft(idleLeft)}
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            <Server className="w-3.5 h-3.5 text-zinc-500" />
            <select
              value={oltId}
              disabled={busy}
              onChange={(e) => {
                markActivity();
                setOltId(e.target.value);
              }}
              className="max-w-[220px] bg-zinc-900 border border-zinc-700 rounded px-2 py-1 text-[11px] text-white outline-none disabled:opacity-50"
            >
              {oltIds.length === 0 && <option value="">Belum ada OLT</option>}
              {oltIds.map((id) => (
                <option key={id} value={id}>
                  {oltConfigs[id]?.code || id}
                </option>
              ))}
            </select>
            <select
              value={protocol}
              disabled={busy}
              onChange={(e) => {
                const p = e.target.value as 'telnet' | 'ssh';
                markActivity();
                setProtocol(p);
                setPort(p === 'ssh' ? '22' : '23');
              }}
              className="bg-zinc-900 border border-zinc-700 rounded px-2 py-1 text-[11px] text-white outline-none disabled:opacity-50"
            >
              <option value="telnet">Telnet</option>
              <option value="ssh">SSH</option>
            </select>
            <input
              value={port}
              disabled={busy}
              onChange={(e) => setPort(e.target.value.replace(/\D/g, '').slice(0, 5))}
              title="Port"
              className="w-14 bg-zinc-900 border border-zinc-700 rounded px-2 py-1 text-[11px] text-white font-mono outline-none disabled:opacity-50"
            />
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {!busy ? (
              <button
                type="button"
                onClick={connect}
                disabled={!oltId}
                className={`${btn} bg-emerald-600 border-emerald-600 text-white hover:bg-emerald-500`}
              >
                <PlugZap className="w-3 h-3" />
                <span>Connect</span>
              </button>
            ) : (
              <button type="button" onClick={disconnect} className={`${btn} bg-rose-600 border-rose-600 text-white hover:bg-rose-500`}>
                <Unplug className="w-3 h-3" />
                <span>{status === 'connecting' ? 'Batal' : 'Disconnect'}</span>
              </button>
            )}
            <button
              type="button"
              onClick={autoLogin}
              disabled={!connected}
              title="Kirim username & password OLT yang tersimpan"
              className={`${btn} bg-zinc-800 border-zinc-700 text-amber-400 hover:bg-zinc-700`}
            >
              <KeyRound className="w-3 h-3" />
              <span>Login OLT</span>
            </button>
            <button type="button" onClick={copySelection} className={`${btn} bg-zinc-800 border-zinc-700 text-zinc-300 hover:bg-zinc-700`}>
              <Copy className="w-3 h-3" />
              <span>Salin</span>
            </button>
            <button type="button" onClick={clearScreen} className={`${btn} bg-zinc-800 border-zinc-700 text-zinc-300 hover:bg-zinc-700`}>
              <Trash2 className="w-3 h-3" />
              <span>Clear</span>
            </button>
            <div className="flex items-center rounded-md border border-zinc-700 overflow-hidden">
              <button
                type="button"
                onClick={() => setFontSize((f) => Math.max(9, f - 1))}
                className="px-2 py-1 text-[11px] text-zinc-300 bg-zinc-800 hover:bg-zinc-700"
                title="Perkecil font"
              >
                A-
              </button>
              <span className="px-1.5 text-[10px] text-zinc-400 font-mono">{fontSize}</span>
              <button
                type="button"
                onClick={() => setFontSize((f) => Math.min(22, f + 1))}
                className="px-2 py-1 text-[11px] text-zinc-300 bg-zinc-800 hover:bg-zinc-700"
                title="Perbesar font"
              >
                A+
              </button>
            </div>
            <button
              type="button"
              onClick={() => lock('Terminal dikunci.')}
              title="Putuskan sesi & kunci terminal"
              className={`${btn} bg-zinc-800 border-zinc-700 text-zinc-300 hover:bg-zinc-700`}
            >
              <Lock className="w-3 h-3" />
              <span>Kunci</span>
            </button>
          </div>
        </div>

        <div
          ref={containerRef}
          onMouseDown={() => termRef.current?.focus()}
          className="w-full p-2 bg-[#050505]"
          style={{ height: 'calc(100dvh - 300px)', minHeight: 420 }}
        />
        <div className="px-3 py-1.5 border-t border-zinc-800 bg-zinc-950 text-[10px] text-zinc-500 flex items-center gap-1.5">
          <Terminal className="w-3 h-3" />
          <span>
            Input langsung dari keyboard (Enter, Tab, panah, Ctrl+C, Ctrl+Z). Ctrl+Shift+C salin · Ctrl+V tempel. Seluruh
            isi layar sesi direkam di Log Sesi.
          </span>
        </div>
      </section>
    </div>
  );
};
