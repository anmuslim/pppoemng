import { Router, Response } from 'express';
import net from 'net';
import { AuthenticatedRequest, hasMenu, generateTerminalTicket, TERMINAL_TICKET_TTL_SEC } from '../auth.js';
import { storage } from '../storage.js';
import { badRequest, forbidden, notFound, HttpError, unauthorized } from '../errors.js';
import { verifyPassword, burnPasswordCheck, MAX_PASSWORD_LENGTH } from '../crypto.js';
import { loginGuard } from '../rateLimit.js';
import { logger } from '../logger.js';
import { asyncHandler, bodyOf, actor } from './helpers.js';
import { oltStore, normalizeOltData, defaultOltData, oltHost } from '../olt/store.js';
import type { OltData } from '../olt/types.js';

/**
 * API modul Aktivasi OLT.
 *  - Baca  : menu 'olt' (generator & terminal) atau 'olt_settings'.
 *  - Ubah  : menu 'olt_settings' (kelola OLT, area, template, shortcut, speed).
 * Password CLI OLT hanya dikirim ke pengguna yang boleh mengelola OLT; pengguna lain
 * cukup memakai "Login otomatis" yang diisi oleh server.
 */
const router = Router();

const canEdit = (req: AuthenticatedRequest) => hasMenu(req.user, 'olt_settings');

function forClient(data: OltData, revealPasswords: boolean) {
  const oltConfigs: Record<string, any> = {};
  for (const [id, cfg] of Object.entries(data.oltConfigs)) {
    oltConfigs[id] = {
      ...cfg,
      password: revealPasswords ? cfg.password || '' : '',
      hasPassword: Boolean(cfg.password),
    };
  }
  return { ...data, oltConfigs };
}

function summarizeChanges(before: OltData, after: OltData): string {
  const parts: string[] = [];
  const diff = (label: string, a: Record<string, unknown>, b: Record<string, unknown>) => {
    const added = Object.keys(b).filter((k) => !(k in a));
    const removed = Object.keys(a).filter((k) => !(k in b));
    const changed = Object.keys(b).filter((k) => k in a && JSON.stringify(a[k]) !== JSON.stringify(b[k]));
    const fmt = (xs: string[]) => (xs.length > 5 ? `${xs.slice(0, 5).join(', ')} +${xs.length - 5}` : xs.join(', '));
    if (added.length) parts.push(`${label} ditambah: ${fmt(added)}`);
    if (removed.length) parts.push(`${label} dihapus: ${fmt(removed)}`);
    if (changed.length) parts.push(`${label} diubah: ${fmt(changed)}`);
  };
  diff('OLT', before.oltConfigs, after.oltConfigs);
  diff('Template', before.templates, after.templates);
  diff('Shortcut', before.terminalShortcuts, after.terminalShortcuts);
  if (JSON.stringify(before.speedProfiles) !== JSON.stringify(after.speedProfiles)) {
    parts.push(`Profile speed: ${after.speedProfiles.length} item`);
  }
  return parts.join(' | ') || 'Tidak ada perubahan';
}

// GET seluruh data OLT
// Selalu dibaca ulang dari MySQL: perubahan lewat phpMyAdmin langsung tampil.
router.get(
  '/data',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    await oltStore.refresh();
    res.json({ success: true, data: { ...forClient(oltStore.get(), canEdit(req)), canEdit: canEdit(req) } });
  })
);

// PUT ganti data OLT (hanya bagian yang dikirim)
router.put(
  '/data',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    if (!canEdit(req)) throw forbidden('Anda tidak memiliki akses untuk mengubah pengaturan OLT.');
    const b = bodyOf(req);
    // Data DB yang rusak tidak menghalangi penyimpanan (simpan dari UI memperbaikinya), KECUALI memori
    // belum pernah memegang data valid: menyimpan sebagian akan mengosongkan bagian lain.
    await oltStore.refresh().catch((err) => {
      if (!oltStore.hasValidData()) throw err;
    });
    const current = oltStore.get();

    // Password OLT yang tidak dikirim (undefined) dipertahankan dari data tersimpan.
    if (b.oltConfigs && typeof b.oltConfigs === 'object' && !Array.isArray(b.oltConfigs)) {
      for (const [id, cfg] of Object.entries<any>(b.oltConfigs)) {
        if (cfg && typeof cfg === 'object' && cfg.password === undefined && current.oltConfigs[id]) {
          cfg.password = current.oltConfigs[id].password;
        }
        if (cfg && typeof cfg === 'object') delete cfg.hasPassword;
      }
    }

    const next = normalizeOltData({
      oltConfigs: b.oltConfigs !== undefined ? b.oltConfigs : current.oltConfigs,
      templates: b.templates !== undefined ? b.templates : current.templates,
      terminalShortcuts: b.terminalShortcuts !== undefined ? b.terminalShortcuts : current.terminalShortcuts,
      speedProfiles: b.speedProfiles !== undefined ? b.speedProfiles : current.speedProfiles,
    });

    const details = summarizeChanges(current, next);
    await oltStore.replace(next);

    if (details !== 'Tidak ada perubahan') {
      storage.addAuditLog({
        username: actor(req),
        routerId: 'olt',
        routerName: 'Aktivasi OLT',
        action: 'UPDATE',
        targetType: 'OLT',
        targetName: 'Pengaturan OLT',
        details: details.slice(0, 2000),
      });
    }
    res.json({ success: true, data: { ...forClient(oltStore.get(), true), canEdit: true } });
  })
);

// POST muat ulang seluruh data bawaan (menimpa data OLT saat ini)
router.post(
  '/seed',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    if (!canEdit(req)) throw forbidden('Anda tidak memiliki akses untuk mengubah pengaturan OLT.');
    await oltStore.replace(defaultOltData());
    storage.addAuditLog({
      username: actor(req),
      routerId: 'olt',
      routerName: 'Aktivasi OLT',
      action: 'UPDATE',
      targetType: 'OLT',
      targetName: 'Pengaturan OLT',
      details: 'Memuat ulang seluruh data bawaan OLT (OLT, area, template, shortcut, speed).',
    });
    res.json({ success: true, data: { ...forClient(oltStore.get(), true), canEdit: true } });
  })
);

// GET cek konektivitas TCP ke OLT terdaftar (bukan host bebas, mencegah server dipakai memindai jaringan)
router.get(
  '/test-connection',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    const oltId = String(req.query.olt || '');
    await oltStore.refresh().catch(() => undefined);
    const cfg = oltStore.getOlt(oltId);
    if (!cfg) throw notFound('OLT tidak ditemukan.');
    const host = oltHost(cfg);
    const port = Number(req.query.port || 23);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw badRequest('Port tidak valid.');

    const result = await new Promise<{ reachable: boolean; latency?: number; message: string }>((resolve) => {
      const start = Date.now();
      const sock = new net.Socket();
      sock.setTimeout(3000);
      sock.once('connect', () => {
        const latency = Date.now() - start;
        sock.destroy();
        resolve({ reachable: true, latency, message: `Host ${host}:${port} terjangkau (${latency}ms)` });
      });
      sock.once('timeout', () => {
        sock.destroy();
        resolve({ reachable: false, message: `Timeout (3s): Host ${host}:${port} tidak merespons` });
      });
      sock.once('error', (err: any) => {
        sock.destroy();
        resolve({ reachable: false, message: `Gagal terhubung (${err?.code || err?.message})` });
      });
      sock.connect(port, host);
    });
    res.json({ success: true, data: { host, port, ...result } });
  })
);

// POST buka kunci tab "Terminal Telnet": pengguna memasukkan ulang login aplikasi.
// Gagal -> 400 (bukan 401) agar klien tidak menganggap sesi login utama berakhir.
router.post(
  '/terminal/unlock',
  asyncHandler(async (req: AuthenticatedRequest, res: Response) => {
    if (!hasMenu(req.user, 'olt')) throw forbidden('Anda tidak memiliki akses ke terminal OLT.');
    const b = bodyOf(req);
    const username = typeof b.username === 'string' ? b.username.trim().toLowerCase() : '';
    const password = typeof b.password === 'string' ? b.password : '';
    if (!username || !password) throw badRequest('Username dan password wajib diisi.');

    const ip = req.ip || 'unknown';
    const self = req.user!.username.toLowerCase();
    const lockedFor = loginGuard.check(ip, self);
    if (lockedFor > 0) {
      res.setHeader('Retry-After', String(lockedFor));
      throw new HttpError(429, `Terlalu banyak percobaan gagal. Coba lagi dalam ${Math.ceil(lockedFor / 60)} menit.`);
    }

    const user = storage.getUserById(req.user!.userId);
    if (!user) throw unauthorized();
    const ok =
      username === self && password.length <= MAX_PASSWORD_LENGTH
        ? (await verifyPassword(password, user.passwordHash)).ok
        : (await burnPasswordCheck(password.slice(0, MAX_PASSWORD_LENGTH)), false);
    if (!ok) {
      loginGuard.fail(ip, self);
      logger.warn(`Buka terminal OLT gagal untuk '${self}' dari ${ip}`);
      throw badRequest('Username atau password salah.');
    }
    loginGuard.success(ip, self);
    res.json({ success: true, data: { ticket: generateTerminalTicket(user), expiresInSec: TERMINAL_TICKET_TTL_SEC } });
  })
);

export default router;
