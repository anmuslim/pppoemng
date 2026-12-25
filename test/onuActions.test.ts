import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildActionAttempts, runOnuAction, ACTIONS_BY_DRIVER, zte3To6Key } from '../server/olt/monitor/actions.ts';
import type { OnuRow } from '../server/olt/monitor/vendors.ts';

const row = (key: string, pon = 'x'): OnuRow =>
  ({ key, pon, onuId: Number(key.split('.').pop()), status: 'online' }) as unknown as OnuRow;

test('ZTE C3xx reboot: SERVICE-MIB zxGponOntReboot dulu, ONTMGMT sebagai cadangan', () => {
  const a = buildActionAttempts('zte', row('268634112.77'), 'reboot');
  assert.deepEqual(
    a.map((vbs) => vbs.map((v) => `${v.oid}=${v.value}`)),
    [
      ['1.3.6.1.4.1.3902.1012.3.21.3.1.1.268634112.77=1'],
      ['1.3.6.1.4.1.3902.1012.3.50.11.3.1.1.268634112.77=1'],
      [`1.3.6.1.4.1.3902.1082.500.20.2.1.10.1.1.${0x11010308}.77=1`],
    ]
  );
  assert.equal(buildActionAttempts('zte', row('268634112.77'), 'disable').length, 1);
});

test('VSOL GPON reboot: gOnuOp pon + onu + reboot(1) dalam satu PDU (V1600G & V1600GT)', () => {
  assert.ok(ACTIONS_BY_DRIVER['vsol-gpon'].includes('reboot'));
  const want = (p: number, o: number) => [
    `1.3.6.1.4.1.37950.1.1.6.1.1.5.1.0=${p}`,
    `1.3.6.1.4.1.37950.1.1.6.1.1.5.2.0=${o}`,
    '1.3.6.1.4.1.37950.1.1.6.1.1.5.3.0=1',
  ];
  const vb = (k: string) => buildActionAttempts('vsol-gpon', row(k), 'reboot')[0].map((v) => `${v.oid}=${v.value}`);
  assert.deepEqual(vb('3.17'), want(3, 17));
  assert.deepEqual(vb('0.2.5'), want(2, 5));
  assert.throws(() => vb('1.2.5'), /tidak dikenali/); // slot selain 0 belum diketahui petanya
  assert.throws(() => buildActionAttempts('vsol-gpon', row('3.17'), 'delete'), /belum didukung/);
});

function fakeClient(answers: Array<Error | null>) {
  const sent: string[] = [];
  return {
    sent,
    set: async (vbs: Array<{ oid: string }>) => {
      sent.push(vbs[0].oid);
      const a = answers.shift();
      if (a) throw a;
    },
  };
}

test('runOnuAction: genErr → coba alternatif; timeout → berhenti (hindari reboot ganda)', async () => {
  const c1 = fakeClient([new Error('SNMP error: GeneralError: General error'), null]);
  await runOnuAction(c1 as any, 'zte', row('268634112.77'), 'reboot');
  assert.equal(c1.sent.length, 2); // berhenti begitu berhasil

  const c2 = fakeClient([new Error('SNMP timeout: OLT tidak merespons.')]);
  await assert.rejects(runOnuAction(c2 as any, 'zte', row('268634112.77'), 'reboot'), /timeout/);
  assert.equal(c2.sent.length, 1);

  const g = () => new Error('SNMP error: GeneralError');
  const c3 = fakeClient([g(), g(), g()]);
  await assert.rejects(runOnuAction(c3 as any, 'zte', row('268634112.77'), 'reboot'), /GeneralError/);
  assert.equal(c3.sent.length, 3);
});

test('zte3To6Key: ifIndex C3xx → C6xx (terverifikasi di C300: gpon-olt_1/3/1 0x10030100 → 0x11010301)', () => {
  assert.equal(zte3To6Key(`${0x10030100}.5`), `${0x11010301}.5`);
  assert.equal(zte3To6Key(`${0x10010100}.8`), `${0x11010101}.8`); // gpon-olt_1/1/1:8
  assert.equal(zte3To6Key(`${0x11010301}.5`), null); // sudah gaya C6xx
  assert.equal(zte3To6Key('abc'), null);
});
