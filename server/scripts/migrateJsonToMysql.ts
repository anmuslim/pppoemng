/**
 * Pindahkan data lama dari file JSON (data/db.json & data/olt.json) ke MySQL.
 * Aplikasi sekarang HANYA memakai MySQL; jalankan skrip ini sekali saat upgrade.
 *
 *   npm run db:migrate-json                      # baca folder ./data
 *   npm run db:migrate-json -- /path/ke/data     # folder lain
 *   npm run db:migrate-json -- --overwrite-olt   # timpa data OLT yang sudah ada di MySQL
 *
 * Aman dijalankan ulang: baris yang sudah ada (id / username / nama router sama) dilewati.
 * Password router & OLT sudah terenkripsi di file JSON dan disalin apa adanya, jadi
 * ENCRYPTION_KEY di .env harus SAMA dengan yang dipakai saat data JSON dibuat.
 */
import 'dotenv/config';
import fs from 'fs';
import path from 'path';
import { getMySQLPool, testMySQLConnection, initMySQLTables, closeMySQLPool, getMySQLConfig } from '../mysql.js';
import { normalizeOltData } from '../olt/store.js';

const args = process.argv.slice(2);
const overwriteOlt = args.includes('--overwrite-olt');
const dir = path.resolve(args.find((a) => !a.startsWith('--')) || path.join(process.cwd(), 'data'));

function readJson(file: string): any | null {
  if (!fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (err: any) {
    console.error(`❌ ${file} rusak: ${err?.message}`);
    process.exit(1);
  }
}

const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
const str = (v: unknown, max: number) => (v === undefined || v === null ? null : String(v).slice(0, max));

async function main() {
  const cfg = getMySQLConfig();
  console.log(`Sumber : ${dir}`);
  console.log(`Tujuan : MySQL ${cfg.user}@${cfg.host}:${cfg.port}/${cfg.database}\n`);

  const test = await testMySQLConnection();
  if (!test.success) {
    console.error(`❌ Tidak dapat terhubung ke MySQL: ${test.error}`);
    process.exit(1);
  }
  await initMySQLTables();
  const pool = getMySQLPool();

  const db = readJson(path.join(dir, 'db.json'));
  const olt = readJson(path.join(dir, 'olt.json'));
  if (!db && !olt) {
    console.log('ℹ️  Tidak ada db.json / olt.json di folder tersebut. Tidak ada yang dipindahkan.');
    await closeMySQLPool();
    return;
  }

  const insert = async (label: string, rows: any[], sql: string, map: (r: any) => unknown[]) => {
    let added = 0;
    let skipped = 0;
    for (const r of rows) {
      if (!r || typeof r !== 'object' || !r.id) {
        skipped++;
        continue;
      }
      const [res] = await pool.query(sql, map(r));
      if ((res as any).affectedRows > 0) added++;
      else skipped++;
    }
    console.log(`   ${label.padEnd(14)}: ${added} dipindah, ${skipped} dilewati (sudah ada)`);
  };

  if (db) {
    console.log('db.json:');
    await insert(
      'Pengguna',
      arr(db.users),
      `INSERT IGNORE INTO users (id, username, name, role, passwordHash, allowedMenus, status, createdAt, lastLogin)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      (u) => [
        u.id,
        String(u.username || '').toLowerCase().slice(0, 64),
        str(u.name || u.username, 128),
        u.role || 'operator',
        u.passwordHash,
        JSON.stringify(arr(u.allowedMenus)),
        u.status || 'active',
        u.createdAt || new Date().toISOString(),
        str(u.lastLogin, 64),
      ]
    );
    await insert(
      'Router',
      arr(db.routers),
      `INSERT IGNORE INTO routers (id, name, host, port, username, encryptedPassword, mode, notes, isDemo, status, lastSeen, lastError, identity, version, uptime, cpuLoad, freeMemory, totalMemory, boardName)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      (r) => [
        r.id,
        str(r.name, 128),
        str(r.host, 128),
        Number(r.port) || 8728,
        str(r.username, 128),
        r.encryptedPassword || null,
        r.mode || 'API',
        r.notes || '',
        r.isDemo ? 1 : 0,
        r.status || 'checking',
        str(r.lastSeen, 64),
        r.lastError || null,
        str(r.identity, 128),
        str(r.version, 128),
        str(r.uptime, 128),
        Number(r.cpuLoad) || 0,
        Number(r.freeMemory) || 0,
        Number(r.totalMemory) || 0,
        str(r.boardName, 128),
      ]
    );
    await insert(
      'Audit log',
      arr(db.auditLogs),
      `INSERT IGNORE INTO audit_logs (id, timestamp, username, routerId, routerName, action, targetType, targetName, details)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      (l) => [
        l.id,
        l.timestamp,
        str(l.username, 64),
        str(l.routerId, 64),
        str(l.routerName, 128),
        str(l.action, 32),
        str(l.targetType, 32),
        str(l.targetName, 128),
        l.details || null,
      ]
    );
    await insert(
      'Event sesi',
      arr(db.recentEvents),
      `INSERT IGNORE INTO recent_events (id, timestamp, type, username, routerName, ipAddress) VALUES (?, ?, ?, ?, ?, ?)`,
      (e) => [e.id, e.timestamp, str(e.type, 32), str(e.username, 64), str(e.routerName, 128), str(e.ipAddress, 64)]
    );
    const demo = db.demoData && typeof db.demoData === 'object' ? Object.entries<any>(db.demoData) : [];
    await insert(
      'Data demo',
      demo.map(([id, data]) => ({ id, data })),
      'INSERT IGNORE INTO demo_data (routerId, dataJson) VALUES (?, ?)',
      (d) => [d.id, JSON.stringify(d.data)]
    );
  }

  if (olt) {
    console.log('olt.json:');
    const [cnt] = await pool.query('SELECT COUNT(*) AS n FROM olt_data');
    const exists = Number((cnt as any[])[0]?.n) > 0;
    if (exists && !overwriteOlt) {
      console.log('   Data OLT      : dilewati, tabel olt_data sudah berisi data.');
      console.log('                   Jalankan dengan --overwrite-olt untuk menimpanya dengan isi olt.json.');
    } else {
      // Validasi dulu; password sudah terenkripsi (v2:...) dan disalin apa adanya.
      const data = normalizeOltData(olt);
      const conn = await pool.getConnection();
      try {
        await conn.beginTransaction();
        for (const k of ['oltConfigs', 'templates', 'terminalShortcuts', 'speedProfiles'] as const) {
          await conn.query('INSERT INTO olt_data (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)', [
            k,
            JSON.stringify(data[k]),
          ]);
        }
        await conn.commit();
      } catch (err) {
        await conn.rollback().catch(() => undefined);
        throw err;
      } finally {
        conn.release();
      }
      const areas = Object.values(data.oltConfigs).reduce((n, o) => n + Object.keys(o.subtabs).length, 0);
      console.log(
        `   Data OLT      : ${Object.keys(data.oltConfigs).length} OLT, ${areas} area, ${Object.keys(data.templates).length} template${exists ? ' (menimpa data lama)' : ''}`
      );
    }
  }

  console.log('\n✅ Selesai. Restart aplikasi (pm2 restart pppoe-manager). File JSON lama boleh diarsipkan.');
  await closeMySQLPool();
}

main().catch(async (err) => {
  console.error('❌ Migrasi gagal:', err?.message || err);
  await closeMySQLPool();
  process.exit(1);
});
