import test from 'node:test';
import assert from 'node:assert/strict';
import { TelnetCodec } from '../server/olt/terminal.js';

/** Codec Telnet mode interaktif (tab "Terminal Telnet"): negosiasi seperti PuTTY, tanpa DB. */

function setup(size = { cols: 120, rows: 40 }) {
  const written: number[] = [];
  const echoes: boolean[] = [];
  const socket = { destroyed: false, write: (b: Buffer) => written.push(...b) } as any;
  const codec = new TelnetCodec(socket, () => size, (r) => echoes.push(r));
  return { codec, written, echoes, size };
}

test('negosiasi: WILL ECHO/SGA diterima, DO NAWS dibalas ukuran jendela, opsi lain ditolak', () => {
  const { codec, written, echoes } = setup();
  const text = codec.decode(Buffer.from([255, 251, 1, 255, 251, 3, 255, 253, 31, 255, 253, 39, ...Buffer.from('Login:')]));
  assert.equal(text, 'Login:');
  const w = Buffer.from(written);
  assert.ok(w.includes(Buffer.from([255, 253, 1])), 'DO ECHO');
  assert.ok(w.includes(Buffer.from([255, 253, 3])), 'DO SGA');
  assert.ok(w.includes(Buffer.from([255, 251, 31])), 'WILL NAWS');
  assert.ok(w.includes(Buffer.from([255, 250, 31, 0, 120, 0, 40, 255, 240])), 'NAWS 120x40');
  assert.ok(w.includes(Buffer.from([255, 252, 39])), 'WONT opsi tidak dikenal');
  assert.deepEqual(echoes, [true]);
  assert.equal(codec.remoteEcho, true);
});

test('tidak membalas ulang negosiasi yang sama (tanpa loop)', () => {
  const { codec, written } = setup();
  codec.decode(Buffer.from([255, 251, 1]));
  const n = written.length;
  codec.decode(Buffer.from([255, 251, 1]));
  assert.equal(written.length, n);
});

test('urutan IAC & UTF-8 yang terpotong antar-chunk tetap utuh; SB dilewati; TTYPE dijawab', () => {
  const { codec, written } = setup();
  const euro = Buffer.from('€'); // 3 byte
  let out = codec.decode(Buffer.from([65, 255]));
  out += codec.decode(Buffer.from([251]));
  out += codec.decode(Buffer.from([1, euro[0]]));
  out += codec.decode(Buffer.from([euro[1], euro[2], 255, 250, 24, 1, 255]));
  out += codec.decode(Buffer.from([240, 255, 255, 66]));
  assert.equal(out, 'A€\uFFFDB'); // IAC IAC -> byte 0xFF (bukan UTF-8 valid -> U+FFFD)
  assert.ok(Buffer.from(written).includes(Buffer.from([255, 250, 24, 0, ...Buffer.from('XTERM'), 255, 240])));
});

test('WONT ECHO -> klien kembali echo lokal', () => {
  const { codec, echoes } = setup();
  codec.decode(Buffer.from([255, 251, 1, 255, 252, 1]));
  assert.deepEqual(echoes, [true, false]);
});

test('encode: Enter -> CR LF, byte 0xFF di-escape; resize dikirim ulang bila NAWS aktif', () => {
  const { codec, written, size } = setup();
  assert.deepEqual([...codec.encode('show onu\r')], [...Buffer.from('show onu\r\n')]);
  assert.deepEqual([...codec.encode('a\r\nb')], [...Buffer.from('a\r\nb')]);
  codec.sendSize();
  assert.equal(written.length, 0, 'NAWS belum disetujui -> tidak mengirim ukuran');
  codec.decode(Buffer.from([255, 253, 31]));
  written.length = 0;
  size.cols = 255;
  codec.sendSize();
  assert.deepEqual(written, [255, 250, 31, 0, 255, 255, 0, 40, 255, 240]);
});
