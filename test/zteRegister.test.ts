import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyZteItemChange,
  buildZteRegisterSteps,
  detectBridgeCard,
  itemUpdateInPlace,
  runZteRegister,
  sameSubnet,
  validateZteConfigSet,
  validateZteRegister,
  zteBridgeIndex,
  zteIfIndex6,
  zteIfIndexToPos,
  zteSlotPortToIfIndex,
  zteSnBytes,
  zteVlanList,
  ZteChangeRefused,
  type ZteOnuCtx,
  type ZteRegisterInput,
} from '../server/olt/monitor/zteRegister.ts';
import type { SnmpClient, SnmpSetVarbind } from '../server/olt/monitor/snmp.ts';

const IF = zteSlotPortToIfIndex(1, 15); // gpon-olt_1/1/15
const X: ZteOnuCtx = { ifIndex: IF, onuId: 95, card: 0, defaultTraffic: 1879048193 };
const base: ZteRegisterInput = {
  ifIndex: IF,
  onuId: 95,
  sn: 'ZTEGC8A2BC99',
  type: 'ALL',
  name: 'DYG1_UJI_REG',
  tconts: [{ id: 1, name: 'INET', profile: 1879048203 }],
  gems: [{ id: 1, name: 'INET', tcont: 1, up: null, down: null }],
  servicePorts: [{ id: 1, vport: 1, description: '', userVlan: 1150, cvlan: 1150, svlan: null }],
  services: [{ id: 1, name: 'INET', gem: 1, vlan: 1150 }],
  wans: [{ id: 1, mode: 'pppoe', vlanProfile: 'PPPoE1150', host: 1, pppoeUser: 'uji_user', pppoePass: 'rahasia1' }],
  bridgeCard: 0,
};

test('indeks ZTE: ifIndex, ifIndex C6xx, bridge service-port (teruji di C320 & C300)', () => {
  assert.equal(IF, 268504832);
  assert.deepEqual(zteIfIndexToPos(IF), { slot: 1, port: 15 });
  assert.equal(zteIfIndex6(IF), 285278479); // 0x1101010F
  assert.equal(zteBridgeIndex(0, 15, 95), 0xa00e5e00); // C320 1/1/15:95 vport 1
  assert.equal(zteBridgeIndex(0, 15, 95, 2), 0xa00e5e01); // vport 2
  assert.equal(zteBridgeIndex(0, 1, 1), 2684354560); // C300 slot 2 (kartu 0) 1/2/1:1
  assert.equal(zteIfIndexToPos(123), null);
});

test('SN, daftar VLAN, subnet', () => {
  assert.equal(zteSnBytes('ZTEGC8A2BC99').toString('hex'), '5a544547c8a2bc99');
  assert.equal(zteSnBytes('5a544547c8a2bc99').toString('hex'), '5a544547c8a2bc99');
  assert.throws(() => zteSnBytes('ZTEG-123'));
  const v = zteVlanList([1190]);
  assert.equal(v.length, 24);
  assert.equal(v.toString('hex').slice(0, 4), '04a6');
  assert.equal(sameSubnet('10.3.6.17', '10.3.0.1', 21), true); // contoh static nyata di C300
  assert.equal(sameSubnet('192.0.2.10', '10.103.14.1', 24), false);
});

test('deteksi kartu bridge dari service-port ONU yang sudah ada', () => {
  const onus = [
    { port: 1, onu: 1 },
    { port: 2, onu: 5 },
  ];
  assert.equal(detectBridgeCard(onus.map((o) => zteBridgeIndex(1, o.port, o.onu)), onus), 1);
  assert.equal(detectBridgeCard([], onus), null);
});

test('validasi silang: referensi T-CONT/GEM/VLAN, ID ganda, password', () => {
  assert.deepEqual(validateZteRegister(base), []);
  const bad = validateZteConfigSet({
    tconts: [
      { id: 1, name: 'A', profile: 5 },
      { id: 1, name: 'B', profile: 5 },
    ],
    gems: [{ id: 1, name: 'G', tcont: 3, up: null, down: null }],
    servicePorts: [{ id: 1, vport: 2, description: '', userVlan: 100, cvlan: 100, svlan: null }],
    services: [{ id: 1, name: 'S', gem: 1, vlan: 200 }],
    wans: [{ id: 1, mode: 'static', vlanProfile: 'X', host: 1, ipProfile: 'P', ip: '10.0.0.300', prefix: 24 }],
  });
  const txt = bad.join(' | ');
  assert.match(txt, /T-CONT: ID 1 dipakai dua kali/);
  assert.match(txt, /GEM 1: T-CONT 3 tidak ada/);
  assert.match(txt, /vport 2 tidak punya GEM port 2/);
  assert.match(txt, /VLAN 200 tidak ada di service-port/);
  assert.match(txt, /alamat IP tidak valid/);
  // WAN PPPoE yang sudah ada: password kosong = tidak diubah.
  const noPass = { ...base, wans: [{ ...base.wans[0], pppoePass: '' }] };
  assert.ok(validateZteConfigSet(noPass).some((x) => /password/.test(x)));
  assert.deepEqual(validateZteConfigSet(noPass, { requirePasswordFor: () => false }), []);
});

test('langkah registrasi: urutan, banyak item, WAN lewat tabel C6xx dulu lalu C3xx', () => {
  const two: ZteRegisterInput = {
    ...base,
    tconts: [...base.tconts, { id: 2, name: 'T2', profile: 1879048202 }],
    gems: [...base.gems, { id: 2, name: 'G2', tcont: 2, up: 1879048202, down: 1879048202 }],
    servicePorts: [...base.servicePorts, { id: 2, vport: 2, description: 'UJI2', userVlan: 1014, cvlan: 1014, svlan: 2000 }],
    services: [...base.services, { id: 2, name: 'S2', gem: 2, vlan: 1014 }],
  };
  assert.deepEqual(validateZteRegister(two), []);
  const steps = buildZteRegisterSteps(two);
  assert.deepEqual(
    steps.map((s) => s.id),
    ['onu', 'name', 'tcont-1', 'tcont-2', 'gem-1', 'gem-2', 'servicePort-1', 'servicePort-2', 'service-1', 'service-2', 'wan-1']
  );
  const sp2 = steps.find((s) => s.id === 'servicePort-2')!.attempts[0];
  assert.ok(sp2.every((v) => v.oid.endsWith('.2685296129.2')));
  assert.ok(sp2.some((v) => v.oid.includes('.1.1.1.10.') && v.value === 2000), 'S-VID di kolom 10');
  const wan = steps.find((s) => s.id === 'wan-1')!.attempts;
  assert.equal(wan.length, 2);
  assert.ok(wan[0][0].oid.startsWith('1.3.6.1.4.1.3902.1082.500.20.2.17.2.1.2.285278479.95.1'));
  assert.ok(wan[1][0].oid.startsWith('1.3.6.1.4.1.3902.1012.3.50.16.4.1.2.268504832.95.1'));
  assert.ok(!steps.some((s) => s.label.includes('rahasia1')), 'password tidak boleh ada di label');
  // Static: prefix Unsigned32, IP 4 byte.
  const st = buildZteRegisterSteps({
    ...base,
    wans: [{ id: 1, mode: 'static', vlanProfile: 'PPPoE1014', host: 1, ipProfile: 'STATIC_1014', ip: '10.103.14.20', prefix: 24 }],
  });
  const vb = st[st.length - 1].attempts[0];
  assert.equal(vb.find((v) => v.oid.includes('.17.2.1.9.'))!.type, 'uint');
  assert.equal((vb.find((v) => v.oid.includes('.17.2.1.8.'))!.value as Buffer).toString('hex'), '0a670e14');
});

test('ubah item: SET langsung vs hapus + buat ulang (sesuai uji OLT)', () => {
  const t = base.tconts[0];
  assert.equal(itemUpdateInPlace(X, 'tcont', t, { ...t, profile: 7 })!.length, 1);
  const g = base.gems[0];
  const toDefault = itemUpdateInPlace(X, 'gem', { ...g, up: 9 }, g)!;
  assert.equal(toDefault[0].value, 1879048193, 'kembali ke profil default');
  assert.equal(itemUpdateInPlace(X, 'gem', g, { ...g, tcont: 2 }), null);
  const sp = base.servicePorts[0];
  assert.equal(itemUpdateInPlace(X, 'servicePort', sp, { ...sp, description: 'X' })!.length, 1);
  assert.equal(itemUpdateInPlace(X, 'servicePort', sp, { ...sp, userVlan: 1014 }), null);
  const sv = base.services[0];
  assert.deepEqual(itemUpdateInPlace(X, 'service', sv, { ...sv }), []);
  assert.equal(itemUpdateInPlace(X, 'service', sv, { ...sv, vlan: 1014 }), null);
  const w = base.wans[0];
  assert.equal(itemUpdateInPlace(X, 'wan', w, { ...w, pppoeUser: 'baru', pppoePass: '' })!.length, 1);
  assert.equal(itemUpdateInPlace(X, 'wan', w, { ...w, vlanProfile: 'PPPoE1014' }), null);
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

test('runner registrasi: WAN C6xx ditolak → C3xx; gagal setelah registrasi → ONU dihapus lagi', async () => {
  let r = fakeClient((vbs) => (vbs[0].oid.includes('1082.500') ? new Error('SNMP error: CommitFailed') : null));
  let res = await runZteRegister(r.c, base);
  assert.equal(res.ok, true);
  assert.equal(res.steps.find((s) => s.id === 'wan-1')!.attempt, 1);

  r = fakeClient((vbs) => (vbs[0].oid.includes('3902.1015.8.1.1.1') ? new Error('SNMP error: CommitFailed') : null));
  res = await runZteRegister(r.c, base);
  assert.equal(res.ok, false);
  assert.equal(res.rolledBack, true);
  const last = r.sent[r.sent.length - 1];
  assert.equal(last[0].oid, '1.3.6.1.4.1.3902.1012.3.28.1.1.9.268504832.95');
  assert.equal(last[0].value, 6);

  r = fakeClient(() => new Error('SNMP timeout: OLT tidak merespons.'));
  res = await runZteRegister(r.c, base);
  assert.equal(res.ok, false);
  assert.equal(res.rolledBack, false);
  assert.equal(r.sent.length, 1);
});

test('ubah item: buat ulang gagal → item lama dikembalikan; WAN PPPoE tanpa password ditolak sebelum SET', async () => {
  const sv = base.services[0];
  let n = 0;
  let r = fakeClient((vbs) => (vbs.some((v) => v.oid.includes('.50.21.1.1.30.') && v.value === 4) && n++ === 0 ? new Error('SNMP error: CommitFailed') : null));
  const res = await applyZteItemChange(r.c, X, 'service', 'update', sv, { ...sv, vlan: 1014 });
  assert.equal(res.ok, false);
  assert.equal(res.restored, true);
  assert.equal(r.sent.length, 3); // hapus, buat baru (gagal), buat lama

  r = fakeClient(() => null);
  const w = base.wans[0];
  await assert.rejects(
    applyZteItemChange(r.c, X, 'wan', 'update', w, { ...w, vlanProfile: 'PPPoE1014', pppoePass: '' }),
    ZteChangeRefused
  );
  assert.equal(r.sent.length, 0);
});
