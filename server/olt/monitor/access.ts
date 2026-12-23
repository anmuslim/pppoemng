import { AuthPayload, hasMenu } from '../../auth.js';

/* ------------------------------------------------------------------ *
 *  Hak akses Monitoring OLT per OLT.
 *   - Superadmin & pemegang "Pengaturan OLT" (olt_settings): semua OLT, lihat + aksi
 *     (mereka memang bisa mengubah konfigurasi/community OLT).
 *   - Pemegang "Monitoring OLT" saja: dibatasi oleh user.oltAccess:
 *       null                → semua OLT, hanya lihat (perilaku lama),
 *       mode 'all'          → semua OLT dengan level `level`,
 *       mode 'selected'     → hanya OLT di `devices`, level per OLT.
 *  'write' = aksi yang menulis ke OLT: reboot/ubah nama/nonaktif/aktif/hapus ONU,
 *  aktif/nonaktif port PON, dan menghapus catatan ONU hilang.
 * ------------------------------------------------------------------ */

export type OltLevel = 'none' | 'read' | 'write';

export const canManageOlt = (user: AuthPayload | undefined) => hasMenu(user, 'olt_settings');

export function oltLevel(user: AuthPayload | undefined, deviceId: string): OltLevel {
  if (!user) return 'none';
  if (canManageOlt(user)) return 'write';
  if (!hasMenu(user, 'olt_monitor')) return 'none';
  const a = user.oltAccess;
  if (!a) return 'read';
  if (a.mode === 'all') return a.level;
  return a.devices[deviceId] || 'none';
}
