import type { Server as HttpServer, IncomingMessage } from 'http';
import type { Duplex } from 'stream';
import net from 'net';
import { StringDecoder } from 'string_decoder';
import { WebSocketServer, WebSocket } from 'ws';
import { Client as SSHClient, ClientChannel } from 'ssh2';
import { authenticateToken, hasMenu, AuthPayload, verifyTerminalTicket } from '../auth.js';
import { storage } from '../storage.js';
import { logger } from '../logger.js';
import { config } from '../config.js';
import { oltStore, oltHost } from './store.js';
import { TerminalRecorder } from './sessionLog.js';

/* ------------------------------------------------------------------ *
 *  Terminal OLT (Telnet / SSH) lewat WebSocket: /ws/olt-terminal
 *
 *  Protokol pesan (JSON):
 *    klien -> server : {type:'auth', token, mode?, ticket?}  (wajib, pesan pertama, maks 10 dtk)
 *                      {type:'connect', oltId, protocol, port, user?, password?, cols?, rows?}
 *                      {type:'autologin', user?, password?}
 *                      {type:'input', data}
 *                      {type:'resize', cols, rows}                (mode interactive)
 *    server -> klien : {type:'status'|'data'|'state'|'connection_status'|'auth_ok'|'echo'|'error', ...}
 *
 *  Mode:
 *    - 'script' (bawaan)  : terminal di Generator; negosiasi Telnet sederhana, echo lokal oleh klien.
 *    - 'interactive'      : tab "Terminal Telnet"; Telnet penuh seperti klien telnet/PuTTY
 *                           (remote echo, SGA, NAWS, TTYPE). Wajib tiket dari POST /api/olt/terminal/unlock
 *                           (pengguna memasukkan ulang login aplikasi).
 *
 *  Sesi diputus otomatis setelah 3 menit tanpa aksi pengguna (input/connect/autologin).
 *
 *  Kedua mode direkam: setiap koneksi ke OLT menjadi satu log sesi (siapa, OLT, waktu, alasan selesai,
 *  sumber 'terminal' / 'generator') beserta seluruh teks yang tampil di layar terminal (lihat sessionLog.ts).
 *  Mode 'script' juga merekam yang digambar browser sendiri: Enter, ketikan di prompt username,
 *  dan baris ">> perintah" dari Kirim Script / shortcut.
 *
 *  Keamanan:
 *    - Wajib token login GAMAN NOC + hak menu 'olt'.
 *    - Target hanya OLT yang terdaftar (host diambil dari data OLT di server,
 *      bukan dari klien), sehingga server tidak bisa dipakai sebagai proxy TCP bebas.
 *    - Kredensial OLT tersimpan dipakai di server; tidak perlu dikirim ke browser.
 * ------------------------------------------------------------------ */

export const OLT_TERMINAL_PATH = '/ws/olt-terminal';

const AUTH_TIMEOUT_MS = 10_000;
export const IDLE_TIMEOUT_MS = 3 * 60_000;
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
const WONT = 252;
const SB = 250;
const SE = 240;
const TTYPE = 24;
const NAWS = 31;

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

/**
 * Codec Telnet lengkap untuk mode interaktif: state machine lintas-chunk (IAC/SB terpotong aman),
 * menerima remote echo & SGA (mode karakter seperti PuTTY), melaporkan ukuran jendela (NAWS)
 * dan tipe terminal (TTYPE), menolak opsi lain. Teks didekode UTF-8 secara streaming.
 */
export class TelnetCodec {
  private state: 'data' | 'iac' | 'cmd' | 'sb' | 'sbIac' = 'data';
  private cmd = 0;
  private sb: number[] = [];
  private decoder = new StringDecoder('utf8');
  private replied = new Map<number, number>();
  private naws = false;
  remoteEcho = false;

  constructor(
    private socket: net.Socket,
    private size: () => { cols: number; rows: number },
    private onEcho: (remote: boolean) => void
  ) {}

  private send(bytes: number[]) {
    if (!this.socket.destroyed) this.socket.write(Buffer.from(bytes));
  }

  /** Balas sekali per opsi+arah agar tidak terjadi loop negosiasi. */
  private reply(cmd: number, opt: number) {
    const key = (cmd === DO || cmd === DONT ? 0 : 1) * 256 + opt;
    if (this.replied.get(key) === cmd) return;
    this.replied.set(key, cmd);
    this.send([IAC, cmd, opt]);
  }

  private negotiate(cmd: number, opt: number) {
    if (cmd === WILL) {
      if (opt === ECHO || opt === SUPPRESS_GO_AHEAD) {
        this.reply(DO, opt);
        if (opt === ECHO && !this.remoteEcho) {
          this.remoteEcho = true;
          this.onEcho(true);
        }
      } else this.reply(DONT, opt);
    } else if (cmd === WONT) {
      this.reply(DONT, opt);
      if (opt === ECHO && this.remoteEcho) {
        this.remoteEcho = false;
        this.onEcho(false);
      }
    } else if (cmd === DO) {
      if (opt === NAWS) {
        this.reply(WILL, opt);
        this.naws = true;
        this.sendSize();
      } else if (opt === TTYPE || opt === SUPPRESS_GO_AHEAD) this.reply(WILL, opt);
      else this.reply(WONT, opt);
    } else if (cmd === DONT) {
      if (opt === NAWS) this.naws = false;
      this.reply(WONT, opt);
    }
  }

  private subnegotiation(data: number[]) {
    // TTYPE SEND -> TTYPE IS "XTERM"
    if (data[0] === TTYPE && data[1] === 1) {
      this.send([IAC, SB, TTYPE, 0, ...Buffer.from('XTERM'), IAC, SE]);
    }
  }

  sendSize() {
    if (!this.naws) return;
    const { cols, rows } = this.size();
    const body: number[] = [];
    for (const b of [cols >> 8, cols & 0xff, rows >> 8, rows & 0xff]) {
      body.push(b);
      if (b === IAC) body.push(IAC);
    }
    this.send([IAC, SB, NAWS, ...body, IAC, SE]);
  }

  decode(chunk: Buffer): string {
    const out: number[] = [];
    for (const b of chunk) {
      switch (this.state) {
        case 'data':
          if (b === IAC) this.state = 'iac';
          else out.push(b);
          break;
        case 'iac':
          if (b === IAC) {
            out.push(IAC);
            this.state = 'data';
          } else if (b >= WILL && b <= DONT) {
            this.cmd = b;
            this.state = 'cmd';
          } else if (b === SB) {
            this.sb = [];
            this.state = 'sb';
          } else this.state = 'data'; // NOP, GA, dsb.
          break;
        case 'cmd':
          this.negotiate(this.cmd, b);
          this.state = 'data';
          break;
        case 'sb':
          if (b === IAC) this.state = 'sbIac';
          else if (this.sb.length < 512) this.sb.push(b);
          break;
        case 'sbIac':
          if (b === SE) {
            this.subnegotiation(this.sb);
            this.state = 'data';
          } else {
            if (b === IAC && this.sb.length < 512) this.sb.push(IAC);
            this.state = 'sb';
          }
          break;
      }
    }
    return out.length ? this.decoder.write(Buffer.from(out)) : '';
  }

  /** Enter (CR dari xterm) dikirim sebagai Telnet New Line (CR LF) seperti PuTTY; byte 0xFF di-escape. */
  encode(input: string): Buffer {
    const buf = Buffer.from(input.replace(/\r\n|\r/g, '\r\n'), 'utf8');
    if (!buf.includes(IAC)) return buf;
    const out: number[] = [];
    for (const b of buf) {
      out.push(b);
      if (b === IAC) out.push(IAC);
    }
    return Buffer.from(out);
  }
}

/** Echo lokal (sama seperti di browser) untuk merekam ketikan bila OLT tidak meng-echo sendiri. */
const localEchoText = (d: string) =>
  d
    .replace(/\x7f/g, '\b \b')
    .replace(/\r/g, '\r\n')
    .replace(/\x1b\[[0-9;]*[A-Za-z~]/g, '')
    .replace(/[\x00-\x07\x0b\x0c\x0e-\x1f]/g, '');

const clampInt = (v: unknown, min: number, max: number, def: number) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};

type Remote =
  | { kind: 'telnet'; socket: net.Socket; codec?: TelnetCodec }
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
  private mode: 'script' | 'interactive' = 'script';
  private cols = 100;
  private rows = 30;
  private recorder?: TerminalRecorder;
  /** Alasan penutupan WebSocket (dipakai sebagai alasan akhir log sesi). */
  private closeReason = '';
  /** Ekor keluaran terakhir: mendeteksi prompt password agar ketikan password tidak ikut direkam. */
  private outputTail = '';

  constructor(private ws: WebSocket, private ip: string) {
    this.authTimer = setTimeout(() => this.fail('Autentikasi terminal tidak diterima.'), AUTH_TIMEOUT_MS);
    ws.on('message', (raw) => this.onMessage(raw.toString()));
    ws.on('close', () => this.cleanup());
    ws.on('error', () => this.cleanup());
  }

  private send(obj: any) {
    this.record(obj);
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(obj));
  }

  /** Rekam semua yang tampil di layar + status koneksi ke log sesi. */
  private record(obj: any) {
    const rec = this.recorder;
    if (!rec) return;
    if ((obj.type === 'data' || obj.type === 'status') && typeof obj.data === 'string') {
      this.recordText(obj.data);
    } else if (obj.type === 'connection_status') {
      if (obj.connected) rec.markConnected();
      else {
        // Ditunda sesaat agar pesan status/tips yang dikirim tepat setelahnya ikut terekam.
        const reason = obj.error ? `Gagal / terputus: ${obj.error}` : 'Koneksi ditutup oleh OLT / jaringan';
        setImmediate(() => this.endRecording(reason, rec));
      }
    }
  }

  private recordText(text: string) {
    if (!this.recorder || !text) return;
    // Terminal Generator memakai convertEol (LF saja = baris baru); samakan agar pemutaran ulang rapi.
    const shown = this.mode === 'script' ? text.replace(/\r?\n/g, '\r\n') : text;
    this.recorder.append(shown);
    this.outputTail = (this.outputTail + shown).slice(-200);
  }

  /** Mode 'script': tiru yang digambar browser Generator sendiri untuk input pengguna. */
  private recordScriptInput(data: string) {
    if (data === '\r') this.recordText('\r\n');
    else if (data.length > 1 && data.endsWith('\r') && !data.slice(0, -1).includes('\r')) {
      // Satu baris dari Kirim Script / shortcut (browser menampilkan ">> baris").
      this.recordText(`\x1b[1;36m>> ${data.slice(0, -1)}\x1b[0m\r\n`);
    } else if (this.state === 'USERNAME') this.recordText(data);
  }

  private endRecording(reason: string, only?: TerminalRecorder) {
    const rec = this.recorder;
    if (!rec || (only && rec !== only)) return;
    this.recorder = undefined;
    void rec.end(reason);
  }

  private status(text: string) {
    this.send({ type: 'status', data: text });
  }

  /** 4001 = ditolak (login/akses/batas sesi); 4003 = tiket terminal interaktif tidak berlaku (klien mengunci tab). */
  private fail(message: string, code = 4001) {
    this.send({ type: 'error', message });
    this.ws.close(code, code === 4003 ? 'ticket' : 'unauthorized');
  }

  private touch() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.status('\r\n\x1b[33m[SESI DITUTUP: tidak ada aktivitas 3 menit]\x1b[0m\r\n');
      this.closeReason = 'Diputus otomatis: 3 menit tanpa aktivitas';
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
        if (msg.mode === 'interactive') {
          if (!verifyTerminalTicket(msg.ticket, u.userId)) {
            return this.fail('Verifikasi login terminal diperlukan. Masukkan ulang login aplikasi.', 4003);
          }
          this.mode = 'interactive';
        }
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

    // Hanya aksi pengguna yang memperpanjang sesi (bukan resize / keluaran OLT).
    if (msg.type === 'connect') {
      this.touch();
      void this.connect(msg);
    } else if (msg.type === 'input' && typeof msg.data === 'string') {
      this.touch();
      this.write(msg.data.slice(0, MAX_INPUT));
    } else if (msg.type === 'autologin') {
      this.touch();
      this.autologin(msg);
    } else if (msg.type === 'resize') {
      this.resize(msg.cols, msg.rows);
    }
  }

  private resize(cols: unknown, rows: unknown) {
    this.cols = clampInt(cols, 20, 500, this.cols);
    this.rows = clampInt(rows, 5, 300, this.rows);
    const r = this.remote;
    if (!r) return;
    if (r.kind === 'telnet') r.codec?.sendSize();
    else r.stream?.setWindow(this.rows, this.cols, 0, 0);
  }

  private write(data: string, record = true) {
    const r = this.remote;
    if (!r) return;
    // OLT tanpa remote echo: ketikan tampil lewat echo lokal browser -> ikut direkam (kecuali di prompt password).
    if (record && this.recorder) {
      if (this.mode === 'script') this.recordScriptInput(data);
      else if (r.kind === 'telnet' && r.codec && !r.codec.remoteEcho && !PATTERNS.PASSWORD.test(this.outputTail)) {
        this.recordText(localEchoText(data));
      }
    }
    if (r.kind === 'telnet') {
      if (!r.socket.destroyed) r.socket.write(r.codec ? r.codec.encode(data) : data);
    } else r.stream?.write(data);
  }

  private autologin(msg: any) {
    if (!this.remote) return;
    const user = (typeof msg.user === 'string' && msg.user) || this.creds.user || 'admin';
    const password = (typeof msg.password === 'string' && msg.password) || this.creds.password;
    this.status(`\r\n\x1b[1;33m[AUTO LOGIN: Mengirim kredensial ${user}]...\x1b[0m\r\n`);
    this.write(user + '\r', false);
    if (password) {
      setTimeout(() => this.write(password + '\r', false), 500).unref();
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

    if (msg.cols !== undefined || msg.rows !== undefined) {
      this.cols = clampInt(msg.cols, 20, 500, this.cols);
      this.rows = clampInt(msg.rows, 5, 300, this.rows);
    }

    this.disconnectRemote();
    this.endRecording('Pengguna membuka koneksi baru');
    this.outputTail = '';
    this.recorder = new TerminalRecorder({
      userId: this.user!.userId,
      username: this.user!.username,
      oltId,
      host,
      port,
      protocol,
      clientIp: this.ip,
      source: this.mode === 'interactive' ? 'terminal' : 'generator',
    });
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
    const remote: Extract<Remote, { kind: 'telnet' }> = { kind: 'telnet', socket };
    if (this.mode === 'interactive') {
      remote.codec = new TelnetCodec(
        socket,
        () => ({ cols: this.cols, rows: this.rows }),
        (r) => isCurrent() && this.send({ type: 'echo', remote: r })
      );
    }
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
      if (remote.codec) this.send({ type: 'echo', remote: false });
      else socket.write(Buffer.from([IAC, DONT, ECHO, IAC, WILL, SUPPRESS_GO_AHEAD]));
    });
    socket.on('data', (chunk: Buffer) => {
      if (!isCurrent()) return;
      if (remote.codec) {
        const text = remote.codec.decode(chunk);
        if (text) this.send({ type: 'data', data: text });
      } else this.onData(processTelnet(socket, chunk));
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
        client.shell({ term: 'xterm-256color', cols: this.cols, rows: this.rows }, (err, stream) => {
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
    this.closeReason = 'Server dihentikan';
    this.ws.close(1001, 'server shutdown');
  }

  public belongsToSsoSession(ssoSession: string): boolean {
    return this.user?.ssoSession === ssoSession;
  }

  public endByLogout() {
    this.status('\r\n\x1b[33m[SESI DITUTUP: Anda logout dari Whusnet]\x1b[0m\r\n');
    this.closeReason = 'Pengguna logout dari Whusnet';
    // Koneksi OLT diputus sekarang; `close` menunggu balasan browser yang mungkin sudah tidak ada.
    this.disconnectRemote();
    this.ws.close(4001, 'unauthorized');
  }

  private cleanup() {
    if (this.authTimer) clearTimeout(this.authTimer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.disconnectRemote();
    this.endRecording(this.closeReason || 'Ditutup pengguna (disconnect / kunci / tutup halaman)');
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

/** Token hanya diperiksa saat terminal dibuka, jadi terminal yang sedang berjalan harus ditutup sendiri. */
export function closeSsoTerminals(ssoSession: string): void {
  for (const s of sessions) if (s.belongsToSsoSession(ssoSession)) s.endByLogout();
}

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
