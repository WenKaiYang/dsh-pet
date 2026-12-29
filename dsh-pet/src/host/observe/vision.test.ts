import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { OBSERVE_DEFAULTS } from './config.ts';
import {
  analyzeScreenshot,
  createObserveVision,
  createVisionGate,
  fallbackVisionAnalysis,
  parseVisionAnalysis,
} from './vision.ts';
import type { PetImageRef } from '../image-attachment.ts';

const IMAGE: PetImageRef = {
  attachmentId: 'sha256:' + 'a'.repeat(64),
  mediaType: 'image/jpeg',
  bytes: 100,
  width: 10,
  height: 10,
};

function chunk(text: string): unknown {
  return { type: 'text-delta', index: 0, text };
}

describe('observe/vision —— 输出解析与规则回落', () => {
  test('解析裸 JSON 与 ```json 围栏；非法场景 / 缺字段 / 坏 JSON 返回 null', () => {
    const valid = JSON.stringify({
      scene: 'coding',
      activity: '在写代码',
      suggest: false,
      message: '看起来在认真写代码呢',
    });
    assert.deepEqual(parseVisionAnalysis(valid), {
      scene: 'coding',
      activity: '在写代码',
      suggest: false,
      message: '看起来在认真写代码呢',
    });
    assert.deepEqual(parseVisionAnalysis('```json\n' + valid + '\n```'), {
      scene: 'coding',
      activity: '在写代码',
      suggest: false,
      message: '看起来在认真写代码呢',
    });
    assert.deepEqual(parseVisionAnalysis('前缀 ' + valid + ' 后缀'), {
      scene: 'coding',
      activity: '在写代码',
      suggest: false,
      message: '看起来在认真写代码呢',
    });
    assert.equal(parseVisionAnalysis('{bad json'), null);
    assert.equal(parseVisionAnalysis(JSON.stringify({ ...JSON.parse(valid), scene: 'hacking' })), null);
    assert.equal(parseVisionAnalysis(JSON.stringify({ ...JSON.parse(valid), message: '' })), null);
    assert.equal(parseVisionAnalysis(JSON.stringify({ ...JSON.parse(valid), suggest: 'yes' })), null);
  });

  test('规则回落文案按规则场景映射且不编造', () => {
    assert.equal(fallbackVisionAnalysis('focus').scene, 'focus');
    assert.deepEqual(fallbackVisionAnalysis('meeting'), {
      scene: 'meeting',
      activity: '',
      suggest: false,
      message: '看起来在开会呢',
    });
    assert.equal(fallbackVisionAnalysis('idle').suggest, false);
    assert.equal(fallbackVisionAnalysis('focus').suggest, false);
  });
});

describe('observe/vision —— 频率闸门', () => {
  test('滚动 1 小时上限；周期分析另受最小间隔约束', () => {
    let clock = 1_000_000;
    const gate = createVisionGate({ now: () => clock });
    const limits = { maxPerHour: 2, intervalMinutes: 5 };
    assert.equal(gate.tryAcquire(limits, 'manual'), true);
    assert.equal(gate.tryAcquire(limits, 'periodic'), true);
    assert.equal(gate.tryAcquire(limits, 'manual'), false, '达到 maxPerHour 后拒绝');
    clock += 3_600_000;
    assert.equal(gate.tryAcquire(limits, 'periodic'), true);
    clock += 60_000;
    assert.equal(gate.tryAcquire(limits, 'periodic'), false, '周期分析 5 分钟内拒绝');
    clock += 4 * 60_000;
    assert.equal(gate.tryAcquire(limits, 'periodic'), true);
  });
});

describe('observe/vision —— 模型调用与降级', () => {
  test('正常调用：把图片 block 发给当前模型并解析结构化输出', async () => {
    let options: Record<string, unknown> | undefined;
    const llm = {
      async *stream(opts: Record<string, unknown>) {
        options = opts;
        yield chunk(
          JSON.stringify({
            scene: 'coding',
            activity: '写代码',
            suggest: true,
            message: '写了好久啦，起来活动一下吧',
          }),
        );
      },
    };
    const result = await analyzeScreenshot({
      ctx: { agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) }, llm },
      image: IMAGE,
      timeoutMs: 5000,
      ruleScene: 'idle',
    });
    assert.equal(result.source, 'vision');
    assert.equal(result.model, 'p/m');
    assert.equal(result.result.message, '写了好久啦，起来活动一下吧');
    assert.equal(result.result.suggest, true);
    const messages = options?.messages as Array<{ content: Array<Record<string, unknown>> }>;
    assert.equal(
      messages[0]?.content.some((block) => block.type === 'image'),
      true,
    );
    assert.equal(options?.purpose, 'pet-observe');
  });

  test('无模型 / 无 llm / 超时 / 流错误 / 非法结构 → source=rules，场景回落规则结果', async () => {
    const noModel = await analyzeScreenshot({
      ctx: { llm: { async *stream() {} } },
      image: IMAGE,
      timeoutMs: 5000,
      ruleScene: 'focus',
    });
    assert.equal(noModel.source, 'rules');
    if (noModel.source === 'rules') {
      assert.equal(noModel.reason, 'no-model');
      assert.equal(noModel.result.scene, 'focus');
    }

    const noLlm = await analyzeScreenshot({
      ctx: { agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) } },
      image: IMAGE,
      timeoutMs: 5000,
      ruleScene: 'focus',
    });
    assert.equal(noLlm.source, 'rules');
    if (noLlm.source === 'rules') assert.equal(noLlm.reason, 'no-llm');

    const throwing = {
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
      llm: {
        stream() {
          return {
            [Symbol.asyncIterator]() {
              return {
                next: async () => {
                  throw new Error('request aborted: timeout');
                },
              };
            },
          };
        },
      },
    };
    const timedOut = await analyzeScreenshot({ ctx: throwing, image: IMAGE, timeoutMs: 5000, ruleScene: 'focus' });
    assert.equal(timedOut.source, 'rules');
    if (timedOut.source === 'rules') assert.equal(timedOut.reason, 'timeout');

    const invalid = {
      agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
      llm: {
        async *stream() {
          yield chunk('not json at all');
        },
      },
    };
    const bad = await analyzeScreenshot({ ctx: invalid, image: IMAGE, timeoutMs: 5000, ruleScene: 'focus' });
    assert.equal(bad.source, 'rules');
    if (bad.source === 'rules') assert.equal(bad.reason, 'invalid');
  });
});

describe('observe/vision —— 服务开关与闸门', () => {
  test('signals.screen=false 时 claim 拒绝，不消耗频率；开启后按上限放行', () => {
    let cfg = { ...OBSERVE_DEFAULTS, signals: { ...OBSERVE_DEFAULTS.signals, screen: false } };
    const svc = createObserveVision({
      ctx: {},
      observeConfig: () => cfg,
      now: () => 1000,
    });
    const denied = svc.claim('manual');
    assert.equal(denied.ok, false);
    if (!denied.ok) assert.equal(denied.reason, 'unsupported');

    cfg = {
      ...cfg,
      signals: { ...cfg.signals, screen: true },
      vision: { timeoutMs: 5000, intervalMinutes: 5, maxPerHour: 1 },
    };
    assert.equal(svc.claim('manual').ok, true);
    const limited = svc.claim('manual');
    assert.equal(limited.ok, false);
    if (!limited.ok) assert.equal(limited.reason, 'bad-request');
  });
});
