/**
 * Mode iframe: GAMAN dibuka dari Whusnet Operasional lewat /sso?tab=...&sub=...#code=...
 * Modul ini dibaca sekali saat aplikasi dimuat, sebelum React berjalan.
 */
const TABS = ['dashboard', 'routers', 'secrets', 'active', 'profiles', 'queues', 'pools', 'audit', 'users', 'olt', 'olt_monitor', 'database'];

const onSsoPath = window.location.pathname === '/sso';

/** Hanya di dalam iframe. Bila /sso dibuka langsung, tautan kiriman orang lain bisa memasukkan korban ke akun pengirim. */
export const isEmbedded = onSsoPath && window.parent !== window;

const query = new URLSearchParams(window.location.search);
const tab = query.get('tab');

const isTab = (v: unknown): v is string => typeof v === 'string' && TABS.includes(v);

export const embedTarget: { tab: string | null; sub: string | null } = {
  tab: isEmbedded && isTab(tab) ? tab : null,
  sub: isEmbedded ? query.get('sub') : null,
};

let ssoCode = isEmbedded ? new URLSearchParams(window.location.hash.slice(1)).get('code') : null;

// Kode langsung dihapus dari URL supaya tidak tertinggal di riwayat browser.
if (isEmbedded) window.history.replaceState(null, '', window.location.pathname + window.location.search);
else if (onSsoPath) window.history.replaceState(null, '', '/');

/** Kode sekali pakai; panggilan kedua mengembalikan null. */
export function takeSsoCode(): string | null {
  const code = ssoCode;
  ssoCode = null;
  return code;
}

/* ------------------------------------------------------------------ *
 *  Pesan dengan Whusnet (halaman induk).
 *  Induk pasti Whusnet: header frame-ancestors menolak situs lain. `host`
 *  dari URL hanya alamat tujuan; bila salah, browser tidak mengirim pesannya.
 *  Token dan kode masuk tidak pernah lewat sini.
 * ------------------------------------------------------------------ */
const parentOrigin = isEmbedded ? query.get('host') : null;

type OutMessage =
  | { type: 'gaman:ready' }
  | { type: 'gaman:navigated'; tab: string; sub: string | null }
  | { type: 'gaman:busy'; busy: boolean }
  | { type: 'gaman:linked' }
  | { type: 'gaman:reload' }
  | { type: 'gaman:session-expired' };

export function tellParent(message: OutMessage) {
  if (!parentOrigin) return;
  try {
    window.parent.postMessage(message, parentOrigin);
  } catch {
    /* `host` bukan origin yang sah */
  }
}

/** Dengarkan satu jenis pesan dari Whusnet. Mengembalikan fungsi untuk berhenti. */
export function onParentMessage(type: 'gaman:navigate' | 'gaman:theme', handler: (data: any) => void): () => void {
  if (!parentOrigin) return () => {};
  const listener = (e: MessageEvent) => {
    if (e.source === window.parent && e.origin === parentOrigin && e.data?.type === type) handler(e.data);
  };
  window.addEventListener('message', listener);
  return () => window.removeEventListener('message', listener);
}

export { isTab };

const busySources = new Set<string>();
/** Laporkan pekerjaan yang hilang bila iframe ditutup (sesi terminal OLT). */
export function setBusy(source: string, busy: boolean) {
  const before = busySources.size > 0;
  if (busy) busySources.add(source);
  else busySources.delete(source);
  const after = busySources.size > 0;
  if (before !== after) tellParent({ type: 'gaman:busy', busy: after });
}
