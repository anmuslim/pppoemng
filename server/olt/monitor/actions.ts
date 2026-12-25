import { badRequest } from '../../errors.js';
import { SnmpClient, SnmpSetVarbind } from './snmp.js';
import type { OnuDriver, OnuRow } from './vendors.js';

/* ------------------------------------------------------------------ *
 *  Aksi ONU lewat SNMP SET (community read-write terpisah dari community baca).
 *  OID diambil dari MIB di folder MIB/:
 *   - ZTE C3xx : ZXGPON-SERVICE-MIB (zxGponOntActionsTable: reboot; zxGponOntDevMgmtTable: nama & RowStatus),
 *                ZXGPON-ONTMGMT-MIB (zxGponONTTable: admin state; zxGponONTActionTable: reboot cadangan)
 *   - ZTE C6xx : ZTE-AN-GPON-REMOTE-ONU-MIB (zxAnGponRmOnuOperTable / zxAnGponRmOnuTable),
 *                ZTE-AN-GPON-SERVICE-MIB (zxAnGponSrvOnuMgmtTable: nama & RowStatus)
 *   - C-Data   : NSCRTV-FTTX-GPON-MIB / NSCRTV-FTTX-EPON-MIB (onuInfoTable, onuAuthenticationConfigTable)
 *   - VSOL EPON: V1600D onuReset (pon + onu + action dalam satu PDU)
 *   - VSOL GPON: V1600G gOnuOp (gOnuOpPonInx + gOnuOpOnuInx + gOnuOpAction reboot(1) dalam satu PDU)
 *  C-Data profil 34592 belum punya MIB tulis: tanpa aksi.
 * ------------------------------------------------------------------ */

export type OnuAction = 'reboot' | 'rename' | 'disable' | 'enable' | 'delete';

export const ACTION_LABEL: Record<OnuAction, string> = {
  reboot: 'Reboot',
  rename: 'Ubah nama',
  disable: 'Nonaktifkan',
  enable: 'Aktifkan',
  delete: 'Hapus ONU',
};

const ALL: OnuAction[] = ['reboot', 'rename', 'disable', 'enable', 'delete'];

export const ACTIONS_BY_DRIVER: Record<OnuDriver, OnuAction[]> = {
  zte: ALL,
  zte6: ALL,
  'cdata-nscrtv-gpon': ALL,
  'cdata-nscrtv-epon': ['reboot', 'rename', 'disable', 'enable'],
  'cdata-34592': [],
  'vsol-gpon': ['reboot'],
  'vsol-epon': ['reboot'],
  none: [],
};

const ZTE3 = '1.3.6.1.4.1.3902.1012.3';
const ZTE6 = '1.3.6.1.4.1.3902.1082.500';
const NS_G = '1.3.6.1.4.1.17409.2.8.4';
const NS_E = '1.3.6.1.4.1.17409.2.3.4';
const VSOL_RESET = '1.3.6.1.4.1.37950.1.1.5.12.2.11';
/** V1600G: gOnuAuthList.gOnuOp (skalar gOnuOpPonInx.0, gOnuOpOnuInx.0, gOnuOpAction.0). */
const VSOL_G_OP = '1.3.6.1.4.1.37950.1.1.6.1.1.5';

/** Nama ONU yang aman untuk semua firmware (CLI ZTE menolak spasi). */
const NAME_RE = /^[A-Za-z0-9_.\-]{1,64}$/;

export function validateOnuName(v: unknown): string {
  const name = String(v ?? '').trim();
  if (!NAME_RE.test(name)) {
    throw badRequest('Nama ONU 1–64 karakter: huruf, angka, titik, garis bawah, atau tanda minus (tanpa spasi).');
  }
  return name;
}

const int = (oid: string, value: number): SnmpSetVarbind => ({ oid, type: 'int', value });
const str = (oid: string, value: string): SnmpSetVarbind => ({ oid, type: 'str', value });

/** Index baris ONU harus berupa angka bertitik (mencegah OID sembarang dari klien). */
const safeKey = (k: string) => {
  if (!/^\d+(\.\d+){0,3}$/.test(k)) throw badRequest('Index ONU tidak valid.');
  return k;
};

/**
 * Varbind SNMP SET untuk satu aksi, sebagai daftar alternatif: alternatif berikutnya hanya dicoba bila OLT
 * menolak yang sebelumnya dengan jelas (mis. genErr / objek tidak ada), tidak bila timeout.
 */
export function buildActionAttempts(driver: OnuDriver, row: OnuRow, action: OnuAction, name?: string): SnmpSetVarbind[][] {
  const k = safeKey(row.key);
  if (driver === 'zte' && action === 'reboot' && ACTIONS_BY_DRIVER.zte.includes('reboot')) {
    return [
      [int(`${ZTE3}.21.3.1.1.${k}`, 1)], // ZXGPON-SERVICE-MIB zxGponOntReboot = reboot(1)
      [int(`${ZTE3}.50.11.3.1.1.${k}`, 1)], // ZXGPON-ONTMGMT-MIB zxGponONTReboot = true (OMCI, firmware lama)
      // Firmware C3xx baru juga menjawab pohon C6xx (1082.500) dengan ifIndex gaya C6xx.
      ...(zte3To6Key(k) ? [[int(`${ZTE6}.20.2.1.10.1.1.${zte3To6Key(k)}`, 1)]] : []), // zxAnGponRmOnuReboot
    ];
  }
  return [buildActionVarbinds(driver, row, action, name)];
}

/**
 * Index ONU ZTE C3xx (ifIndex 0x10SSPP00 . onu) → index pohon C6xx (0x1101SSPP . onu).
 * Diverifikasi pada C300: SN 1649/1649 ONU cocok antara zxGponOntDevMgmtTable dan zxAnGponSrvOnuMgmtTable.
 */
export function zte3To6Key(k: string): string | null {
  const [i, o] = k.split('.').map(Number);
  if (!Number.isInteger(i) || !Number.isInteger(o) || i >>> 24 !== 0x10 || (i & 0xff) !== 0) return null;
  const slot = (i >>> 16) & 0xff;
  const port = (i >>> 8) & 0xff;
  return `${(0x11010000 | (slot << 8) | port) >>> 0}.${o}`;
}

/** Varbind SNMP SET (alternatif utama) untuk satu aksi. Melempar error bila driver tidak mendukung. */
export function buildActionVarbinds(driver: OnuDriver, row: OnuRow, action: OnuAction, name?: string): SnmpSetVarbind[] {
  if (!ACTIONS_BY_DRIVER[driver]?.includes(action)) {
    throw badRequest(`Aksi "${ACTION_LABEL[action]}" belum didukung untuk OLT ini.`);
  }
  const k = safeKey(row.key);
  switch (driver) {
    case 'zte':
      if (action === 'reboot') return [int(`${ZTE3}.21.3.1.1.${k}`, 1)]; // zxGponOntReboot = reboot(1)
      if (action === 'disable') return [int(`${ZTE3}.50.11.2.1.7.${k}`, 2)]; // zxGponONTAdminState lock
      if (action === 'enable') return [int(`${ZTE3}.50.11.2.1.7.${k}`, 1)];
      if (action === 'rename') return [str(`${ZTE3}.28.1.1.2.${k}`, name!)]; // zxGponOntDevMgmtName
      return [int(`${ZTE3}.28.1.1.9.${k}`, 6)]; // zxGponOntDevMgmtEntryStatus destroy
    case 'zte6':
      if (action === 'reboot') return [int(`${ZTE6}.20.2.1.10.1.1.${k}`, 1)]; // zxAnGponRmOnuReboot
      if (action === 'disable') return [int(`${ZTE6}.20.2.1.2.1.6.${k}`, 2)]; // zxAnGponRmOnuAdminState locked
      if (action === 'enable') return [int(`${ZTE6}.20.2.1.2.1.6.${k}`, 1)];
      if (action === 'rename') return [str(`${ZTE6}.10.2.3.3.1.2.${k}`, name!)]; // zxAnGponOnuMgmtName
      return [int(`${ZTE6}.10.2.3.3.1.50.${k}`, 6)]; // zxAnGponOnuMgmtRowStatus destroy
    case 'cdata-nscrtv-gpon': {
      const d = k.split('.')[0];
      if (action === 'reboot') return [int(`${NS_G}.1.1.10.${d}`, 1)]; // resetONU
      if (action === 'disable') return [int(`${NS_G}.1.1.8.${d}`, 2)]; // onuAdminStatus down
      if (action === 'enable') return [int(`${NS_G}.1.1.8.${d}`, 1)];
      if (action === 'rename') return [str(`${NS_G}.1.1.2.${d}`, name!)]; // onuName
      return [int(`${NS_G}.6.1.1.8.${d}`, 6)]; // onuAuthenRowStatus destroy
    }
    case 'cdata-nscrtv-epon': {
      const d = k.split('.')[0];
      if (action === 'reboot') return [int(`${NS_E}.1.1.17.${d}`, 1)];
      if (action === 'disable') return [int(`${NS_E}.1.1.9.${d}`, 2)];
      if (action === 'enable') return [int(`${NS_E}.1.1.9.${d}`, 1)];
      return [str(`${NS_E}.1.1.2.${d}`, name!)];
    }
    case 'vsol-gpon': {
      // Index ONU: "pon.onu" (V1600G) atau "slot.pon.onu" (V1600GT, slot selalu 0).
      const parts = k.split('.').map(Number);
      const [slot, pon, onu] = parts.length === 3 ? parts : [0, parts[0], parts[1]];
      if (parts.length < 2 || slot !== 0 || !(pon >= 1 && pon <= 16) || !(onu >= 1 && onu <= 128)) {
        throw badRequest('Nomor PON/ONU VSOL GPON tidak dikenali untuk reboot.');
      }
      return [int(`${VSOL_G_OP}.1.0`, pon), int(`${VSOL_G_OP}.2.0`, onu), int(`${VSOL_G_OP}.3.0`, 1)];
    }
    case 'vsol-epon': {
      const pon = Number(/(\d+)\D*$/.exec(row.pon)?.[1]);
      if (!pon || !row.onuId) throw badRequest('Nomor PON/ONU VSOL tidak terbaca.');
      return [int(`${VSOL_RESET}.1.0`, pon), int(`${VSOL_RESET}.2.0`, row.onuId), int(`${VSOL_RESET}.3.0`, 1)];
    }
    default:
      throw badRequest('Aksi belum didukung untuk OLT ini.');
  }
}

export async function runOnuAction(
  client: SnmpClient,
  driver: OnuDriver,
  row: OnuRow,
  action: OnuAction,
  name?: string
): Promise<void> {
  const attempts = buildActionAttempts(driver, row, action, name);
  let lastErr: unknown;
  for (const vbs of attempts) {
    try {
      await client.set(vbs);
      return;
    } catch (err) {
      lastErr = err;
      // Timeout: tidak diketahui apakah OLT sudah menjalankan → jangan kirim alternatif (hindari aksi ganda).
      if (!isRejected(err)) throw err;
    }
  }
  throw lastErr;
}

/** OLT menjawab dengan error-status (perintah pasti tidak dijalankan), bukan timeout / gangguan jaringan. */
const isRejected = (err: unknown) => {
  const m = String((err as any)?.message || err);
  return (
    !/timeout|timed out/i.test(m) &&
    /GeneralError|genErr|NoSuchName|NotWritable|NoAccess|NoCreation|InconsistentName|WrongType|WrongValue|BadValue|ReadOnly|CommitFailed|ResourceUnavailable|menolak/i.test(
      m
    )
  );
};
