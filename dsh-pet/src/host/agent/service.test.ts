import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { PollStateStore } from '../state.ts';
import { AGENT_AUDIT_FILE, createAgentAudit } from './audit.ts';
import { createAgentDelegator } from './service.ts';
import { isSensitiveDelegationApp, isSensitiveTaskText } from './policy.ts';
import type { AgentDispatch, DispatchResult } from './dsh-dispatch.ts';

const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never;

interface Harness {
  dir: string;
  state: PollStateStore;
  auditFile: string;
  sent: Array<{ sessionId: string; text: string }>;
  cancelled: string[];
  listeners: Map<string, Array<(...args: unknown[]) => void>>;
  delegator: ReturnType<typeof createAgentDelegator>;
  fire: (event: string, ...args: unknown[]) => void;
  cleanup: () => void;
}

function makeHarness(
  opts: {
    cua?: boolean;
    hostApi?: boolean;
    send?: (session: string, text: string) => Promise<DispatchResult>;
    confirmTimeoutMs?: number;
  } = {},
): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-agent-'));
  const state = new PollStateStore();
  const auditFile = join(dir, AGENT_AUDIT_FILE);
  const sent: Array<{ sessionId: string; text: string }> = [];
  const cancelled: string[] = [];
  const listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  const dispatch: AgentDispatch = {
    send: async (sessionId, text) => {
      sent.push({ sessionId, text });
      if (opts.send) return opts.send(sessionId, text);
      return { ok: true };
    },
    cancel: async (sessionId) => {
      cancelled.push(sessionId);
    },
  };
  const hostApi = opts.hostApi ?? true;
  const getService = (name: string): unknown => {
    if (!hostApi) return undefined;
    if (name === 'sessionController') {
      return {
        resolveAgent: async (sessionId: string) => ({
          agent: { id: sessionId, followup: () => {}, cancel: () => {} },
        }),
        cancel: () => {},
      };
    }
    if (name === 'agents') return { get: () => undefined, list: () => [{ id: 'live-session' }] };
    return undefined;
  };
  const audit = createAgentAudit(auditFile, log);
  let clock = 10_000;
  const delegator = createAgentDelegator({
    state,
    log,
    audit,
    dispatch,
    getService,
    isCuaAvailable: () => opts.cua ?? true,
    confirmTimeoutMs: opts.confirmTimeoutMs ?? 1000,
    now: () => clock++,
  });
  const ctx = {
    on(event: string, fn: (...args: unknown[]) => void): () => void {
      const list = listeners.get(event) ?? [];
      list.push(fn);
      listeners.set(event, list);
      return () => {
        const arr = listeners.get(event) ?? [];
        const idx = arr.indexOf(fn);
        if (idx >= 0) arr.splice(idx, 1);
      };
    },
  };
  delegator.attach(ctx);
  const fire = (event: string, ...args: unknown[]): void => {
    for (const fn of listeners.get(event) ?? []) fn(...args);
  };
  return {
    dir,
    state,
    auditFile,
    sent,
    cancelled,
    listeners,
    delegator,
    fire,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function snapshotOf(state: PollStateStore): Record<string, unknown> {
  return (state.read().sections.agent.data as Record<string, unknown>) ?? {};
}

async function waitUntil(check: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.ok(check(), `条件应在 ${timeoutMs}ms 内成立`);
}

describe('agent/policy —— 敏感应用与任务文本', () => {
  test('密码管理器 / 银行 / 支付命中，普通应用不命中', () => {
    assert.equal(isSensitiveDelegationApp('1Password.exe'), true);
    assert.equal(isSensitiveDelegationApp('KeePassXC'), true);
    assert.equal(isSensitiveDelegationApp('招商银行网银'), true);
    assert.equal(isSensitiveDelegationApp('alipay'), true);
    assert.equal(isSensitiveDelegationApp('Visual Studio Code'), false);
    assert.equal(isSensitiveTaskText('打开 1Password 复制密码'), true);
    assert.equal(isSensitiveTaskText('帮我在记事本里写一段总结'), false);
  });
});

describe('agent/service —— 确认、超时与零操作保证', () => {
  test('确认超时自动拒绝：回到 idle + rejected(timeout)，不投递任何消息', async () => {
    const h = makeHarness({ confirmTimeoutMs: 20 });
    try {
      const res = await h.delegator.request('帮我打开浏览器');
      assert.equal(res.ok, true);
      assert.equal(snapshotOf(h.state).phase, 'confirming');
      await waitUntil(() => snapshotOf(h.state).phase === 'idle');
      const snap = snapshotOf(h.state) as { last?: { result: string; reason: string } };
      assert.deepEqual(
        { result: snap.last?.result, reason: snap.last?.reason },
        { result: 'rejected', reason: 'timeout' },
      );
      assert.equal(h.sent.length, 0, '超时不得发出任何操作');
      await new Promise((r) => setTimeout(r, 10));
      const audit = readFileSync(h.auditFile, 'utf8');
      assert.ok(audit.includes('timeout'));
      assert.equal(audit.includes('帮我打开浏览器'), false, '审计不落任务文本');
    } finally {
      h.cleanup();
    }
  });

  test('点拒绝后回到空闲，零操作发出', async () => {
    const h = makeHarness();
    try {
      const res = await h.delegator.request('帮我整理文件');
      assert.ok(res.ok && res.phase === 'confirming');
      const decided = await h.delegator.decide(res.requestId, 'reject');
      assert.equal(decided.ok, true);
      assert.equal(snapshotOf(h.state).phase, 'idle');
      assert.equal(h.sent.length, 0);
    } finally {
      h.cleanup();
    }
  });

  test('不可用 / 敏感任务文本 / 空文本 / 过长文本均拒绝且不投递', async () => {
    const noCua = makeHarness({ cua: false });
    try {
      const res = await noCua.delegator.request('帮我打开浏览器');
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.reason, 'unsupported');
      assert.equal(noCua.sent.length, 0);
    } finally {
      noCua.cleanup();
    }
    const noApi = makeHarness({ hostApi: false });
    try {
      const res = await noApi.delegator.request('帮我打开浏览器');
      assert.equal(res.ok, false);
      if (!res.ok) assert.equal(res.reason, 'unsupported');
      assert.equal(noApi.sent.length, 0);
    } finally {
      noApi.cleanup();
    }
    const h = makeHarness();
    try {
      const sensitive = await h.delegator.request('打开 1Password 看看密码');
      assert.equal(sensitive.ok, false);
      if (!sensitive.ok) assert.equal(sensitive.reason, 'unsupported');
      const empty = await h.delegator.request('   ');
      assert.equal(empty.ok, false);
      if (!empty.ok) assert.equal(empty.reason, 'bad-request');
      const long = await h.delegator.request('x'.repeat(2001));
      assert.equal(long.ok, false);
      assert.equal(h.sent.length, 0);
    } finally {
      h.cleanup();
    }
  });
});

describe('agent/service —— 允许后投递、进度、完成与取消', () => {
  test('允许这一次 → 投递目标会话；CUA 进度脱敏；turn/end 完成后回 idle + done', async () => {
    const h = makeHarness();
    try {
      h.fire('session/event', { id: 'sess-1', header: { id: 'sess-1' } }, { type: 'user/message' });
      const res = await h.delegator.request('帮我把记事本打开');
      assert.ok(res.ok && res.phase === 'confirming');
      const allow = await h.delegator.decide(res.requestId, 'once');
      assert.equal(allow.ok, true);
      assert.deepEqual(h.sent, [{ sessionId: 'sess-1', text: '帮我把记事本打开' }]);
      assert.equal(snapshotOf(h.state).phase, 'running');

      h.fire('cua/operation-submit', {
        sessionId: 'sess-1',
        method: 'typeText',
        target: { appName: 'Notepad' },
      });
      h.fire('cua/operation-prepare', {
        sessionId: 'sess-1',
        method: 'typeText',
        input: { type: 'text', text: 'TOP-SECRET-123456' },
      });
      const snap = snapshotOf(h.state) as { progress?: { label: string; app: string } };
      assert.equal(snap.progress?.app, 'Notepad');
      assert.ok(snap.progress?.label.includes('敲'));
      const stateRaw = JSON.stringify(h.state.read());
      assert.equal(stateRaw.includes('TOP-SECRET'), false, '输入文本不得进入 state');
      await h.delegator.snapshot();
      await new Promise((r) => setTimeout(r, 10));
      const auditRaw = readFileSync(h.auditFile, 'utf8');
      assert.equal(auditRaw.includes('TOP-SECRET'), false, '输入文本不得进入审计');

      h.fire(
        'session/event',
        { id: 'sess-1', header: { id: 'sess-1' } },
        { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      );
      assert.equal(snapshotOf(h.state).phase, 'idle');
      assert.deepEqual(
        {
          result: (snapshotOf(h.state).last as { result: string }).result,
          reason: (snapshotOf(h.state).last as { reason: string }).reason,
        },
        { result: 'done', reason: 'completed' },
      );
      // 重复的 turn/end 幂等：不再改变终态
      h.fire(
        'session/event',
        { id: 'sess-1', header: { id: 'sess-1' } },
        { type: 'turn/end', data: { reason: { kind: 'error' } } },
      );
      assert.equal((snapshotOf(h.state).last as { result: string }).result, 'done');
    } finally {
      h.cleanup();
    }
  });

  test('允许本任务：同一会话后续委托免确认直接执行', async () => {
    const h = makeHarness();
    try {
      h.fire('session/event', { id: 'sess-2', header: { id: 'sess-2' } }, { type: 'user/message' });
      const first = await h.delegator.request('第一件事');
      assert.ok(first.ok);
      assert.equal((await h.delegator.decide(first.requestId, 'task')).ok, true);
      h.fire(
        'session/event',
        { id: 'sess-2', header: { id: 'sess-2' } },
        { type: 'turn/end', data: { reason: { kind: 'completed' } } },
      );
      const second = await h.delegator.request('第二件事');
      assert.ok(second.ok);
      if (second.ok) assert.equal(second.phase, 'running');
      assert.equal(h.sent.length, 2);
    } finally {
      h.cleanup();
    }
  });

  test('运行中取消：调用会话取消并立即回 idle + cancelled；确认中取消同样不投递', async () => {
    const h = makeHarness();
    try {
      h.fire('session/event', { id: 'sess-3', header: { id: 'sess-3' } }, { type: 'user/message' });
      const res = await h.delegator.request('帮我操作');
      assert.ok(res.ok);
      const allow = await h.delegator.decide(res.requestId, 'once');
      assert.equal(allow.ok, true);
      assert.equal(snapshotOf(h.state).phase, 'running');
      await h.delegator.cancel();
      assert.deepEqual(h.cancelled, ['sess-3']);
      assert.equal(snapshotOf(h.state).phase, 'idle');
      assert.deepEqual(
        {
          result: (snapshotOf(h.state).last as { result: string }).result,
          reason: (snapshotOf(h.state).last as { reason: string }).reason,
        },
        { result: 'cancelled', reason: 'user' },
      );

      const pending = await h.delegator.request('再帮我一件事');
      assert.ok(pending.ok && pending.phase === 'confirming');
      await h.delegator.cancel();
      assert.equal(snapshotOf(h.state).phase, 'idle');
      assert.equal(h.sent.length, 1, '确认中被取消的第二条不应投递');
    } finally {
      h.cleanup();
    }
  });

  test('运行中命中敏感应用：立刻取消并记录拒绝', async () => {
    const h = makeHarness();
    try {
      h.fire('session/event', { id: 'sess-4', header: { id: 'sess-4' } }, { type: 'user/message' });
      const res = await h.delegator.request('帮我操作');
      assert.ok(res.ok);
      await h.delegator.decide(res.requestId, 'once');
      h.fire('cua/operation-submit', {
        sessionId: 'sess-4',
        method: 'click',
        target: { appName: '1Password.exe' },
      });
      await waitUntil(() => h.cancelled.length > 0);
      assert.deepEqual(h.cancelled, ['sess-4']);
      assert.equal(snapshotOf(h.state).phase, 'idle');
      const last = snapshotOf(h.state).last as { result: string; reason: string };
      assert.equal(last.result, 'error');
      assert.equal(last.reason, 'sensitive-app');
    } finally {
      h.cleanup();
    }
  });

  test('投递失败：回 idle + error(dispatch-failed)，不残留运行状态', async () => {
    const h = makeHarness({ send: async () => ({ ok: false, message: 'session gone' }) });
    try {
      h.fire('session/event', { id: 'sess-5', header: { id: 'sess-5' } }, { type: 'user/message' });
      const res = await h.delegator.request('帮我操作');
      assert.ok(res.ok);
      const decided = await h.delegator.decide(res.requestId, 'once');
      assert.equal(decided.ok, false);
      assert.equal(snapshotOf(h.state).phase, 'idle');
      const last = snapshotOf(h.state).last as { result: string; reason: string };
      assert.equal(last.result, 'error');
      assert.equal(last.reason, 'dispatch-failed');
    } finally {
      h.cleanup();
    }
  });
});
