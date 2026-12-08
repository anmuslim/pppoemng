/**
 * Impor data dari aplikasi lama "web-app-aktivasi" ke modul Aktivasi OLT PPPoE Manager.
 *
 *   npm run olt:import -- /path/ke/web-app-aktivasi-main/database.json
 *
 * Yang diimpor: node OLT (beserta password CLI, disimpan terenkripsi), area & VLAN,
 * template script, shortcut terminal, dan profile speed.
 * Yang TIDAK diimpor: akun user & role aplikasi lama (pakai Manajemen User PPPoE Manager,
 * beri akses menu "Aktivasi OLT" / "Pengaturan OLT").
 *
 * Data OLT yang ada sekarang DITIMPA. Hentikan aplikasi (pm2 stop) sebelum impor.
 */
import fs from 'fs';
import path from 'path';
import { storage } from '../storage.js';
import { oltStore, normalizeOltData, defaultOltData } from '../olt/store.js';

async function main() {
  const file = process.argv[2];
  if (!file) {
    console.error('Pemakaian: npm run olt:import -- /path/ke/database.json');
    process.exit(1);
  }
  const abs = path.resolve(file);
  if (!fs.existsSync(abs)) {
    console.error(`File tidak ditemukan: ${abs}`);
    process.exit(1);
  }

  const raw = JSON.parse(fs.readFileSync(abs, 'utf-8'));
  // Sama seperti aplikasi lama: bagian yang kosong memakai data bawaan.
  const defaults = defaultOltData();
  const nonEmpty = (v: unknown) => (Array.isArray(v) ? v.length > 0 : !!v && typeof v === 'object' && Object.keys(v).length > 0);
  const data = normalizeOltData({
    oltConfigs: nonEmpty(raw.oltConfigs) ? raw.oltConfigs : defaults.oltConfigs,
    templates: nonEmpty(raw.templates) ? raw.templates : defaults.templates,
    terminalShortcuts: nonEmpty(raw.terminalShortcuts) ? raw.terminalShortcuts : defaults.terminalShortcuts,
    speedProfiles: nonEmpty(raw.speedProfiles) ? raw.speedProfiles : defaults.speedProfiles,
  });

  await storage.init();
  const mode = storage.getMode() === 'mysql' ? 'mysql' : 'json';
  await oltStore.init(mode);
  await oltStore.replace(data);
  await oltStore.flush();

  const areas = Object.values(data.oltConfigs).reduce((n, o) => n + Object.keys(o.subtabs).length, 0);
  console.log(`✅ Impor selesai (penyimpanan: ${mode}).`);
  console.log(`   - ${Object.keys(data.oltConfigs).length} node OLT, ${areas} area`);
  console.log(`   - ${Object.keys(data.templates).length} template, ${Object.keys(data.terminalShortcuts).length} shortcut, ${data.speedProfiles.length} profile speed`);
  if (Array.isArray(raw.users) && raw.users.length) {
    console.log(`ℹ️  ${raw.users.length} akun user aplikasi lama TIDAK diimpor. Buat ulang di menu Manajemen User bila perlu.`);
  }
  await storage.close();
  process.exit(0);
}

main().catch((err) => {
  console.error('❌ Impor gagal:', err?.message || err);
  process.exit(1);
});
