# 小鸿桌牌 · 微信小程序

**产品名称：小鸿桌牌**（四个汉字，正式名称需经微信小程序名称查重与审核）。

这是仓库内的微信原生小程序工程，与 HarmonyOS App / WS63 固件使用一致的 Desk Wire v1。首版具有姓名/职位/组织/主题编辑、240×240 预览、BLE GATT 扫描及下发、Wi-Fi HTTPS 查询与修改。

## 开发者工具打开

1. 用微信开发者工具打开本目录 apps/wechat-miniprogram。
2. 将 project.config.json 的 touristappid 更换为开发者自己的真实微信小程序 AppID；不要提交个人凭证。
3. 使用手机微信在允许 BLE 的设备上进行射频联调；开发者工具模拟器不能代替手机测试。
4. WS63 设备端必须先注册 XiaohongDesk 广播、对应 GATT Service/COMMAND/ACK Characteristic 并完成设备认领。当前尚无板级联调结果。
5. Wi-Fi 只接受 https:// 端点，需设备端支持 TLS、合法证书和绑定令牌；目前真实 WS63 HTTPS 服务尚未实现。

占位 touristappid 不能用于正式发布或实际设备验收。

## 源码

- lib/protocol.js：跨语言 UTF-8、CRC32、Desk SET、BEGIN/CHUNK/COMMIT、业务 ACK；不依赖 npm/Node Buffer。
- lib/ble.js：微信 BLE 扫描、连接、GATT 服务发现、ACK 订阅、顺序写入与业务回执校验。
- lib/wifi.js：HTTPS 状态读取、内容更新与持久化/显示一致性核对。
- pages/index：桌牌预览、内容编辑、连接方式与状态消息。
- tests/wechat-miniprogram.test.mjs：Node 22 不联网单测，包含独立 C/Python 黄金向量和模拟微信 BLE、Wi-Fi API。

测试命令：node --test tests/wechat-miniprogram.test.mjs（在仓库根目录）。

## 重要限制

- 微信小程序当前仅计划 BLE 和 Wi-Fi。星闪 SLE 由 HarmonyOS 原生 App 执行，小程序不可假设拥有原生 SLE 接口。
- BLE STATUS 操作尚未由固件提供，当前需要输入确定的 revision；不能将未知版本视为 0。遇到 CONFLICT 应先查询状态。
- 蓝牙 GATT 写入回调成功不代表桌牌已显示。必须等待设备在 Flash 保存和 UI 渲染后发出的 16 字节业务 ACK。
- 超时、断连或写入失败后，设备可能已执行操作；不得自动换通道重发。先读取状态或直接检查屏幕。
- Wi-Fi 设备令牌仅存在页面内存，不存储在 wx.setStorage，不写日志或仓库。禁止通过明文 HTTP 传输生产设备令牌。
- 安全配对、真实设备认证、BLE 状态读回、证书与 TLS、微信开发者工具编译和真机兼容性尚待验收。
- Node 测试通过不代表小程序在手机上运行，更不代表 WS63 固件或 HarmonyOS App 新版本编译通过。

固件协议文档：docs/WIRE_V1.md；Wi-Fi 设备端协议：docs/WIFI_HTTP_INTEGRATION.md；板卡验证：Issue #8。
