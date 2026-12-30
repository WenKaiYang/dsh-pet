import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { agentBaseOfChatUrl, agentUnavailableText, emptyAgentSnapshot, readAgentSnapshot } from './agent.ts';

describe('shared/agent —— 状态收窄与地址推导', () => {
  test('合法快照完整读回；坏字段回落安全默认', () => {
    const snap = readAgentSnapshot({
      available: true,
      unavailableReason: '',
      phase: 'confirming',
      requestId: 'req-1',
      task: '帮我打开浏览器',
      deadlineAt: 12345,
      progress: null,
      last: { result: 'done', reason: 'completed', at: 999 },
    });
    assert.deepEqual(snap, {
      available: true,
      unavailableReason: '',
      phase: 'confirming',
      requestId: 'req-1',
      task: '帮我打开浏览器',
      deadlineAt: 12345,
      progress: null,
      last: { result: 'done', reason: 'completed', at: 999 },
    });

    const weird = readAgentSnapshot({
      phase: 'bogus',
      requestId: 42,
      last: { result: 'nope', reason: 'x' },
      progress: { label: '' },
    });
    assert.ok(weird);
    assert.equal(weird.phase, 'idle');
    assert.equal(weird.requestId, null);
    assert.equal(weird.last, null);
    assert.equal(weird.progress, null);
    assert.equal(readAgentSnapshot(null), null);
    assert.equal(readAgentSnapshot([]), null);
  });

  test('不可用原因码映射为可读说明：独立模式三种原因与 DSH 回落', () => {
    assert.match(agentUnavailableText('host-api-unavailable'), /宿主会话接口/);
    assert.match(agentUnavailableText('local-model-unavailable'), /AI 设置/);
    assert.match(agentUnavailableText('local-controller'), /本地控制组件启动失败/);
    assert.match(agentUnavailableText('local-unavailable'), /仅支持 Windows/);
    assert.match(agentUnavailableText('something-else'), /未启用 DSH 内置 CUA/);
    assert.match(agentUnavailableText('cua-unavailable'), /未启用 DSH 内置 CUA/);
  });

  test('空快照与对话地址推导', () => {
    const empty = emptyAgentSnapshot();
    assert.equal(empty.phase, 'idle');
    assert.equal(empty.available, false);
    assert.equal(agentBaseOfChatUrl('/dsh-pet-7340/chat'), '/dsh-pet-7340');
    assert.equal(agentBaseOfChatUrl('http://127.0.0.1:1/dsh-pet-7340/chat?pet=x'), 'http://127.0.0.1:1/dsh-pet-7340');
  });
});
