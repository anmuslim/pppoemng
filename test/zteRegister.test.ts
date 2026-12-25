import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildZteRegisterSteps,
  detectBridgeCard,
  runZteRegister,
  validateZteRegister,
  zteBridgeIndex,
  zteIfIndex6,
  zteIfIndexToPos,
  zteSlotPortToIfIndex,
  zteSnBytes,
  zteVlanList,
  type ZteRegisterInput,
} from '../server/olt/monitor/zteRegister.ts';
import type { SnmpClient, SnmpSetVarbind } from '../server/olt/monitor/snmp.ts';

const IF = zteSlotPortToIfIndex(1, 15); // gpon-olt_1/1/15
const base: ZteRegisterInput = {
  ifIndex: IF,
  onuId: 95,
  sn: 'ZTEGC8A2BC99',
  type: 'ALL',
  name: 'UJI_REG_SNMP',
  tcontProfile: 1879048203,
  vlan: 1150,
  wan: 'pppoe',
  vlanProfile: 'PPPoE1150',
  pppoeUser: 'uji_user',
  pppoePass: 'rahasia1',
  bridgeCard: 0,
};

test('indeks ZTE: ifIndex, ifIndex C6xx, bridge service-port (teruji di C320 & C300)', () => {
  assert.equal(IF, 268504832);
  assert.deepEqual(zteIfIndexToPos(IF), { slot: 1, port: 15 });
  assert.equal(zteIfIndex6(IF), 285278479); // 0x1101010F
  assert.equal(zteBridgeIndex(0, 15, 95), 0xa00e5e00); // C320 1/1/15:95
  assert.equal(zteBridgeIndex(0, 1, 1), 2684354560); // C300 slot 2 (kartu 0) 1/2/1:1
  assert.equal(zteIfIndexToPos(123), null);
});

test('SN & daftar VLAN dikodekan sesuai format OLT', () => {
  assert.equal(zteSnBytes('ZTEGC8A2BC99').toString('hex'), '5a544547c8a2bc99');
  assert.equal(zteSnBytes('5a544547c8a2bc99').toString('hex'), '5a544547c8a2bc99');
  assert.throws(() => zteSnBytes('ZTEG-123'));
  const v = zteVlanList([1190]);
  assert.equal(v.length, 24);
  assert.equal(v.toString('hex').slice(0, 4), '04a6');
});

test('deteksi kartu bridge dari service-port ONU yang sudah ada', () => {
  const onus = [
    { port: 1, onu: 1 },
    { port: 2, onu: 5 },
  ];
  assert.equal(detectBridgeCard(onus.map((o) => zteBridgeIndex(1, o.port, o.onu)), onus), 1);
  assert.equal(detectBridgeCard([], onus), null);
});

test('validasi masukan', () => {
  assert.deepEqual(validateZteRegister(base), []);
  const e = validateZteRegister({ ...base, name: 'ada spasi', vlan: 5000, onuId: 0, pppoePass: 'x'.repeat(26) });
  assert.equal(e.length, 4);
  assert.deepEqual(validateZteRegister({ ...base, wan: 'none', vlanProfile: undefined, pppoeUser: undefined, pppoePass: undefined }), []);
});

test('langkah SET: urutan, RowStatus createAndGo, WAN lewat tabel C6xx dulu lalu C3xx', () => {
  const steps = buildZteRegisterSteps(base);
  assert.deepEqual(
    steps.map((s) => s.id),
    ['onu', 'name', 'tcont', 'gemport', 'service-port', 'service', 'wan-ip']
  );
  const onu = steps[0].attempts[0];
  assert.equal(onu[2].oid, '1.3.6.1.4.1.3902.1012.3.28.1.1.9.268504832.95');
  assert.equal(onu[2].value, 4);
  const sp = steps[4].attempts[0];
  assert.ok(sp.every((v) => v.oid.includes('.2685296128.1')));
  const wan = steps[6].attempts;
  assert.equal(wan.length, 2);
  assert.ok(wan[0][0].oid.startsWith('1.3.6.1.4.1.3902.1082.500.20.2.17.2.1.2.285278479.95.1'));
  assert.ok(wan[1][0].oid.startsWith('1.3.6.1.4.1.3902.1012.3.50.16.4.1.2.268504832.95.1'));
  assert.ok(!steps[6].label.includes('rahasia1'), 'password tidak boleh ada di label');
  assert.equal(buildZteRegisterSteps({ ...base, wan: 'none' }).length, 6);
});

function fakeClient(fail: (vbs: SnmpSetVarbind[]) => Error | null) {
  const sent: SnmpSetVarbind[][] = [];
  const c = {
    set: async (vbs: SnmpSetVarbind[]) => {
      sent.push(vbs);
      const e = fail(vbs);
      if (e) throw e;
    },
    getMany: async () => new Map(),
  } as unknown as SnmpClient;
  return { c, sent };
}

test('runner: WAN C6xx ditolak → coba C3xx; gagal setelah registrasi → ONU dihapus lagi', async () => {
  // C6xx ditolak, C3xx diterima.
  let r = fakeClient((vbs) => (vbs[0].oid.includes('1082.500') ? new Error('SNMP error: CommitFailed') : null));
  let res = await runZteRegister(r.c, base);
  assert.equal(res.ok, true);
  assert.equal(res.steps[6].attempt, 1);

  // Service-port ditolak → berhenti & rollback (destroy RowStatus = 6).
  r = fakeClient((vbs) => (vbs[0].oid.includes('3902.1015.8.1.1.1') ? new Error('SNMP error: CommitFailed') : null));
  res = await runZteRegister(r.c, base);
  assert.equal(res.ok, false);
  assert.equal(res.rolledBack, true);
  assert.equal(res.steps[5].ok, false);
  const last = r.sent[r.sent.length - 1];
  assert.equal(last[0].oid, '1.3.6.1.4.1.3902.1012.3.28.1.1.9.268504832.95');
  assert.equal(last[0].value, 6);

  // Timeout di langkah pertama: tidak ada rollback (ONU belum tentu terdaftar).
  r = fakeClient(() => new Error('SNMP timeout: OLT tidak merespons.'));
  res = await runZteRegister(r.c, base);
  assert.equal(res.ok, false);
  assert.equal(res.rolledBack, false);
  assert.equal(r.sent.length, 1);
});
