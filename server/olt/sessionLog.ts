import { getMySQLPool } from '../mysql.js';
import { logger } from '../logger.js';
import { config } from '../config.js';
import { randomId } from '../crypto.js';

/* ------------------------------------------------------------------ *
 *  Log sesi Terminal Telnet OLT.
 *
 *  Setiap koneksi dari tab "Terminal Telnet" maupun Live Terminal di Generator menjadi satu baris di
 *  `olt_terminal_sessions` (siapa, OLT mana, kapan, alasan selesai) dan
 *  SELURUH teks yang tampil di layar terminal disimpan apa adanya (termasuk
 *  kode warna ANSI) sebagai potongan berurutan di `olt_terminal_chunks`.
 *
 *  - Ditulis bertahap (setiap 2 dtk / 16 KB) agar sesi panjang tidak tertahan di memori
 *    dan isi layar tetap tersimpan walau server mati mendadak.
 *  - Penulisan ke DB tidak pernah mengganggu terminal: gagal tulis hanya dicatat di log server.
 *  - Isi per sesi dibatasi OLT_TERMINAL_LOG_MAX_KB; dihapus setelah OLT_TERMINAL_LOG_DAYS hari.
 * ------------------------------------------------------------------ */

const FLUSH_INTERVAL_MS = 2000;
const FLUSH_BYTES = 16 * 1024;

export interface SessionMeta {
  userId: string;
  username: string;
  oltId: string;
  host: string;
  port: number;
  protocol: string;
  clientIp: string;
  /** 'terminal' = tab Terminal Telnet, 'generator' = Live Terminal di Generator. */
  source: 'terminal' | 'generator';
}

const live = new Map<string, TerminalRecorder>();

export class TerminalRecorder {
  readonly id = randomId('term');
  private buf: string[] = [];
  private bufLen = 0;
  private total = 0;
  private seq = 0;
  private truncated = false;
  private ended = false;
  private timer?: NodeJS.Timeout;
  /** Semua penulisan DB berurutan (INSERT sesi lebih dulu, lalu potongan, lalu penutupan). */
  private chain: Promise<void>;
  private readonly maxChars = config.oltTerminalLogMaxKb * 1024;

  constructor(meta: SessionMeta) {
    live.set(this.id, this);
    const startedAt = new Date().toISOString();
    this.chain = this.run('mulai', (pool) =>
      pool.query(
        `INSERT INTO olt_terminal_sessions
           (id, user_id, username, olt_id, olt_host, port, protocol, source, client_ip, started_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          this.id,
          meta.userId,
          meta.username.slice(0, 64),
          meta.oltId.slice(0, 128),
          meta.host.slice(0, 128),
          meta.port,
          meta.protocol,
          meta.source,
          meta.clientIp.slice(0, 64),
          startedAt,
        ]
      )
    )(Promise.resolve());
  }

  private run(label: string, fn: (pool: ReturnType<typeof getMySQLPool>) => Promise<unknown>) {
    return (prev: Promise<void>) =>
      prev.then(() =>
        fn(getMySQLPool()).then(
          () => undefined,
          (err: any) => logger.warn(`Log terminal OLT: gagal ${label}`, { id: this.id, message: err?.message })
        )
      );
  }

  private enqueue(label: string, fn: (pool: ReturnType<typeof getMySQLPool>) => Promise<unknown>) {
    this.chain = this.run(label, fn)(this.chain);
  }

  /** Catat teks yang tampil di layar. */
  append(text: string) {
    if (this.ended || !text) return;
    if (this.total >= this.maxChars) {
      if (!this.truncated) {
        this.truncated = true;
        this.push(`\r\n\x1b[33m[LOG: batas ${config.oltTerminalLogMaxKb} KB per sesi tercapai, sisa sesi tidak direkam]\x1b[0m\r\n`);
      }
      return;
    }
    this.push(text.slice(0, this.maxChars - this.total));
  }

  private push(text: string) {
    this.buf.push(text);
    this.bufLen += text.length;
    this.total += text.length;
    if (this.bufLen >= FLUSH_BYTES) this.flush();
    else if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), FLUSH_INTERVAL_MS);
      this.timer.unref();
    }
  }

  /** Tulis buffer ke DB; resolve setelah semua penulisan sebelumnya selesai. */
  flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.bufLen > 0) {
      const data = this.buf.join('');
      const seq = this.seq++;
      const total = this.total;
      this.buf = [];
      this.bufLen = 0;
      this.enqueue('menyimpan isi layar', async (pool) => {
        await pool.query('INSERT INTO olt_terminal_chunks (session_id, seq, data) VALUES (?, ?, ?)', [this.id, seq, data]);
        await pool.query('UPDATE olt_terminal_sessions SET bytes = ?, truncated = ? WHERE id = ?', [
          total,
          this.truncated ? 1 : 0,
          this.id,
        ]);
      });
    }
    return this.chain;
  }

  markConnected() {
    if (this.ended) return;
    this.enqueue('menandai terhubung', (pool) =>
      pool.query('UPDATE olt_terminal_sessions SET connected = 1 WHERE id = ?', [this.id])
    );
  }

  /** Tutup sesi (idempoten: alasan pertama yang dipakai). */
  end(reason: string): Promise<void> {
    if (this.ended) return this.chain;
    this.flush();
    this.ended = true;
    live.delete(this.id);
    const endedAt = new Date().toISOString();
    this.enqueue('menutup sesi', (pool) =>
      pool.query('UPDATE olt_terminal_sessions SET ended_at = ?, end_reason = ? WHERE id = ?', [
        endedAt,
        reason.slice(0, 255),
        this.id,
      ])
    );
    return this.chain;
  }
}

/** Sesi yang sedang berjalan (untuk status "aktif" dan isi layar terbaru di detail). */
export function isLiveSession(id: string): boolean {
  return live.has(id);
}

export async function flushLiveSession(id: string): Promise<void> {
  await live.get(id)?.flush();
}

/** Hapus log lebih lama dari OLT_TERMINAL_LOG_DAYS. */
export async function pruneTerminalLogs(): Promise<void> {
  const cutoff = new Date(Date.now() - config.oltTerminalLogDays * 86400_000).toISOString();
  const pool = getMySQLPool();
  for (let i = 0; i < 100; i++) {
    const [rows] = await pool.query('SELECT id FROM olt_terminal_sessions WHERE started_at < ? LIMIT 500', [cutoff]);
    const ids = (rows as any[]).map((r) => r.id);
    if (ids.length === 0) break;
    await pool.query('DELETE FROM olt_terminal_chunks WHERE session_id IN (?)', [ids]);
    await pool.query('DELETE FROM olt_terminal_sessions WHERE id IN (?)', [ids]);
    if (ids.length < 500) break;
  }
}
