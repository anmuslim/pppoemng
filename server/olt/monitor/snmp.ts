import snmp from 'net-snmp';

/* ------------------------------------------------------------------ *
 *  Klien SNMP tipis di atas net-snmp: GET, WALK, dan SET (hanya untuk aksi ONU
 *  dari Monitoring OLT, memakai community read-write yang terpisah).
 * ------------------------------------------------------------------ */

export type SnmpVersion = '1' | '2c';

export interface SnmpTarget {
  host: string;
  port: number;
  community: string;
  version: SnmpVersion;
  /** Timeout per request (ms). */
  timeoutMs?: number;
  retries?: number;
}

export interface SnmpSetVarbind {
  oid: string;
  /** int = Integer, uint = Unsigned32/Gauge32, str = OctetString teks, bytes = OctetString biner (Buffer). */
  type: 'int' | 'uint' | 'str' | 'bytes';
  value: number | string | Buffer;
}

/** Nilai varbind: Buffer (OctetString), number, string (OID/IP), atau null bila tidak ada. */
export type SnmpValue = Buffer | number | bigint | string | null;

/** Batas baris per walk: mencegah walk tanpa akhir bila agen SNMP bermasalah. */
const MAX_ROWS_PER_WALK = 50_000;

export class SnmpClient {
  private session: any;
  private closed = false;
  /** host:port, untuk mengingat karakter agen SNMP per OLT. */
  readonly id: string;
  private readonly target: SnmpTarget;
  /**
   * Mode "scoped" (refresh sebagian ONU): bila diisi, walk() tidak membaca seluruh kolom, melainkan hanya
   * index baris ini (GET `kolom.index`, atau baris pertama di subtree `kolom.index.*` untuk tabel ber-sub-index).
   */
  readonly scope: string[] | null = null;

  constructor(target: SnmpTarget) {
    this.target = target;
    this.id = `${target.host}:${target.port ?? 161}`;
    this.session = snmp.createSession(target.host, target.community, {
      port: target.port,
      version: target.version === '1' ? snmp.Version1 : snmp.Version2c,
      timeout: target.timeoutMs ?? 4000,
      retries: target.retries ?? 1,
      backoff: 1.0,
    });
    // Error socket (mis. host tidak valid) jangan sampai mematikan proses.
    this.session.on?.('error', () => undefined);
  }

  /** GET beberapa OID sekaligus. OID yang tidak ada bernilai null. */
  get(oids: string[]): Promise<Map<string, SnmpValue>> {
    return new Promise((resolve, reject) => {
      if (!oids.length) return resolve(new Map());
      this.session.get(oids, (err: any, varbinds: any[]) => {
        if (err) return reject(normalizeError(err));
        const out = new Map<string, SnmpValue>();
        for (const vb of varbinds || []) {
          out.set(vb.oid, snmp.isVarbindError(vb) ? null : vb.value ?? null);
        }
        resolve(out);
      });
    });
  }

  /** SET beberapa varbind dalam satu PDU (atomik di sisi agen). */
  set(varbinds: SnmpSetVarbind[]): Promise<void> {
    return new Promise((resolve, reject) => {
      const vbs = varbinds.map((v) => ({
        oid: v.oid,
        type:
          v.type === 'int'
            ? snmp.ObjectType.Integer
            : v.type === 'uint'
              ? snmp.ObjectType.Unsigned32
              : snmp.ObjectType.OctetString,
        value:
          v.type === 'int' || v.type === 'uint'
            ? Number(v.value)
            : v.type === 'bytes'
              ? Buffer.isBuffer(v.value)
                ? v.value
                : Buffer.from(String(v.value), 'hex')
              : String(v.value),
      }));
      this.session.set(vbs, (err: any, res: any[]) => {
        if (err) return reject(normalizeError(err));
        const bad = (res || []).find((vb) => snmp.isVarbindError(vb));
        if (bad) return reject(new Error(`OLT menolak SET ${bad.oid}: ${snmp.varbindError(bad)}`));
        resolve();
      });
    });
  }

  /** GETNEXT satu OID: OID berikutnya beserta nilainya, null bila akhir MIB. */
  getNext(oid: string): Promise<{ oid: string; value: SnmpValue } | null> {
    return new Promise((resolve, reject) => {
      this.session.getNext([oid], (err: any, varbinds: any[]) => {
        if (err) return reject(normalizeError(err));
        const vb = varbinds?.[0];
        if (!vb || snmp.isVarbindError(vb)) return resolve(null);
        resolve({ oid: vb.oid, value: vb.value ?? null });
      });
    });
  }

  /** Sesi baru ke OLT yang sama dengan timeout/retry lain (wajib di-close pemanggil). */
  withOptions(opts: { timeoutMs?: number; retries?: number }): SnmpClient {
    const c = new SnmpClient({ ...this.target, ...opts });
    (c as { scope: string[] | null }).scope = this.scope;
    return c;
  }

  /** Klien mode scoped (lihat `scope`): sesi sendiri, wajib di-close pemanggil. */
  scoped(rows: string[]): SnmpClient {
    const c = new SnmpClient(this.target);
    (c as { scope: string[] | null }).scope = [...new Set(rows)];
    return c;
  }

  /** GETBULK beberapa OID sekaligus, 1 langkah (= GETNEXT tiap OID dalam satu PDU). */
  private nextMany(oids: string[]): Promise<Array<{ oid: string; value: SnmpValue }>> {
    return new Promise((resolve, reject) => {
      const done = (err: any, varbinds: any[]) => {
        if (err) return reject(normalizeError(err));
        const flat = (varbinds || []).flat();
        resolve(flat.filter((vb: any) => vb && !snmp.isVarbindError(vb)).map((vb: any) => ({ oid: vb.oid, value: vb.value ?? null })));
      };
      if (this.target.version === '1') this.session.getNext(oids, done);
      else this.session.getBulk(oids, 0, 1, done);
    });
  }

  /**
   * Walk mode scoped: hanya baris `scope`. Paket yang gagal (mis. satu ONU membuat agen genErr/timeout)
   * dipecah per baris agar ONU lain tetap terbaca; dua timeout berturut-turut per baris = OLT tidak menjawab.
   */
  private async scopedWalk(baseOid: string, maxRows: number): Promise<Map<string, SnmpValue>> {
    const rows = this.scope || [];
    const out = new Map<string, SnmpValue>();
    let strikes = 0;
    const run = async <T>(items: string[], fn: (part: string[]) => Promise<T>, onOk: (part: string[], r: T) => void) => {
      for (let i = 0; i < items.length; i += 16) {
        const part = items.slice(i, i + 16);
        try {
          onOk(part, await fn(part));
          strikes = 0;
        } catch (err: any) {
          const timedOut = (e: any) => /timeout/i.test(String(e?.message));
          if (part.length === 1) {
            if (timedOut(err) && ++strikes >= 2) throw err;
            continue;
          }
          for (const one of part) {
            try {
              onOk([one], await fn([one]));
              strikes = 0;
            } catch (e: any) {
              if (timedOut(e) && ++strikes >= 2) throw e;
            }
          }
        }
      }
    };
    // 1) GET langsung `kolom.index`.
    await run(
      rows,
      (part) => this.get(part.map((r) => `${baseOid}.${r}`)),
      (part, m) => {
        for (const r of part) {
          const v = m.get(`${baseOid}.${r}`);
          if (v !== null && v !== undefined) out.set(r, v);
        }
      }
    );
    // 2) Tabel ber-sub-index (mis. ANI `ifIndex.onu.1`): baris pertama di subtree `kolom.index.*`.
    const rest = rows.filter((r) => !out.has(r));
    // Agen yang menjawab GETBULK multi-OID tidak lengkap (lebih sedikit varbind dari OID yang diminta):
    // baris yang tidak terjawab diulang satu per satu.
    const unanswered: string[] = [];
    const takeNext = (part: string[], vbs: Array<{ oid: string; value: SnmpValue }>) => {
      const hit = new Set<string>();
      for (const vb of vbs) {
        const r = part.find((x) => vb.oid.startsWith(`${baseOid}.${x}.`));
        if (r) {
          hit.add(r);
          out.set(vb.oid.slice(baseOid.length + 1), vb.value);
        }
      }
      if (part.length > 1 && vbs.length < part.length) unanswered.push(...part.filter((x) => !hit.has(x)));
    };
    const nextOf = (part: string[]) => this.nextMany(part.map((r) => `${baseOid}.${r}`));
    await run(rest, nextOf, takeNext);
    for (const r of unanswered) await run([r], nextOf, takeNext);
    if (out.size > maxRows) return new Map([...out].slice(0, maxRows));
    return out;
  }

  /** Satu GETBULK dari `oid` (tanpa walk otomatis). Varbind akhir-MIB dibuang. */
  bulkFrom(oid: string, maxRepetitions: number): Promise<Array<{ oid: string; value: SnmpValue }>> {
    return new Promise((resolve, reject) => {
      const done = (err: any, varbinds: any[]) => {
        if (err) return reject(normalizeError(err));
        const flat = (varbinds || []).flat();
        resolve(flat.filter((vb: any) => vb && !snmp.isVarbindError(vb)).map((vb: any) => ({ oid: vb.oid, value: vb.value ?? null })));
      };
      if (this.target.version === '1') this.session.getNext([oid], done);
      else this.session.getBulk([oid], 0, Math.max(1, maxRepetitions), done);
    });
  }

  /** GET dalam beberapa batch (agen OLT sering menolak PDU besar). */
  async getMany(oids: string[], batchSize = 20): Promise<Map<string, SnmpValue>> {
    const out = new Map<string, SnmpValue>();
    for (let i = 0; i < oids.length; i += batchSize) {
      const part = await this.get(oids.slice(i, i + batchSize)).catch(() => new Map<string, SnmpValue>());
      for (const [k, v] of part) out.set(k, v);
    }
    return out;
  }

  /**
   * WALK satu subtree. Hasil: Map<sufiks index, nilai>, sufiks = OID tanpa `${baseOid}.`.
   * SNMPv2c memakai GETBULK; v1 otomatis memakai GETNEXT.
   */
  walk(baseOid: string, maxRepetitions = 25, maxRows = MAX_ROWS_PER_WALK): Promise<Map<string, SnmpValue>> {
    if (this.scope) return this.scopedWalk(baseOid, maxRows);
    return new Promise((resolve, reject) => {
      const out = new Map<string, SnmpValue>();
      const prefix = baseOid + '.';
      let aborted = false;
      let last: number[] | null = null;
      let received = 0;
      this.session.subtree(
        baseOid,
        maxRepetitions,
        (varbinds: any[]) => {
          for (const vb of varbinds) {
            if (snmp.isVarbindError(vb)) continue;
            if (!vb.oid.startsWith(prefix)) continue;
            // Agen yang mengulang/mundur OID (bug firmware) membuat walk berputar tanpa akhir: hentikan.
            const cur = oidParts(vb.oid);
            if (last && compareOid(cur, last) <= 0) {
              aborted = true;
              return true;
            }
            last = cur;
            received++;
            out.set(vb.oid.slice(prefix.length), vb.value ?? null);
          }
          if (out.size >= maxRows || received >= MAX_ROWS_PER_WALK) {
            aborted = true;
            return true; // hentikan walk
          }
          return undefined;
        },
        (err: any) => {
          if (err && !aborted) return reject(normalizeError(err));
          resolve(out);
        }
      );
    });
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.session.close();
    } catch {
      /* sudah tertutup */
    }
  }
}

const oidParts = (oid: string) => oid.split('.').map(Number);
function compareOid(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? -1) - (b[i] ?? -1);
    if (d) return d;
  }
  return 0;
}

function normalizeError(err: any): Error {
  const name = err?.name || '';
  const msg = String(err?.message || err);
  if (name === 'RequestTimedOutError' || /timed out/i.test(msg)) {
    return new Error('SNMP timeout: OLT tidak merespons. Periksa IP, port UDP 161, community, dan ACL SNMP di OLT.');
  }
  if (name === 'RequestFailedError' && /NoAccess|NotWritable|ReadOnly|Authorization|NoSuchName|NoCreation|InconsistentName/i.test(msg)) {
    return new Error(
      `OLT menolak perintah (${msg}). Pastikan community SNMP tulis benar & ber-hak read-write, dan firmware mendukung objek ini.`
    );
  }
  if (/ENOTFOUND|EAI_AGAIN/.test(msg)) return new Error('Host OLT tidak ditemukan (DNS).');
  return new Error(`SNMP error: ${msg}`);
}

/* ------------------------------ konversi nilai ------------------------------ */

export function asString(v: SnmpValue | undefined): string {
  if (v === null || v === undefined) return '';
  if (Buffer.isBuffer(v)) return v.toString('utf8').replace(/\u0000+$/g, '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return String(v).trim();
}

export function asInt(v: SnmpValue | undefined): number | null {
  if (v === null || v === undefined) return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'bigint') return Number(v);
  const n = Number.parseInt(asString(v), 10);
  return Number.isFinite(n) ? n : null;
}

/** Ambil angka pecahan pertama dari teks, mis. "-21.30(dBm)" -> -21.3. */
export function asFloatFromText(v: SnmpValue | undefined): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const m = asString(v).match(/-?\d+(?:\.\d+)?/);
  if (!m) return null;
  const n = Number.parseFloat(m[0]);
  return Number.isFinite(n) ? n : null;
}

export function asMac(v: SnmpValue | undefined): string {
  if (Buffer.isBuffer(v) && v.length === 6) {
    return Array.from(v)
      .map((b) => b.toString(16).padStart(2, '0'))
      .join(':');
  }
  return asString(v);
}

/** TimeTicks (1/100 detik) -> detik. */
export function ticksToSec(v: SnmpValue | undefined): number | null {
  const n = asInt(v);
  return n === null ? null : Math.floor(n / 100);
}
