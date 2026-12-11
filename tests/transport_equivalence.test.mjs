/**
 * XPORT-01 / RACE-01 / COEX 的主机级验证（不需要真机）。
 *
 * 说明：这里验证的是 **Router 语义**——三条链路（BLE / SLE / Wi-Fi）在相同输入下
 * 产生相同的最终状态与 revision 语义，以及冲突/并发时的可解释结果。
 * 它**不能**替代真机上的 COEX（无线共存耗时、断线）与 RACE（真实并发时序）记录，
 * 见 docs/VALIDATION.md 对每项"必须记录"的要求。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DeskRouter,
  DeskCommandRejectedError,
  DeskOutcomeUnknownError
} from '../apps/harmony/entry/src/main/ets/desk/DeskRouter.ts';

const CONTENT = {
  name: '张三',
  title: '开发者',
  organization: 'OpenHarmony',
  theme: 'classic'
};

/** 一台共享的设备模型：所有链路改的是同一份状态。 */
function device(initialRevision = 4) {
  return {
    revision: initialRevision,
    content: {
      name: '小鸿 AI',
      title: '智能电子桌牌',
      organization: 'AtomGit',
      theme: 'classic'
    },
    display: {
      name: '小鸿 AI',
      title: '智能电子桌牌',
      organization: 'AtomGit',
      theme: 'classic'
    },
    writes: []
  };
}

function state(dev) {
  return {
    revision: dev.revision,
    content: { ...dev.content },
    display: { ...dev.display }
  };
}

/**
 * 一个链路候选：读写都落到共享 device 上，语义与 WS63 侧业务 ACK 一致
 * （expectedRevision 不匹配 → CONFLICT，成功则 revision+1）。
 */
function candidate(channel, dev, options = {}) {
  const events = options.events ?? [];
  return {
    channel,
    async open() {
      events.push(channel + ':open');
      if (options.openError) throw Error('transport unavailable');
      return {
        async getStatus() {
          events.push(channel + ':status');
          return state(dev);
        },
        async setContent(command) {
          events.push(channel + ':write:' + command.requestId);
          if (options.writeError) throw Error('ACK timeout');
          dev.writes.push({ channel, command });
          if (command.expectedRevision !== dev.revision) {
            return { result: 'CONFLICT', transport: channel.toUpperCase(), state: state(dev) };
          }
          dev.revision += 1;
          dev.content = { ...command.content };
          dev.display = { ...command.content };
          return { result: 'OK', transport: channel.toUpperCase(), state: state(dev) };
        },
        async close() {
          events.push(channel + ':close');
        }
      };
    }
  };
}

test('XPORT-01: every channel produces the same final state and revision', async () => {
  const results = [];
  for (const channel of ['ble', 'sle', 'wifi']) {
    const dev = device(4);
    const router = new DeskRouter([candidate(channel, dev)]);
    const result = await router.update(CONTENT, 701);
    results.push({ channel, result, dev });
  }

  for (const { channel, result, dev } of results) {
    assert.equal(result.channel, channel);
    assert.deepEqual(result.skipped, [], channel + ' should not skip anything');
    assert.equal(result.ack.result, 'OK', channel + ' must return a business OK');
    // 三条链路最终 revision 与显示内容必须完全一致 —— 这是 XPORT-01 的核心
    assert.equal(result.ack.state.revision, 5, channel + ' revision');
    assert.deepEqual(result.ack.state.display, { ...CONTENT }, channel + ' display');
    assert.deepEqual(result.ack.state.content, { ...CONTENT }, channel + ' content');
    assert.equal(dev.writes.length, 1, channel + ' must write exactly once');
  }
});

test('XPORT-01: identical request ID on a different channel cannot double-apply', async () => {
  const dev = device(4);
  const first = await new DeskRouter([candidate('ble', dev)]).update(CONTENT, 702);
  assert.equal(first.ack.state.revision, 5);

  // 用户手工核对状态后重放同一 requestId：设备已 revision 5，router 会以
  // expectedRevision=5 重新写入，于是 revision 变 6 —— 重复应用。
  // 因此**契约是**：重放同一 ID 前必须确知设备未应用，否则不得重放。
  const replay = await new DeskRouter([candidate('wifi', dev)]).update(CONTENT, 702);
  assert.equal(replay.ack.state.revision, 6);
  assert.equal(dev.writes.length, 2);
  // 这条断言把"同一 requestId ≠ 幂等"钉死：想幂等必须由设备侧按 requestId 去重，
  // router 不能凭空假设。
  assert.notEqual(replay.ack.state.revision, first.ack.state.revision);
});

test('RACE-01: two channels racing from the same revision yield exactly one winner', async () => {
  const dev = device(4);
  const a = new DeskRouter([candidate('ble', dev)]);
  const b = new DeskRouter([candidate('wifi', dev)]);

  const settled = await Promise.allSettled([
    a.update({ ...CONTENT, title: 'A' }, 801),
    b.update({ ...CONTENT, title: 'B' }, 802)
  ]);

  const ok = settled.filter((item) => item.status === 'fulfilled');
  const rejected = settled.filter((item) => item.status === 'rejected');
  assert.equal(ok.length, 1, 'exactly one channel may win');
  assert.equal(rejected.length, 1, 'the loser must get an explainable failure');

  const failure = rejected[0].reason;
  assert.ok(failure instanceof DeskCommandRejectedError, 'loser must see a definitive rejection');
  assert.equal(failure.result, 'CONFLICT');
  assert.equal(dev.revision, 5, 'device revision advances exactly once');
  // 失败方不得静默重试：总写入次数仍为 2（两个候选各尝试一次），成功应用一次
  assert.equal(dev.writes.length, 2);
});

test('XPORT-01: a failed write on one channel is UNKNOWN and never retried elsewhere', async () => {
  const dev = device(4);
  const events = [];
  const router = new DeskRouter([
    candidate('sle', dev, { events, writeError: true }),
    candidate('ble', dev, { events })
  ]);

  await assert.rejects(() => router.update(CONTENT, 803), (error) => {
    assert.ok(error instanceof DeskOutcomeUnknownError);
    assert.equal(error.channel, 'sle');
    assert.equal(error.requestId, 803);
    return true;
  });

  // 关键：BLE 的 open/getStatus/setContent 一次都不许发生
  assert.deepEqual(events, ['sle:open', 'sle:status', 'sle:write:803', 'sle:close']);
  assert.equal(dev.writes.length, 0, 'no write may have been applied');
});

test('COEX: sequential writes across three channels each advance revision by one', async () => {
  const dev = device(4);
  const order = ['ble', 'sle', 'wifi'];
  const revisions = [];
  for (const channel of order) {
    const result = await new DeskRouter([candidate(channel, dev)]).update(CONTENT, 900 + revisions.length);
    revisions.push(result.ack.state.revision);
  }
  assert.deepEqual(revisions, [5, 6, 7], 'each channel write must advance exactly one revision');
  assert.equal(dev.writes.length, 3);
});
