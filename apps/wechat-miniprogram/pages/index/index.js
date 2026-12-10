'use strict';

const wire = require('../../lib/protocol');
const { DeskBle } = require('../../lib/ble');
const { createWifi } = require('../../lib/wifi');

Page({
  data: {
    mode: 'ble',
    name: '张三',
    title: '开发者',
    organization: 'OpenHarmony',
    themes: ['经典红', '现代蓝', '极简白'],
    themeCodes: ['classic', 'modern', 'minimal'],
    themeIndex: 0,
    theme: 'classic',
    devices: [],
    scanning: false,
    connected: false,
    deviceId: '',
    // BLE status/readback is not yet implemented in the WS63 protocol.
    // User-entered revision is a provisional value, not a device read.
    revision: '0',
    endpoint: '',
    token: '',
    busy: false,
    message: '请先扫描小鸿桌牌；设备端 GATT 服务仍待固件联调。',
    messageError: false
  },

  onLoad() {
    this.ble = new DeskBle(wx);
    this.scanTimeout = null;
  },

  onUnload() {
    this.clearScanTimer();
    if (this.ble) this.ble.close().catch(() => {});
    this.setData({ token: '' });
  },

  clearScanTimer() {
    if (this.scanTimeout) clearTimeout(this.scanTimeout);
    this.scanTimeout = null;
  },

  onInput(event) {
    const field = event.currentTarget.dataset.field;
    if (['name', 'title', 'organization', 'revision', 'endpoint', 'token'].indexOf(field) < 0) {
      return;
    }
    this.setData({ [field]: event.detail.value });
  },

  changeMode(event) {
    if (this.data.busy) return;
    this.setData({ mode: event.currentTarget.dataset.mode, messageError: false });
  },

  changeTheme(event) {
    const index = Number(event.detail.value);
    if (!Number.isInteger(index) || index < 0 || index > 2) return;
    this.setData({ themeIndex: index, theme: this.data.themeCodes[index] });
  },

  report(error) {
    const text = error && error.message ? error.message : String(error);
    this.setData({ message: text, messageError: true });
  },

  content() {
    return {
      name: this.data.name.trim(),
      title: this.data.title.trim(),
      organization: this.data.organization.trim(),
      theme: this.data.theme
    };
  },

  requestId() {
    // Local monotonic-ish ID for a single device session. No reboot-persistent
    // de-duplication exists yet on WS63; timed-out updates require a status check.
    return (Date.now() % 0xffffffff) || 1;
  },

  async scanBle() {
    if (this.data.busy || this.data.connected) return;
    this.clearScanTimer();
    this.setData({ busy: true, scanning: false, devices: [], messageError: false });
    try {
      await this.ble.scan(device => {
        if (this.data.devices.some(item => item.deviceId === device.deviceId)) return;
        this.setData({ devices: this.data.devices.concat([device]) });
      });
      this.setData({ scanning: true, message: '正在查找 XiaohongDesk 设备…' });
      this.scanTimeout = setTimeout(async () => {
        await this.ble.stopScan();
        this.setData({ scanning: false });
      }, 10000);
    } catch (error) {
      this.report(error);
    } finally {
      this.setData({ busy: false });
    }
  },

  async connectBle(event) {
    if (this.data.busy) return;
    this.clearScanTimer();
    const deviceId = event.currentTarget.dataset.id;
    this.setData({ busy: true, scanning: false });
    try {
      await this.ble.connect(deviceId);
      this.setData({ connected: true, deviceId,
        message: 'BLE 已连接。当前版本无法通过 BLE 读取 revision；如设备不是全新初始化，请先核对版本号。',
        messageError: false });
    } catch (error) {
      this.report(error);
    } finally {
      this.setData({ busy: false });
    }
  },

  async disconnectBle() {
    if (this.data.busy) return;
    this.clearScanTimer();
    await this.ble.close();
    this.setData({ connected: false, deviceId: '', scanning: false,
      message: '已断开 BLE 连接', messageError: false });
  },

  async readWifi() {
    if (this.data.busy) return;
    this.setData({ busy: true });
    try {
      const client = createWifi(wx, this.data.endpoint, this.data.token);
      const status = await client.status();
      const themeIndex = this.data.themeCodes.indexOf(status.content.theme);
      this.setData({ revision: String(status.revision),
        name: status.content.name, title: status.content.title,
        organization: status.content.organization,
        themeIndex: themeIndex < 0 ? 0 : themeIndex,
        theme: themeIndex < 0 ? 'classic' : status.content.theme,
        message: '已读取设备状态，版本 ' + status.revision,
        messageError: false });
    } catch (error) { this.report(error); }
    finally { this.setData({ busy: false }); }
  },

  async send() {
    if (this.data.busy) return;
    this.setData({ busy: true, message: '正在发送，等待设备业务确认…', messageError: false });
    try {
      const content = this.content();
      const requestId = this.requestId();
      let revision;
      let success;
      if (this.data.mode === 'ble') {
        revision = Number(this.data.revision);
        if (!wire.uint32(revision, false)) throw new Error('BLE 版本号必须为 uint32');
        success = await this.ble.sendContent({ requestId, expectedRevision: revision, content });
        this.setData({ revision: String(success.revision),
          message: 'BLE 设备业务 ACK 已确认，版本 ' + success.revision,
          messageError: false });
      } else {
        const client = createWifi(wx, this.data.endpoint, this.data.token);
        const previous = await client.status();
        revision = previous.revision;
        success = await client.update({ requestId, expectedRevision: revision, content });
        this.setData({ revision: String(success.state.revision),
          message: 'Wi-Fi 状态已确认，版本 ' + success.state.revision,
          messageError: false });
      }
    } catch (error) {
      this.report(error);
    } finally { this.setData({ busy: false }); }
  }
});
