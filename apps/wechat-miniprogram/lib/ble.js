'use strict';

const wire = require('./protocol');

function invoke(api, name, options) {
  return new Promise((resolve, reject) => {
    if (typeof api[name] !== 'function') {
      reject(new Error('当前微信环境不支持 ' + name)); return;
    }
    api[name](Object.assign({}, options || {}, {
      success: resolve,
      fail: error => reject(new Error(name + ' 失败：' +
        (error && error.errMsg ? error.errMsg : '未知错误')))
    }));
  });
}

class DeskBle {
  constructor(api) {
    this.api = api;
    this.deviceId = '';
    this.serviceId = '';
    this.commandId = '';
    this.ackId = '';
    this.connected = false;
    this.scanning = false;
    this.pending = null;
    this.scanListener = null;
    this.valueListener = null;
    this.connectionListener = null;
    // Default ATT MTU 23 allows 20-byte characteristic writes.
    // Until real negotiated MTU is confirmed, never assume a larger value.
    this.maxWriteBytes = 20;
  }

  async scan(onFound) {
    await this.stopScan();
    await invoke(this.api, 'openBluetoothAdapter');
    this.scanListener = event => {
      for (const device of event.devices || []) {
        const label = device.localName || device.name || '';
        if (!/xiaohongdesk/i.test(label)) continue;
        if (!device.deviceId) continue;
        onFound({ deviceId: device.deviceId, name: label, RSSI: device.RSSI || 0 });
      }
    };
    this.api.onBluetoothDeviceFound(this.scanListener);
    try {
      // Do not filter by service UUID: some firmware advertisements include only a name.
      await invoke(this.api, 'startBluetoothDevicesDiscovery', {
        allowDuplicatesKey: false
      });
      this.scanning = true;
    } catch (error) {
      await this.stopScan();
      throw error;
    }
  }

  async stopScan() {
    if (this.scanning) {
      this.scanning = false;
      try { await invoke(this.api, 'stopBluetoothDevicesDiscovery'); } catch (_e) {}
    }
    if (this.scanListener && typeof this.api.offBluetoothDeviceFound === 'function') {
      this.api.offBluetoothDeviceFound(this.scanListener);
    }
    this.scanListener = null;
  }

  async connect(id) {
    if (!id || this.connected) throw new Error('BLE 设备 ID 无效或已连接');
    await this.stopScan();
    await invoke(this.api, 'openBluetoothAdapter');
    await invoke(this.api, 'createBLEConnection', { deviceId: id, timeout: 15000 });
    this.deviceId = id;
    try {
      const serviceResponse = await invoke(this.api, 'getBLEDeviceServices', { deviceId: id });
      const service = (serviceResponse.services || []).find(
        item => item.uuid.toLowerCase() === wire.SERVICE);
      if (!service) throw new Error('未发现桌牌 GATT Service');
      const charResponse = await invoke(this.api, 'getBLEDeviceCharacteristics',
        { deviceId: id, serviceId: service.uuid });
      const chars = charResponse.characteristics || [];
      const command = chars.find(item => item.uuid.toLowerCase() === wire.COMMAND &&
        item.properties && (item.properties.write || item.properties.writeNoResponse));
      const ack = chars.find(item => item.uuid.toLowerCase() === wire.ACK &&
        item.properties && (item.properties.notify || item.properties.indicate));
      if (!command || !ack) throw new Error('桌牌缺少可写命令/可通知 ACK 特征');
      this.serviceId = service.uuid;
      this.commandId = command.uuid;
      this.ackId = ack.uuid;
      this.valueListener = event => {
        if (!this.pending || event.deviceId !== this.deviceId ||
            (event.serviceId || '').toLowerCase() !== this.serviceId.toLowerCase() ||
            (event.characteristicId || '').toLowerCase() !== this.ackId.toLowerCase()) {
          return;
        }
        // A delayed notification for another request must never settle this request.
        const bytes = new Uint8Array(event.value || new ArrayBuffer(0));
        if (bytes.length !== 16 ||
            new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
              .getUint32(4, true) !== this.pending.requestId) return;
        try { this.pending.resolve(wire.decodeAck(bytes, this.pending.requestId)); }
        catch (error) { this.pending.reject(error); }
      };
      this.connectionListener = event => {
        if (event.deviceId !== this.deviceId || event.connected) return;
        this.connected = false;
        if (this.pending) this.pending.reject(new Error('BLE 已断开，更新结果未知'));
      };
      this.api.onBLECharacteristicValueChange(this.valueListener);
      this.api.onBLEConnectionStateChange(this.connectionListener);
      await invoke(this.api, 'notifyBLECharacteristicValueChange', {
        state: true, deviceId: id, serviceId: this.serviceId, characteristicId: this.ackId
      });
      this.connected = true;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  async sendContent(command) {
    if (!this.connected || !this.deviceId || this.pending) {
      throw new Error('BLE 尚未连接或正在发送');
    }
    const frame = wire.encodeSet(command);
    const chunks = wire.fragment(frame, this.maxWriteBytes);
    let timer;
    const acknowledgement = new Promise((resolve, reject) => {
      this.pending = { requestId: command.requestId, resolve, reject };
      timer = setTimeout(() => reject(new Error('设备业务 ACK 超时，结果未知，勿盲目重发')),
        30000);
    });
    // A failed write can race the timeout; mark the ACK promise handled immediately.
    acknowledgement.catch(() => {});
    try {
      for (const packet of chunks) {
        if (!this.connected) throw new Error('BLE 已断开');
        await invoke(this.api, 'writeBLECharacteristicValue', {
          deviceId: this.deviceId, serviceId: this.serviceId,
          characteristicId: this.commandId, value: packet.buffer, writeType: 'write'
        });
      }
      const ack = await acknowledgement;
      if (ack.result !== 'OK') throw new Error('设备拒绝更新：' + ack.result);
      if (ack.revision !== command.expectedRevision + 1) {
        throw new Error('业务 ACK 版本不符，不能判定成功');
      }
      return ack;
    } finally {
      clearTimeout(timer);
      this.pending = null;
    }
  }

  async close() {
    await this.stopScan();
    this.connected = false;
    if (this.pending) this.pending.reject(new Error('BLE 已关闭，写入结果未知'));
    this.pending = null;
    const id = this.deviceId;
    this.deviceId = '';
    if (this.valueListener && typeof this.api.offBLECharacteristicValueChange === 'function') {
      this.api.offBLECharacteristicValueChange(this.valueListener);
    }
    if (this.connectionListener && typeof this.api.offBLEConnectionStateChange === 'function') {
      this.api.offBLEConnectionStateChange(this.connectionListener);
    }
    this.valueListener = null;
    this.connectionListener = null;
    if (id) {
      try { await invoke(this.api, 'closeBLEConnection', { deviceId: id }); } catch (_e) {}
    }
  }
}

module.exports = { DeskBle, invoke };
