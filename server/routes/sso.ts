import crypto from 'crypto';
import { Router, Request, Response, NextFunction } from 'express';
import { config } from '../config.js';
import { storage, AdminUser } from '../storage.js';
import { generateToken, generateSsoLinkTicket, publicUser, ssoTokenLifetimeMs, tokenVersion, verifySsoLinkTicket } from '../auth.js';
import { closeSsoTerminals } from '../olt/terminal.js';
import { badRequest, conflict, forbidden, HttpError, unauthorized } from '../errors.js';
import { createRateLimiter } from '../rateLimit.js';
import { logger } from '../logger.js';
import { asyncHandler, bodyOf } from './helpers.js';
import { authenticateCredentials } from './auth.js';

/**
 * SSO dari Whusnet Operasional. Whusnet menjawab "siapa user ini"; role dan menu tetap milik GAMAN.
 */
const router = Router();
const SSO_ID = /^[A-Za-z0-9_-]{1,64}$/;

const ssoLimiter = createRateLimiter({
  windowMs: 60_000,
  max: 120,
  key: (req) => req.ip || 'unknown',
});

/** Tukar kode sekali pakai ke Whusnet, server ke server. */
async function exchangeCode(code: string): Promise<{ id: string; name: string; session: string }> {
  const { whusnetInternalUrl, exchangeToken } = config.sso;
  if (!whusnetInternalUrl || !exchangeToken) throw new HttpError(503, 'SSO Whusnet belum dikonfigurasi.');

  let res: globalThis.Response;
  let data: any;
  try {
    res = await fetch(`${whusnetInternalUrl}/api/v1/sso/gaman/exchange`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${exchangeToken}` },
      body: JSON.stringify({ code }),
      redirect: 'error', // redirect berarti URL salah; token tidak boleh ikut terkirim ke tempat lain
      signal: AbortSignal.timeout(5000),
    });
    data = await res.json().catch(() => null);
  } catch (err: any) {
    logger.error('SSO: Whusnet tidak dapat dihubungi', { message: err?.message });
    throw new HttpError(502, 'Whusnet tidak dapat dihubungi. Coba lagi sebentar lagi.');
  }

  if (res.status === 401 || res.status === 422) {
    logger.warn(`SSO: kode ditolak Whusnet (HTTP ${res.status})`);
    throw unauthorized('Sesi masuk dari Whusnet sudah tidak berlaku. Muat ulang halaman.');
  }
  const id = String(data?.user?.id ?? '');
  const session = String(data?.session ?? '');
  if (!res.ok || !SSO_ID.test(id) || !SSO_ID.test(session)) {
    logger.error(`SSO: jawaban Whusnet tidak dikenali (HTTP ${res.status})`);
    throw new HttpError(502, 'Whusnet sedang bermasalah. Coba lagi sebentar lagi.');
  }
  return { id, name: String(data.user.name ?? ''), session };
}

async function finishLogin(user: AdminUser, ssoSession: string, patch: { ssoId?: string; passwordHash?: string }, details: string, res: Response, passwordProven = false) {
  const updated = await storage.updateUser(user.id, { ...patch, lastLogin: new Date().toISOString() });
  // Sesudah updateUser: hash yang di-upgrade mengubah tokenVersion.
  if (passwordProven) await storage.confirmSsoSession(ssoSession, updated.id, tokenVersion(updated), Date.now() + ssoTokenLifetimeMs());
  storage.addAuditLog({
    username: updated.username,
    routerId: 'system',
    routerName: 'Sistem',
    action: patch.ssoId ? 'UPDATE' : 'TEST',
    targetType: 'ROUTER',
    targetName: updated.username,
    details,
  });
  res.json({ success: true, token: generateToken(updated, ssoSession), user: publicUser(updated) });
}

router.post(
  '/',
  ssoLimiter,
  asyncHandler(async (req: Request, res: Response) => {
    const code = bodyOf(req).code;
    if (typeof code !== 'string' || !/^[A-Za-z0-9]{64}$/.test(code)) throw unauthorized('Kode masuk tidak valid.');

    const person = await exchangeCode(code);
    const user = storage.getUserBySsoId(person.id);
    if (!user) {
      res.status(409).json({
        success: false,
        code: 'SSO_NOT_LINKED',
        error: 'Akun GAMAN Anda belum terhubung.',
        linkTicket: generateSsoLinkTicket(person.id, person.session),
        name: person.name,
      });
      return;
    }
    if ((user.status || 'active') !== 'active') throw forbidden('Akun GAMAN Anda dinonaktifkan. Hubungi Superadmin.');

    // Mengenali user saja tidak cukup untuk membuka router dan OLT: tiap login Whusnet (sesi baru)
    // wajib membuktikan password GAMAN sekali, supaya akun Whusnet yang dicuri tidak ikut membuka GAMAN.
    if (!storage.isSsoSessionConfirmed(person.session, user.id, tokenVersion(user))) {
      res.status(409).json({
        success: false,
        code: 'SSO_PASSWORD_REQUIRED',
        error: 'Masukkan password GAMAN Anda.',
        linkTicket: generateSsoLinkTicket(person.id, person.session),
        name: person.name,
      });
      return;
    }

    await finishLogin(user, person.session, {}, `Pengguna '${user.username}' (${user.name}) masuk lewat Whusnet`, res);
  })
);

/**
 * User membuktikan password GAMAN: pertama kali sekaligus menghubungkan akun, berikutnya sekali
 * setiap login Whusnet. Satu endpoint supaya keduanya melewati pemeriksaan dan loginGuard yang sama.
 */
router.post(
  '/link',
  ssoLimiter,
  asyncHandler(async (req: Request, res: Response) => {
    const ticket = verifySsoLinkTicket(bodyOf(req).linkTicket);
    if (!ticket) throw new HttpError(410, 'Waktu menghubungkan akun habis. Muat ulang halaman.');
    const { ssoId, ssoSession } = ticket;

    const { user, newPasswordHash } = await authenticateCredentials(req, res);
    // Tidak pernah menimpa hubungan yang sudah ada: itu berarti mengambil alih akun orang lain.
    if (user.ssoId && user.ssoId !== ssoId) throw conflict('Akun GAMAN ini sudah terhubung ke user Whusnet lain. Hubungi Superadmin.');
    const linked = storage.getUserBySsoId(ssoId);
    if (linked && linked.id !== user.id) throw conflict('Akun Whusnet Anda sudah terhubung ke akun GAMAN lain. Hubungi Superadmin.');

    const firstTime = user.ssoId !== ssoId;
    await finishLogin(
      user,
      ssoSession,
      { ...(firstTime ? { ssoId } : {}), ...(newPasswordHash ? { passwordHash: newPasswordHash } : {}) },
      firstTime
        ? `Akun '${user.username}' dihubungkan ke user Whusnet #${ssoId}`
        : `Pengguna '${user.username}' (${user.name}) masuk lewat Whusnet dengan password`,
      res,
      true
    );
  })
);

function requireMenuToken(req: Request, _res: Response, next: NextFunction) {
  const given = Buffer.from(req.headers.authorization || '');
  const expected = Buffer.from(`Bearer ${config.sso.menuToken}`);
  if (!config.sso.menuToken || given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
    return next(unauthorized('Token tidak valid.'));
  }
  next();
}

/** User logout dari Whusnet: matikan sesi GAMAN yang berasal dari sesi Whusnet itu saja. */
router.post(
  '/logout',
  requireMenuToken,
  asyncHandler(async (req: Request, res: Response) => {
    const session = bodyOf(req).session;
    if (typeof session !== 'string' || !SSO_ID.test(session)) throw badRequest('Sesi tidak valid.');

    // Ditutup sesudah dicabut, supaya terminal tidak sempat tersambung lagi. Tetap ditutup walau database gagal.
    try {
      await storage.revokeSsoSession(session, Date.now() + ssoTokenLifetimeMs());
    } finally {
      closeSsoTerminals(session);
    }
    res.json({ success: true });
  })
);

/**
 * Daftar halaman yang boleh dibuka user, untuk sidebar Whusnet. Hanya tampilan: API tetap memeriksa sendiri.
 * Kosong sampai password GAMAN dimasukkan di sesi Whusnet itu, supaya menu tidak tampil sebelum bisa dibuka.
 */
router.get('/menus/:ssoId', requireMenuToken, (req: Request, res: Response) => {
  const user = storage.getUserBySsoId(req.params.ssoId);
  const session = req.get('X-Whusnet-Session') || '';
  let menus: string[] = [];
  if (user && (user.status || 'active') === 'active' && storage.isSsoSessionConfirmed(session, user.id, tokenVersion(user))) {
    menus = publicUser(user).allowedMenus.filter((m) => m !== 'olt_settings' && m !== 'database');
    if (user.role === 'superadmin') menus.push('database');
  }
  res.setHeader('Cache-Control', 'no-store');
  res.json({ success: true, linked: !!user, menus });
});

export default router;
