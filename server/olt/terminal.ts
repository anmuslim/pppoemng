import type { Server as HttpServer, IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import net from 'net';
import { WebSocketServer, WebSocket } from 'ws';
import { Client as SSHClient, ClientChannel } from 'ssh2';
import { authenticateToken, hasMenu, AuthPayload } from '../auth.js';
import { storage } from '../storage.js';
import { logger } from '../logger.js';
import { config } from '../config.js';
import { oltStore, oltHost } from './store.js';

/* ------------------------------------------------------------------ *
 *  Terminal OLT (Telnet / SSH) lewat WebSocket: /ws/olt-terminal
 *
 *  Protokol pesan (JSON):
 *    klien -> server : {type:'auth', token}            (wajib, pesan pertama, maks 10 dtk)
 *                      {type:'connect', oltId, protocol, port, user?, password?}
 *                      {type:'autologin', user?, password?}
 *                      {type:'input', data}
 *    server -> klien : {type:'status'|'data'|'state'|'connection_status'|'auth_ok'|'error', ...}
 *
 *  Keamanan:
 *    - Wajib token login PPPoE Manager + hak menu 'olt'.
 *    - Target hanya OLT yang terdaftar (host diambil dari data OLT di server,
 *      bukan dari klien), sehingga server tidak bisa dipakai sebagai proxy TCP bebas.
 *    - Kredensial OLT tersimpan dipakai di server; tidak perlu dikirim ke browser.
 * ------------------------------------------------------------------ */

export const OLT_TERMINAL_PATH = '/ws/olt-terminal';

const AUTH_TIMEOUT_MS = 10_000;
const IDLE_TIMEOUT_MS = 15 * 60_000;
const CONNECT_TIMEOUT_MS = 10_000;
const MAX_INPUT = 64 * 1024;
const MAX_SESSIONS = 50;
const MAX_SESSIONS_PER_USER = 5;

const IAC = 255;
const WILL = 251;
const DO = 253;
const DONT = 254;
const ECHO = 1;
const SUPPRESS_GO_AHEAD = 3;

const PATTERNS = {
  USERNAME: /(?:username|login|user name|user):\s*$/i,
  PASSWORD: /(?:password|kata sandi|login password):\s*$/i,
  NOECHO: /--More--|Press any key|Processing\.\.\.|Please wait/i,
  NORMAL: /(?:[>#\]]|\(config[^)]*\)#)\s*$/,
};

function determineState(text: string): 'USERNAME' | 'PASSWORD' | 'NOECHO' | 'NORMAL' | null {
  if (PATTERNS.USERNAME.test(text)) return 'USERNAME';
  if (PATTERNS.PASSWORD.test(text)) return 'PASSWORD';
  if (PATTERNS.NOECHO.test(text)) return 'NOECHO';
  if (PATTERNS.NORMAL.test(text)) return 'NORMAL';
  return null;
}

/** Buang negosiasi Telnet (IAC) dan balas seperlunya; kembalikan teks bersih. */
function processTelnet(socket: net.Socket, chunk: Buffer): string {
  const clean: number[] = [];
  let i = 0;
  while (i < chunk.length) {
    const byte = chunk[i];
    if (byte === IAC) {
      const cmd = chunk[i + 1];
      const opt = chunk[i + 2];
      if (cmd === IAC) {
        clean.push(IAC);
        i += 2;
        continue;
      }
      if (cmd === DO || cmd === WILL) {
        const response = opt === ECHO ? DONT : cmd === DO ? WILL : DO;
        if (opt !== undefined) socket.write(Buffer.from([IAC, response, opt]));
      }
      i += cmd !== undefined && cmd >= 251 ? 3 : 2;
    } else {
      clean.push(byte);
      i++;
    }
  }
  return clean.length ? Buffer.from(clean).toString('utf8') : '';
}

type Remote =
  | { kind: 'telnet'; socket: net.Socket }
  | { kind: 'ssh'; client: SSHClient; stream?: ClientChannel };

const sessionsByUser = new Map<string, number>();
let totalSessions = 0;

class TerminalSession {
  private user?: AuthPayload;
  private remote?: Remote;
  private oltId?: string;
  private creds: { user: string; password: string } = { user: '', password: '' };
  private state = 'NORMAL';
  private idleTimer?: NodeJS.Timeout;
  private authTimer?: NodeJS.Timeout;
  private counted = false;

  constructor(private ws: WebSocket, private ip: string) {
    this.authTimer = setTimeout(() => this.fail('Autentikasi terminal tidak diterima.'), AUTH_TIMEOUT_MS);
    ws.on('message', (raw) => this.onMessage(raw.toString()));
    ws.on('close', () => this.cleanup());
    ws.on('error', () => this.cleanup());
  }

  private send(obj: unknown) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  private status(text: string) {
    this.send({ type: 'status', data: text });
  }

  private fail(message: string) {
    this.send({ type: 'error', message });
    this.ws.close(4001, 'unauthorized');
  }

  private touch() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.status('\r\n\x1b[33m[SESI DITUTUP: tidak ada aktivitas 15 menit]\x1b[0m\r\n');
      this.ws.close(1000, 'idle');
    }, IDLE_TIMEOUT_MS);
    this.idleTimer.unref();
  }

  private onMessage(raw: string) {
    if (raw.length > MAX_INPUT + 1024) return;
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (!this.user) {
      if (msg.type !== 'auth' || typeof msg.token !== 'string') return this.fail('Silakan login terlebih dahulu.');
      try {
        const u = authenticateToken(msg.token);
        if (!hasMenu(u, 'olt')) return this.fail('Anda tidak memiliki akses ke menu Aktivasi OLT.');
        const mine = sessionsByUser.get(u.userId) || 0;
        if (totalSessions >= MAX_SESSIONS || mine >= MAX_SESSIONS_PER_USER) {
          return this.fail('Terlalu banyak sesi terminal terbuka. Tutup sesi lain terlebih dahulu.');
        }
        this.user = u;
        sessionsByUser.set(u.userId, mine + 1);
        totalSessions++;
        this.counted = true;
        if (this.authTimer) clearTimeout(this.authTimer);
        this.send({ type: 'auth_ok' });
        this.touch();
      } catch (err: any) {
        this.fail(err?.message || 'Sesi login tidak valid.');
      }
      return;
    }

    this.touch();
    if (msg.type === 'connect') void this.connect(msg);
    else if (msg.type === 'input' && typeof msg.data === 'string') this.write(msg.data.slice(0, MAX_INPUT));
    else if (msg.type === 'autologin') this.autologin(msg);
  }

  private write(data: string) {
    const r = this.remote;
    if (!r) return;
    if (r.kind === 'telnet') r.socket.write(data);
    else r.stream?.write(data);
  }

  private autologin(msg: any) {
    if (!this.remote) return;
    const user = (typeof msg.user === 'string' && msg.user) || this.creds.user || 'admin';
    const password = (typeof msg.password === 'string' && msg.password) || this.creds.password;
    this.status(`\r\n\x1b[1;33m[AUTO LOGIN: Mengirim kredensial ${user}]...\x1b[0m\r\n`);
    this.write(user + '\r');
    if (password) {
      setTimeout(() => this.write(password + '\r'), 500).unref();
    }
  }

  private disconnectRemote() {
    const r = this.remote;
    this.remote = undefined;
    if (!r) return;
    try {
      if (r.kind === 'telnet') r.socket.destroy();
      else r.client.end();
    } catch {
      /* abaikan */
    }
  }

  private onData(text: string) {
    if (!text) return;
    this.send({ type: 'data', data: text });
    const next = determineState(text);
    if (next && next !== this.state) {
      this.state = next;
      this.send({ type: 'state', data: next });
    }
  }

  private async connect(msg: any) {
    const oltId = typeof msg.oltId === 'string' ? msg.oltId : '';
    // Ambil data OLT terbaru dari MySQL (mis. IP/password baru diubah lewat phpMyAdmin).
    await oltStore.refresh().catch((err: any) =>
      logger.warn('Terminal OLT: data terbaru tidak dapat dibaca, memakai data terakhir.', { message: err?.message })
    );
    if (this.ws.readyState !== WebSocket.OPEN) return;
    const cfg = oltStore.getOlt(oltId);
    if (!cfg) {
      this.status('\r\n\x1b[1;31m[OLT tidak ditemukan di daftar. Pilih OLT yang terdaftar.]\x1b[0m\r\n');
      this.send({ type: 'connection_status', connected: false, error: 'OLT tidak ditemukan' });
      return;
    }
    const protocol: 'telnet' | 'ssh' = msg.protocol === 'ssh' ? 'ssh' : 'telnet';
    const port = Number(msg.port) || (protocol === 'ssh' ? 22 : 23);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      this.send({ type: 'connection_status', connected: false, error: 'Port tidak valid' });
      return;
    }
    const host = oltHost(cfg);
    this.creds = {
      user: (typeof msg.user === 'string' && msg.user.slice(0, 128)) || cfg.username || 'admin',
      password: (typeof msg.password === 'string' && msg.password.slice(0, 255)) || cfg.password || '',
    };

    this.disconnectRemote();
    this.oltId = oltId;
    this.state = 'NORMAL';
    this.status(`\r\n\x1b[1;36m[MENGHUBUNGKAN KE OLT ${oltId} ${host}:${port} VIA ${protocol.toUpperCase()}...]\x1b[0m\r\n`);

    logger.info(`Terminal OLT: ${this.user!.username} -> ${oltId} (${host}:${port}/${protocol}) dari ${this.ip}`);
    storage.addAuditLog({
      username: this.user!.username,
      routerId: 'olt',
      routerName: oltId,
      action: 'CONNECT',
      targetType: 'OLT',
      targetName: oltId,
      details: `Membuka terminal ${protocol.toUpperCase()} ke ${host}:${port}`,
    });

    if (protocol === 'ssh') this.connectSsh(host, port);
    else this.connectTelnet(host, port);
  }

  private connectTelnet(host: string, port: number) {
    const socket = new net.Socket();
    const remote: Remote = { kind: 'telnet', socket };
    this.remote = remote;
    const isCurrent = () => this.remote === remote;

    socket.setTimeout(CONNECT_TIMEOUT_MS);
    socket.on('timeout', () => {
      if (!isCurrent()) return;
      this.send({ type: 'connection_status', connected: false, error: 'Connection timed out' });
      this.status(
        `\r\n\x1b[1;31m[TIMEOUT: Gagal terhubung ke ${host}:${port} dalam 10 detik]\x1b[0m\r\n` +
          `\x1b[33mTips: Periksa rute IP/VPN, firewall, dan pastikan OLT aktif.\x1b[0m\r\n`
      );
      socket.destroy();
    });
    socket.connect(port, host, () => {
      if (!isCurrent()) return;
      socket.setTimeout(0);
      socket.setKeepAlive(true, 30_000);
      this.send({ type: 'connection_status', connected: true, mode: 'telnet' });
      this.status(`\r\n\x1b[1;32m[TELNET TERHUBUNG KE ${host}:${port}]\x1b[0m\r\n`);
      socket.write(Buffer.from([IAC, DONT, ECHO, IAC, WILL, SUPPRESS_GO_AHEAD]));
    });
    socket.on('data', (chunk: Buffer) => {
      if (isCurrent()) this.onData(processTelnet(socket, chunk));
    });
    socket.on('error', (err: any) => {
      if (!isCurrent()) return;
      this.send({ type: 'connection_status', connected: false, error: err?.message });
      this.status(
        `\r\n\x1b[1;31m[TCP ERROR: ${err?.message}]\x1b[0m\r\n` +
          `\x1b[33mTips: Host '${host}' tidak dapat dijangkau dari server (${err?.code || 'UNREACHABLE'}).\x1b[0m\r\n`
      );
    });
    socket.on('close', () => {
      if (!isCurrent()) return;
      this.remote = undefined;
      this.send({ type: 'connection_status', connected: false });
      this.status('\r\n\x1b[1;33m[KONEKSI TELNET DITUTUP OLEH PERANGKAT / JARINGAN]\x1b[0m\r\n');
    });
  }

  private connectSsh(host: string, port: number) {
    const client = new SSHClient();
    const remote: Remote = { kind: 'ssh', client };
    this.remote = remote;
    const isCurrent = () => this.remote === remote;

    client
      .on('ready', () => {
        if (!isCurrent()) return client.end();
        this.send({ type: 'connection_status', connected: true, mode: 'ssh' });
        this.status(`\r\n\x1b[1;32m[SSH TERHUBUNG KE ${host}:${port}]\x1b[0m\r\n`);
        client.shell({ term: 'xterm-256color' }, (err, stream) => {
          if (!isCurrent()) return;
          if (err) {
            this.status(`[SSH SHELL ERROR: ${err.message}]`);
            this.send({ type: 'connection_status', connected: false, error: err.message });
            return;
          }
          remote.stream = stream;
          stream.on('data', (d: Buffer) => isCurrent() && this.onData(d.toString('utf8')));
          stream.on('close', () => {
            if (!isCurrent()) return;
            this.remote = undefined;
            client.end();
            this.send({ type: 'connection_status', connected: false });
            this.status('\r\n\x1b[1;33m[SESI SSH DITUTUP]\x1b[0m\r\n');
          });
        });
      })
      .on('error', (err) => {
        if (!isCurrent()) return;
        this.send({ type: 'connection_status', connected: false, error: err.message });
        this.status(
          `\r\n\x1b[1;31m[SSH GAGAL: ${err.message}]\x1b[0m\r\n` +
            `\x1b[33mTips: Pastikan port ${port} terbuka, kredensial OLT benar, dan ${host} dapat dijangkau.\x1b[0m\r\n`
        );
      })
      .connect({
        host,
        port,
        username: this.creds.user,
        password: this.creds.password,
        readyTimeout: CONNECT_TIMEOUT_MS,
        keepaliveInterval: 30_000,
      });
  }

  public close() {
    this.ws.close(1001, 'server shutdown');
  }

  private cleanup() {
    if (this.authTimer) clearTimeout(this.authTimer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.disconnectRemote();
    if (this.counted && this.user) {
      this.counted = false;
      totalSessions = Math.max(0, totalSessions - 1);
      const n = (sessionsByUser.get(this.user.userId) || 1) - 1;
      if (n <= 0) sessionsByUser.delete(this.user.userId);
      else sessionsByUser.set(this.user.userId, n);
    }
    sessions.delete(this);
  }
}

const sessions = new Set<TerminalSession>();

/** Pasang endpoint WebSocket terminal OLT pada server HTTP. */
export function attachOltTerminal(server: HttpServer): { close: () => void } {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_INPUT + 4096 });

  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const pathname = (req.url || '').split('?')[0];
    if (pathname !== OLT_TERMINAL_PATH) {
      // Di development upgrade lain (mis. HMR Vite) dibiarkan; di production tidak ada endpoint WS lain.
      if (config.isProduction) socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      const ip = (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() || req.socket.remoteAddress || '-';
      sessions.add(new TerminalSession(ws, ip));
    });
  });

  return {
    close: () => {
      for (const s of sessions) s.close();
      wss.close();
    },
  };
}
