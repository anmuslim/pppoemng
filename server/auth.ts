import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import { storage, AdminUser, ALL_MENU_KEYS, OltAccess } from './storage.js';
import { config } from './config.js';
import { unauthorized, forbidden } from './errors.js';

export interface AuthPayload {
  userId: string;
  username: string;
  name: string;
  role: string;
  allowedMenus: string[];
  /** Pembatasan Monitoring OLT (null = semua OLT, hanya lihat). */
  oltAccess: OltAccess | null;
  /** ID sesi Whusnet asal token ini; kosong bila login langsung. Dicabut saat user logout dari Whusnet. */
  ssoSession?: string;
}

export interface AuthenticatedRequest extends Request {
  user?: AuthPayload;
}

/** Berubah setiap password diganti -> token lama otomatis tidak berlaku lagi. */
export function tokenVersion(user: AdminUser): string {
  return crypto.createHash('sha256').update(`${user.passwordHash}:${config.jwtSecret}`).digest('hex').slice(0, 16);
}

export function generateToken(user: AdminUser, ssoSession?: string): string {
  // Token SSO membawa ssoId (mati saat hubungan akun diputus) dan sid (mati saat logout dari Whusnet).
  const claims = { sub: user.id, tv: tokenVersion(user), ...(ssoSession ? { sso: user.ssoId, sid: ssoSession } : {}) };
  return jwt.sign(claims, config.jwtSecret, {
    expiresIn: (ssoSession ? config.sso.jwtExpiresIn : config.jwtExpiresIn) as jwt.SignOptions['expiresIn'],
    algorithm: 'HS256',
  });
}

export function publicUser(user: AdminUser) {
  return {
    id: user.id,
    username: user.username,
    name: user.name,
    role: user.role,
    allowedMenus: user.role === 'superadmin' ? [...ALL_MENU_KEYS] : user.allowedMenus || [],
    status: user.status || 'active',
    lastLogin: user.lastLogin,
    createdAt: user.createdAt,
    mustChangePassword: storage.hasDefaultPassword(user),
    oltAccess: user.oltAccess ?? null,
    ssoLinked: !!user.ssoId,
  };
}

/**
 * Wajib login. Peran, menu, dan status SELALU dibaca ulang dari penyimpanan,
 * jadi perubahan hak akses / suspend / hapus user berlaku seketika (bukan menunggu token kedaluwarsa).
 */
export function requireAuth(req: AuthenticatedRequest, _res: Response, next: NextFunction) {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return next(unauthorized());
  try {
    req.user = authenticateToken(header.slice(7));
  } catch (err) {
    return next(err);
  }
  next();
}

/** Verifikasi token JWT + status user terkini. Dipakai oleh requireAuth dan WebSocket terminal OLT. */
export function authenticateToken(token: string): AuthPayload {
  let decoded: jwt.JwtPayload;
  try {
    decoded = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }) as jwt.JwtPayload;
  } catch {
    throw unauthorized('Sesi login telah kedaluwarsa atau tidak valid.');
  }

  // Token dengan audience (mis. tiket terminal OLT) bukan token login.
  if (decoded.aud !== undefined) throw unauthorized('Sesi login tidak valid. Silakan login ulang.');

  const user = typeof decoded.sub === 'string' ? storage.getUserById(decoded.sub) : undefined;
  if (!user || decoded.tv !== tokenVersion(user)) {
    throw unauthorized('Sesi login tidak valid. Silakan login ulang.');
  }
  if (decoded.sso !== undefined && decoded.sso !== user.ssoId) {
    throw unauthorized('Hubungan akun dengan Whusnet sudah diputus.');
  }
  // Token SSO tanpa sid tidak bisa dicabut saat logout, jadi tidak diterima.
  if (decoded.sso !== undefined && (typeof decoded.sid !== 'string' || storage.isSsoSessionRevoked(decoded.sid))) {
    throw unauthorized('Sesi Whusnet sudah berakhir. Silakan masuk lagi dari Whusnet.');
  }
  if ((user.status || 'active') !== 'active') {
    throw unauthorized('Akun Anda dinonaktifkan. Hubungi Superadmin.');
  }

  return {
    userId: user.id,
    username: user.username,
    name: user.name,
    role: user.role,
    allowedMenus: user.role === 'superadmin' ? [...ALL_MENU_KEYS] : user.allowedMenus || [],
    oltAccess: user.oltAccess ?? null,
    ssoSession: decoded.sso !== undefined ? decoded.sid : undefined,
  };
}

/* ------------------------------------------------------------------ *
 *  Tiket tab "Terminal Telnet" (modul OLT).
 *  Didapat setelah pengguna memasukkan ulang username & password aplikasi;
 *  wajib disertakan oleh WebSocket terminal mode 'interactive'.
 *  Ikut tidak berlaku bila password diganti (tokenVersion berubah).
 * ------------------------------------------------------------------ */
const TERMINAL_TICKET_AUDIENCE = 'olt-terminal';
export const TERMINAL_TICKET_TTL_SEC = 12 * 60 * 60;

export function generateTerminalTicket(user: AdminUser): string {
  return jwt.sign({ sub: user.id, tv: tokenVersion(user) }, config.jwtSecret, {
    expiresIn: TERMINAL_TICKET_TTL_SEC,
    algorithm: 'HS256',
    audience: TERMINAL_TICKET_AUDIENCE,
  });
}

export function verifyTerminalTicket(ticket: unknown, userId: string): boolean {
  if (typeof ticket !== 'string' || !ticket) return false;
  try {
    const d = jwt.verify(ticket, config.jwtSecret, {
      algorithms: ['HS256'],
      audience: TERMINAL_TICKET_AUDIENCE,
    }) as jwt.JwtPayload;
    const user = storage.getUserById(userId);
    return !!user && d.sub === userId && d.tv === tokenVersion(user);
  } catch {
    return false;
  }
}

/* Tiket "hubungkan akun": bukti bahwa Whusnet sudah mengenali user, tapi akun GAMAN-nya belum diketahui. */
const SSO_LINK_AUDIENCE = 'sso-link';

/** Umur token SSO dalam milidetik: selama itu pencabutan sesi harus diingat. */
export function ssoTokenLifetimeMs(): number {
  const d = jwt.decode(
    jwt.sign({}, config.jwtSecret, { expiresIn: config.sso.jwtExpiresIn as jwt.SignOptions['expiresIn'] })
  ) as jwt.JwtPayload;
  return (d.exp! - d.iat!) * 1000;
}

export function generateSsoLinkTicket(ssoId: string, ssoSession: string): string {
  return jwt.sign({ sub: ssoId, sid: ssoSession }, config.jwtSecret, { expiresIn: '10m', algorithm: 'HS256', audience: SSO_LINK_AUDIENCE });
}

/** Identitas dan sesi Whusnet di dalam tiket, atau null bila tiket tidak sah/kedaluwarsa/sudah logout. */
export function verifySsoLinkTicket(ticket: unknown): { ssoId: string; ssoSession: string } | null {
  if (typeof ticket !== 'string' || !ticket) return null;
  try {
    const d = jwt.verify(ticket, config.jwtSecret, { algorithms: ['HS256'], audience: SSO_LINK_AUDIENCE }) as jwt.JwtPayload;
    if (typeof d.sub !== 'string' || typeof d.sid !== 'string' || storage.isSsoSessionRevoked(d.sid)) return null;
    return { ssoId: d.sub, ssoSession: d.sid };
  } catch {
    return null;
  }
}

export function hasMenu(user: AuthPayload | undefined, menu: string): boolean {
  return !!user && (user.role === 'superadmin' || user.allowedMenus.includes(menu));
}

export function requireSuperadmin(req: AuthenticatedRequest, _res: Response, next: NextFunction) {
  if (!req.user) return next(unauthorized());
  if (req.user.role !== 'superadmin') return next(forbidden('Akses khusus untuk Superadmin.'));
  next();
}

/** User harus memiliki minimal satu dari menu yang disebut (superadmin selalu lolos). */
export function requireMenu(...menus: string[]) {
  return (req: AuthenticatedRequest, _res: Response, next: NextFunction) => {
    if (!req.user) return next(unauthorized());
    if (req.user.role === 'superadmin') return next();
    if (menus.some((m) => req.user!.allowedMenus.includes(m))) return next();
    next(forbidden('Anda tidak memiliki akses ke menu ini.'));
  };
}

/** Terapkan requireMenu hanya untuk method tulis (POST/PUT/PATCH/DELETE). Baca cukup login. */
export function requireMenuForWrites(...menus: string[]) {
  const check = requireMenu(...menus);
  return (req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    if (req.method === 'GET' || req.method === 'HEAD') return next();
    check(req, res, next);
  };
}
