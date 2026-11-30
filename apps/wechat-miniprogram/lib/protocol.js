'use strict';

// Desk Wire v1: same bytes as firmware/core/src/desk_wire.c.
// Pure CommonJS, no TextEncoder/Buffer/npm dependencies (WeChat JSCore compatible).
const SERVICE = '79b468bd-306c-58a8-9415-c9e9c993bdfa';
const COMMAND = '44b4cc5b-14fe-54c2-bc82-e980802e2052';
const ACK = 'e740d824-fa27-58c3-8bb9-085f74a31869';
const THEMES = ['classic', 'modern', 'minimal'];
const RESULTS = ['OK', 'BAD_INPUT', 'UNAUTHORIZED', 'CONFLICT',
  'DUPLICATE_ID', 'STORE_ERROR', 'RENDER_ERROR', 'REVISION_EXHAUSTED'];

function uint32(n, nonzero) {
  return typeof n === 'number' && Number.isInteger(n) &&
    n >= (nonzero ? 1 : 0) && n <= 0xffffffff;
}

function utf8(value, limit, mandatory) {
  if (typeof value !== 'string' || (mandatory && !value.length)) {
    throw new Error('桌牌字段不能为空或类型错误');
  }
  const bytes = [];
  for (let i = 0; i < value.length; i++) {
    let cp = value.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff) {
      if (i + 1 >= value.length) throw new Error('不完整的 Unicode 代理对');
      const low = value.charCodeAt(++i);
      if (low < 0xdc00 || low > 0xdfff) throw new Error('无效 Unicode 代理对');
      cp = 0x10000 + ((cp - 0xd800) << 10) + low - 0xdc00;
    } else if (cp >= 0xdc00 && cp <= 0xdfff) {
      throw new Error('无效 Unicode 代理对');
    }
    if (cp < 0x20 || (cp >= 0x7f && cp <= 0x9f) ||
        (cp >= 0xfdd0 && cp <= 0xfdef) || (cp & 0xfffe) === 0xfffe) {
      throw new Error('桌牌文本含固件不允许的控制字符');
    }
    if (cp < 0x80) bytes.push(cp);
    else if (cp < 0x800) bytes.push(0xc0 | (cp >> 6), 0x80 | (cp & 63));
    else if (cp < 0x10000) {
      bytes.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    } else {
      bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 63),
        0x80 | ((cp >> 6) & 63), 0x80 | (cp & 63));
    }
    if (bytes.length >= limit) throw new Error('字段超出 UTF-8 字节上限 ' + (limit - 1));
  }
  return bytes;
}

function fieldsFor(content) {
  if (!content || !THEMES.includes(content.theme)) {
    throw new Error('主题必须为 classic、modern 或 minimal');
  }
  return [
    utf8(content.name, 49, true),
    utf8(content.title, 65, false),
    utf8(content.organization, 97, false),
    utf8(content.theme, 17, true)
  ];
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = (crc ^ bytes[i]) >>> 0;
    for (let j = 0; j < 8; j++) {
      crc = ((crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0)) >>> 0;
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function encodeSet(command) {
  if (!command || !uint32(command.requestId, true) ||
      !uint32(command.expectedRevision, false)) {
    throw new Error('requestId / expectedRevision 必须是 uint32');
  }
  const fields = fieldsFor(command.content);
  const size = 18 + fields.reduce((sum, bytes) => sum + 1 + bytes.length, 0);
  if (size > 384) throw new Error('协议帧超限');
  const result = new Uint8Array(size);
  const view = new DataView(result.buffer);
  result.set([0xd5, 1, 1, 0]);
  view.setUint32(4, command.requestId, true);
  view.setUint32(8, command.expectedRevision, true);
  view.setUint16(12, size - 18, true);
  let position = 18;
  fields.forEach(bytes => {
    result[position++] = bytes.length;
    result.set(bytes, position);
    position += bytes.length;
  });
  view.setUint32(14, crc32(result.subarray(18)), true);
  return result;
}

function fragment(frame, maxWriteBytes) {
  if (!(frame instanceof Uint8Array) || frame.length < 18 ||
      frame.length > 384 || !Number.isInteger(maxWriteBytes) ||
      maxWriteBytes < 7 || maxWriteBytes > 65535) {
    throw new Error('分片参数错误');
  }
  const begin = new Uint8Array(7);
  const beginView = new DataView(begin.buffer);
  begin[0] = 0xa1;
  beginView.setUint16(1, frame.length, true);
  beginView.setUint32(3, crc32(frame), true);
  const packets = [begin];
  const chunkSize = maxWriteBytes - 3;
  for (let offset = 0; offset < frame.length; offset += chunkSize) {
    const part = frame.subarray(offset, offset + chunkSize);
    const packet = new Uint8Array(part.length + 3);
    packet[0] = 0xa2;
    new DataView(packet.buffer).setUint16(1, offset, true);
    packet.set(part, 3);
    packets.push(packet);
  }
  packets.push(new Uint8Array([0xa3]));
  return packets;
}

function decodeAck(data, expectedRequestId) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.length !== 16 || bytes[0] !== 0xd6 || bytes[1] !== 1 ||
      bytes[3] !== 0 || bytes[2] >= RESULTS.length) {
    throw new Error('设备业务 ACK 格式错误');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(12, true) !== crc32(bytes.subarray(0, 12))) {
    throw new Error('设备业务 ACK CRC32 校验失败');
  }
  const requestId = view.getUint32(4, true);
  if (!uint32(requestId, true) || requestId !== expectedRequestId) {
    throw new Error('设备业务 ACK 请求编号不匹配');
  }
  return { requestId, revision: view.getUint32(8, true),
    resultCode: bytes[2], result: RESULTS[bytes[2]] };
}

module.exports = { SERVICE, COMMAND, ACK, THEMES, RESULTS, crc32,
  encodeSet, fragment, decodeAck, fieldsFor, uint32 };
