'use strict';

const { encodeSet, uint32 } = require('./protocol');

// Deliberately require TLS: production pairing tokens must not travel over HTTP.
// The loopback-only host simulator is for desktop tests, not a production WS63 endpoint.
function endpoint(input) {
  const trimmed = typeof input === 'string' ? input.trim().replace(/\/+$/, '') : '';
  if (!/^https:\/\/[a-zA-Z0-9.-]+(?::[0-9]{1,5})?$/.test(trimmed)) {
    throw new Error('Wi-Fi 仅允许 HTTPS 主机地址；请先为设备配置 TLS');
  }
  return trimmed;
}

function call(api, options) {
  return new Promise((resolve, reject) => {
    api.request(Object.assign({}, options, {
      success(response) {
        let data = response.data;
        if (typeof data === 'string') {
          try { data = JSON.parse(data); } catch (_e) {
            reject(new Error('设备返回了无效 JSON')); return;
          }
        }
        if (response.statusCode < 200 || response.statusCode >= 300) {
          const code = data && data.result ? data.result : 'HTTP_' + response.statusCode;
          reject(new Error('设备拒绝请求：' + code)); return;
        }
        resolve(data);
      },
      fail(error) {
        reject(new Error('网络请求失败，写入结果可能未知：' +
          (error && error.errMsg ? error.errMsg : '网络不可达')));
      }
    }));
  });
}

function createWifi(api, baseUrl, token) {
  const base = endpoint(baseUrl);
  if (typeof token !== 'string' || !token.trim()) {
    throw new Error('请输入设备授权令牌');
  }
  // Do not log or persist tokens; they remain only in the in-memory page instance.
  const header = { 'Content-Type': 'application/json',
    'Authorization': 'Bearer ' + token.trim() };

  async function status() {
    const result = await call(api, {
      url: base + '/api/v1/desk/status', method: 'GET',
      header, timeout: 10000
    });
    if (!result || !uint32(result.revision, false) || !result.content ||
        !result.display) throw new Error('状态响应不符合 Desk 协议');
    return result;
  }

  async function update(command) {
    encodeSet(command); // Validate using the same length and Unicode rules as BLE.
    const result = await call(api, {
      url: base + '/api/v1/desk/content', method: 'PUT',
      header, data: command, timeout: 15000
    });
    if (!result || result.result !== 'OK' || !result.state ||
        !uint32(result.state.revision, false) ||
        result.state.revision !== command.expectedRevision + 1 ||
        !result.state.content || !result.state.display) {
      throw new Error('响应未确认已保存且渲染，禁止推断成功');
    }
    const keys = ['name', 'title', 'organization', 'theme'];
    for (const key of keys) {
      if (result.state.content[key] !== command.content[key] ||
          result.state.display[key] !== command.content[key]) {
        throw new Error('设备状态与桌牌显示不一致，请重新读取状态');
      }
    }
    return result;
  }
  return { status, update };
}

module.exports = { endpoint, createWifi };
