import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import snmp from 'net-snmp';
import { SnmpClient } from '../server/olt/monitor/snmp.js';
import { pollVendor } from '../server/olt/monitor/vendors.js';

/**
 * "Refresh yang tampil": SnmpClient mode scoped harus menghasilkan baris ONU yang identik dengan polling penuh,
 * termasuk tabel yang index-nya berbeda dari index ONU (VSOL EPON: onuOpmDiagTable ber-index { pon, onu }).
 */
const PORT = 16191;
const agent = snmp.createAgent(
  { port: PORT, disableAuthorization: true, accessControlModelType: snmp.AccessControlModelType.None },
  () => {}
);
after(() => agent.close());

const mib = agent.getMib();
const I = snmp.ObjectType.Integer;
const O = snmp.ObjectType.OctetString;
const RO = snmp.MaxAccess['read-only'];
const NA = snmp.MaxAccess['not-accessible'];
function table(name: string, oid: string, idx: string[], cols: Array<[number, number]>) {
  mib.registerProvider({
    name,
    type: snmp.MibProviderType.Table,
    oid,
    tableColumns: [
      ...idx.map((n, i) => ({ number: 1 + i, name: n, type: I, maxAccess: NA })),
      ...cols.map(([n, t]) => ({ number: n, name: `c${n}`, type: t, maxAccess: RO })),
    ],
    tableIndex: idx.map((n) => ({ columnName: n })),
  });
}
table(
  'auth',
  '1.3.6.1.4.1.37950.1.1.5.12.1.12.1',
  ['i'],
  [
    [2, I],
    [3, I],
    [5, I],
    [6, O],
    [7, O],
    [10, O],
    [11, O],
  ]
);
table(
  'opm',
  '1.3.6.1.4.1.37950.1.1.5.12.2.1.13.1',
  ['p', 'o'],
  [
    [3, O],
    [6, O],
    [7, O],
  ]
);
// Penanda akhir MIB: agen tiruan net-snmp macet bila walk melewati akhir MIB.
mib.registerProvider({
  name: 'end',
  type: snmp.MibProviderType.Scalar,
  oid: '1.3.6.1.4.1.99999.1',
  scalarType: I,
  maxAccess: RO,
});
mib.setScalarValue('end', 1);
let i = 0;
for (let p = 1; p <= 4; p++) {
  for (let o = 1; o <= 20; o++) {
    i++;
    const on = o % 5 !== 0;
    mib.addTableRow('auth', [
      i,
      p,
      o,
      on ? 1 : 0,
      Buffer.from([0, 0x11, 0x22, p, o, i]),
      'V2802RH',
      `PLG-${p}-${o}`,
      `loid${i}`,
    ]);
    mib.addTableRow('opm', [p, o, on ? '41.2' : '0', on ? '2.1' : '0', on ? `-${(17 + o / 4).toFixed(2)}` : '0']);
  }
}

test('refresh sebagian ONU (SNMP scoped) identik dengan polling penuh', async () => {
  const c = new SnmpClient({ host: '127.0.0.1', port: PORT, community: 'public', version: '2c' });
  try {
    const full = await pollVendor(c, 'vsol', { optical: true, details: true });
    assert.equal(full.driver, 'vsol-epon');
    assert.equal(full.onus.length, 80);
    const pick = full.onus.filter((_, n) => n % 13 === 0);
    const scope = pick.flatMap((o) => [o.key, `${/(\d+)$/.exec(o.pon)?.[1]}.${o.onuId}`]);
    const sc = c.scoped(scope);
    try {
      const part = await pollVendor(sc, 'vsol', { optical: true, details: true, knownDriver: full.driver });
      const got = new Map(part.onus.map((o) => [o.key, o]));
      for (const o of pick) assert.deepEqual(got.get(o.key), o, `ONU ${o.pon}:${o.onuId}`);
      assert.ok(
        pick.some((o) => o.rxPower !== null),
        'ada ONU online dengan Rx'
      );
      assert.ok(
        pick.some((o) => o.status === 'offline'),
        'ada ONU offline'
      );
    } finally {
      sc.close();
    }
  } finally {
    c.close();
  }
});
