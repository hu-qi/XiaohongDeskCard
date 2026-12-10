import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const wire = require('../apps/wechat-miniprogram/lib/protocol.js');
const { createWifi, endpoint } = require('../apps/wechat-miniprogram/lib/wifi.js');
const { DeskBle } = require('../apps/wechat-miniprogram/lib/ble.js');

const content = { name: '张三', title: '开发者', organization: 'OpenHarmony', theme: 'classic' };
const command = { requestId: 101, expectedRevision: 4, content };
const goldenSet = 'd501010065000000040000002500d85615b2' +
  '06e5bca0e4b88909e5bc80e58f91e880850b4f70656e4861726d6f6e7907636c6173736963';
const goldenAck = 'd601000065000000050000004ed70fa6';
const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
function makeAck(id, revision, code = 0) {
  const out = new Uint8Array(16);
  const view = new DataView(out.buffer);
  out.set([0xd6, 1, code, 0]);
  view.setUint32(4, id, true); view.setUint32(8, revision, true);
  view.setUint32(12, wire.crc32(out.subarray(0, 12)), true);
  return out;
}

test('C/Python-independent Chinese UTF-8 SET golden vector', () => {
  const actual = wire.encodeSet(command);
  assert.equal(actual.length, 55);
  assert.equal(hex(actual), goldenSet);
  assert.equal(wire.crc32(actual.subarray(18)), 0xb21556d8);
});
test('ACK golden bytes and CRC/request/revision validation', () => {
  assert.equal(hex(makeAck(101, 5)), goldenAck);
  assert.deepEqual(wire.decodeAck(makeAck(101, 5).buffer, 101),
    { requestId: 101, revision: 5, resultCode: 0, result: 'OK' });
  assert.throws(() => wire.decodeAck(makeAck(101, 5), 102), /编号不匹配/);
  const corrupted = makeAck(101, 5); corrupted[10] ^= 1;
  assert.throws(() => wire.decodeAck(corrupted, 101), /CRC32/);
});
test('field limits, bad IDs and prohibited Unicode match C rules', () => {
  for (const id of [0, -1, 1.3, 4294967296, '10']) {
    assert.throws(() => wire.encodeSet({ ...command, requestId: id }), /uint32/);
  }
  for (const name of ['\ud800', '\udc00', '张\n三', 'a\u007fb', '\ufdd0',
    '\uffff', '汉'.repeat(17)]) {
    assert.throws(() => wire.encodeSet({ ...command, content: { ...content, name } }));
  }
  assert.throws(() => wire.encodeSet({
    ...command, content: { ...content, theme: 'unknown' }
  }), /主题/);
  assert.equal(wire.encodeSet({
    ...command, content: { ...content, name: '😀' }
  })[18], 4);
});
test('BEGIN/CHUNK/COMMIT fragmentation remains <=20-byte ATT value', () => {
  const frame = wire.encodeSet(command);
  const packets = wire.fragment(frame, 20);
  assert.equal(packets[0][0], 0xa1);
  assert.equal(packets.at(-1)[0], 0xa3);
  assert.ok(packets.every(p => p.length <= 20));
  const view = new DataView(packets[0].buffer);
  assert.equal(view.getUint16(1, true), frame.length);
  assert.equal(view.getUint32(3, true), wire.crc32(frame));
  const reconstructed = new Uint8Array(frame.length);
  let next = 0;
  for (const p of packets.slice(1, -1)) {
    const offset = new DataView(p.buffer).getUint16(1, true);
    assert.equal(offset, next);
    reconstructed.set(p.subarray(3), offset);
    next += p.length - 3;
  }
  assert.equal(hex(reconstructed), goldenSet);
  assert.throws(() => wire.fragment(frame, 6), /参数/);
});
test('Wi-Fi rejects plaintext or non-host URLs', () => {
  assert.throws(() => endpoint('http://192.168.1.10'), /HTTPS/);
  assert.throws(() => endpoint('http://127.0.0.1:8765'), /HTTPS/);
  assert.throws(() => endpoint('https://host.example.com/path'), /HTTPS/);
  assert.equal(endpoint(' https://desk.example.com/ '), 'https://desk.example.com');
});
test('Wi-Fi state then PUT confirms both saved content and rendered display', async () => {
  const calls = [];
  const api = { request(opts) {
    calls.push(opts);
    const state = { revision: 4, content, display: content };
    const data = opts.method === 'GET' ? state :
      { result: 'OK', state: { revision: 5, content, display: content } };
    opts.success({ statusCode: 200, data });
  }};
  const client = createWifi(api, 'https://desk.example.com', 'test-token');
  assert.equal((await client.status()).revision, 4);
  assert.equal((await client.update(command)).state.revision, 5);
  assert.equal(calls[1].method, 'PUT');
  assert.equal(calls[1].header.Authorization, 'Bearer test-token');
});
test('Wi-Fi rejects display mismatch and business revision conflict', async () => {
  const mismatched = { request(opts) {
    opts.success({ statusCode: 200, data: { result: 'OK',
      state: { revision: 5, content, display: { ...content, name: '旧名' } } } });
  }};
  await assert.rejects(createWifi(mismatched, 'https://desk.example.com', 'token')
    .update(command), /不一致/);
  const conflict = { request(opts) {
    opts.success({ statusCode: 409, data: { result: 'CONFLICT' } });
  }};
  await assert.rejects(createWifi(conflict, 'https://desk.example.com', 'token')
    .update(command), /CONFLICT/);
});

function mockBle({ wrongAck = false, failWrite = false, missingAck = false } = {}) {
  const state = { writes: [], connected: false };
  const ok = ({ success }) => success({});
  const api = {
    openBluetoothAdapter: ok,
    startBluetoothDevicesDiscovery: ok,
    stopBluetoothDevicesDiscovery: ok,
    onBluetoothDeviceFound(fn) { state.discovery = fn; },
    offBluetoothDeviceFound(fn) { if (state.discovery === fn) state.discovery = null; },
    createBLEConnection(opts) { state.connected = true; ok(opts); },
    closeBLEConnection(opts) { state.connected = false; ok(opts); },
    getBLEDeviceServices(opts) {
      opts.success({ services: [{ uuid: wire.SERVICE.toUpperCase() }] });
    },
    getBLEDeviceCharacteristics(opts) {
      opts.success({ characteristics: [
        { uuid: wire.COMMAND.toUpperCase(), properties: { write: true } },
        ...(missingAck ? [] : [{ uuid: wire.ACK.toUpperCase(),
          properties: { notify: true } }])
      ] });
    },
    onBLECharacteristicValueChange(fn) { state.changed = fn; },
    offBLECharacteristicValueChange(fn) { if (state.changed === fn) state.changed = null; },
    onBLEConnectionStateChange(fn) { state.connectedListener = fn; },
    offBLEConnectionStateChange(fn) {
      if (state.connectedListener === fn) state.connectedListener = null;
    },
    notifyBLECharacteristicValueChange: ok,
    writeBLECharacteristicValue(opts) {
      state.writes.push(new Uint8Array(opts.value));
      if (failWrite) { opts.fail({ errMsg: 'radio failed' }); return; }
      opts.success({});
      if (state.writes.at(-1)[0] === 0xa3) {
        queueMicrotask(() => state.changed({
          deviceId: 'phone-id', serviceId: wire.SERVICE.toUpperCase(),
          characteristicId: wire.ACK.toUpperCase(),
          value: makeAck(101, wrongAck ? 99 : 5).buffer
        }));
      }
    }
  };
  return { api, state };
}
test('BLE scans by advertised name without requiring advertised Service UUID', async () => {
  const { api, state } = mockBle();
  const ble = new DeskBle(api);
  const found = [];
  await ble.scan(item => found.push(item));
  state.discovery({ devices: [{ deviceId: '1', localName: 'other' },
    { deviceId: '2', localName: 'XiaohongDesk-01', RSSI: -51 }] });
  assert.equal(found.length, 1);
  assert.equal(found[0].deviceId, '2');
  await ble.stopScan();
  assert.equal(state.discovery, null);
});
test('BLE must complete packets then receive matching business ACK', async () => {
  const { api, state } = mockBle();
  const ble = new DeskBle(api);
  await ble.connect('phone-id');
  const ack = await ble.sendContent(command);
  assert.equal(ack.result, 'OK');
  assert.equal(ack.revision, 5);
  assert.deepEqual(state.writes.map(p => p[0]).filter(c => c !== 0xa2),
    [0xa1, 0xa3]);
  assert.ok(state.writes.every(p => p.length <= 20));
  assert.equal(ble.pending, null);
  await ble.close();
  assert.equal(state.connected, false);
});
test('BLE rejects wrong ACK revision and clears its pending request', async () => {
  const { api } = mockBle({ wrongAck: true });
  const ble = new DeskBle(api);
  await ble.connect('phone-id');
  await assert.rejects(ble.sendContent(command), /版本不符/);
  assert.equal(ble.pending, null);
  await ble.close();
});
test('BLE write failure does not retry or report success', async () => {
  const { api, state } = mockBle({ failWrite: true });
  const ble = new DeskBle(api);
  await ble.connect('phone-id');
  await assert.rejects(ble.sendContent(command), /writeBLECharacteristicValue/);
  assert.equal(state.writes.length, 1);
  assert.equal(ble.pending, null);
  await ble.close();
});
test('BLE missing notification characteristic fails closed', async () => {
  const { api, state } = mockBle({ missingAck: true });
  const ble = new DeskBle(api);
  await assert.rejects(ble.connect('phone-id'), /缺少/);
  assert.equal(ble.connected, false);
  assert.equal(state.connected, false);
});
