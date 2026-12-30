/**
 * 代操作服务在本地执行器路径下的状态机测试（独立模式，无 DSH CUA）。
 *
 * 钉住的不变式：
 *   - 无 CUA / 无宿主会话 API 但本地执行器可用时 available=true 且走本地路径；
 *   - 确认前不启动执行器；确认后进度回调写 sections.agent 并记入审计；
 *   - 本地执行器完成后回到 idle 并保留 done 结果；取消会中止信号并标记 cancelled；
 *   - 本地执行器报敏感应用时立刻以 sensitive-app 结束。
 *
 * 跑法：node --experimental-strip-types --test src/host/agent/service-local.test.ts
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { PollStateStore } from '../state.ts';
import { AGENT_AUDIT_FILE, createAgentAudit } from './audit.ts';
import { createAgentDelegator } from './service.ts';
import type { AgentDispatch } from './dsh-dispatch.ts';
import type { LocalAgentExecutor, LocalAgentHooks } from './local-operator.ts';

const log = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as never;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function waitUntil(check: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.ok(check(), `条件应在 ${timeoutMs}ms 内成立`);
}

function makeLocalHarness(
  executor: LocalAgentExecutor,
  extra: Partial<Parameters<typeof createAgentDelegator>[0]> = {},
) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-agent-local-'));
  const state = new PollStateStore();
  const audit = createAgentAudit(join(dir, AGENT_AUDIT_FILE), log);
  const dispatchCalls: string[] = [];
  const dispatch: AgentDispatch = {
    send: async () => {
      dispatchCalls.push('send');
      return { ok: true };
    },
    cancel: async (id) => {
      dispatchCalls.push('cancel:' + id);
    },
  };
  const delegator = createAgentDelegator({
    state,
    log,
    audit,
    dispatch,
    getService: () => undefined,
    isCuaAvailable: () => false,
    localExecutor: executor,
    confirmTimeoutMs: 1000,
    ...extra,
  });
  delegator.attach({ on: () => () => {} });
  return {
    state,
    delegator,
    dispatchCalls,
    audit,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function snapshotOf(state: PollStateStore): Record<string, unknown> {
  return (state.read().sections.agent.data as Record<string, unknown>) ?? {};
}

describe('agent/service —— 独立模式本地执行器路径', () => {
  test('确认后运行本地执行器：进度写状态、完成回 idle 并保留 done', async () => {
    const started = deferred<void>();
    const finishRun = deferred<{ result: 'done'; reason: string; app?: string }>();
    let observedHooks: LocalAgentHooks | undefined;
    let runCalls = 0;
    const executor: LocalAgentExecutor = {
      available: () => true,
      unavailableReason: () => '',
      run: (task, hooks) => {
        runCalls += 1;
        observedHooks = hooks;
        assert.equal(task, '打开记事本');
        started.resolve(undefined);
        return finishRun.promise;
      },
    };
    const h = makeLocalHarness(executor);
    try {
      assert.equal(snapshotOf(h.state).available, true);
      const reply = await h.delegator.request('打开记事本');
      assert.ok(reply.ok);
      assert.equal(reply.phase, 'confirming');
      assert.equal(runCalls, 0, '确认前不得启动执行器');
      await h.delegator.decide(reply.requestId, 'once');
      await started.promise;
      assert.equal(snapshotOf(h.state).phase, 'running');
      observedHooks?.onProgress({
        action: 'click',
        app: 'notepad',
        label: '在「notepad」里点一下',
        tierName: 'act',
      });
      assert.deepEqual(snapshotOf(h.state).progress, {
        action: 'click',
        app: 'notepad',
        label: '在「notepad」里点一下',
        at: (snapshotOf(h.state).progress as { at: number }).at,
      });
      finishRun.resolve({ result: 'done', reason: 'completed', app: 'notepad' });
      await waitUntil(() => snapshotOf(h.state).phase === 'idle');
      assert.equal((snapshotOf(h.state).last as { result: string }).result, 'done');
      assert.equal((snapshotOf(h.state).last as { reason: string }).reason, 'completed');
      assert.deepEqual(h.dispatchCalls, [], '本地路径不调用 DSH 会话投递');
    } finally {
      h.cleanup();
    }
  });

  test('取消执行中的本地任务：中止信号并标记 cancelled', async () => {
    const started = deferred<void>();
    const aborted = deferred<void>();
    const executor: LocalAgentExecutor = {
      available: () => true,
      unavailableReason: () => '',
      run: async (_task, hooks) => {
        started.resolve(undefined);
        hooks.signal.addEventListener('abort', () => aborted.resolve(undefined), { once: true });
        await aborted.promise;
        return { result: 'cancelled', reason: 'user' };
      },
    };
    const h = makeLocalHarness(executor);
    try {
      const reply = await h.delegator.request('随便做点什么');
      assert.ok(reply.ok);
      await h.delegator.decide(reply.requestId, 'once');
      await started.promise;
      await h.delegator.cancel();
      await aborted.promise;
      await waitUntil(() => snapshotOf(h.state).phase === 'idle');
      assert.equal((snapshotOf(h.state).last as { result: string }).result, 'cancelled');
      assert.deepEqual(h.dispatchCalls, []);
    } finally {
      h.cleanup();
    }
  });

  test('本地执行器报敏感应用：立刻以 sensitive-app 结束并中止信号', async () => {
    let signalRef: AbortSignal | undefined;
    const executor: LocalAgentExecutor = {
      available: () => true,
      unavailableReason: () => '',
      run: (_task, hooks) => {
        signalRef = hooks.signal;
        hooks.onSensitiveApp('1Password');
        return new Promise(() => {});
      },
    };
    const h = makeLocalHarness(executor);
    try {
      const reply = await h.delegator.request('帮我登录邮箱');
      assert.ok(reply.ok);
      await h.delegator.decide(reply.requestId, 'once');
      await waitUntil(() => snapshotOf(h.state).phase === 'idle');
      assert.equal((snapshotOf(h.state).last as { result: string }).result, 'error');
      assert.equal((snapshotOf(h.state).last as { reason: string }).reason, 'sensitive-app');
      assert.equal(signalRef?.aborted, true, '敏感应用命中后必须中止执行器');
      assert.deepEqual(h.dispatchCalls, []);
    } finally {
      h.cleanup();
    }
  });

  test('本地执行器未就绪：能力不可用且给出具体原因，请求直接拒绝', async () => {
    const executor: LocalAgentExecutor = {
      available: () => false,
      unavailableReason: () => 'model',
      run: async () => ({ result: 'error', reason: 'unused' }),
    };
    const h = makeLocalHarness(executor);
    try {
      assert.equal(snapshotOf(h.state).available, false);
      assert.equal(snapshotOf(h.state).unavailableReason, 'local-model-unavailable');
      const reply = await h.delegator.request('帮我打开记事本');
      assert.equal(reply.ok, false);
      if (!reply.ok) assert.match(reply.message, /AI 设置/);
      assert.deepEqual(h.dispatchCalls, []);
    } finally {
      h.cleanup();
    }
  });

  test('本地执行器预检失败：请求在确认前拒绝，能力位更新为 local-controller', async () => {
    let unavailable = false;
    let probed = 0;
    const executor: LocalAgentExecutor = {
      available: () => !unavailable,
      unavailableReason: () => (unavailable ? 'controller' : ''),
      probe: async () => {
        probed += 1;
        unavailable = true;
        return { ok: false, reason: 'controller', message: '本地控制器编译失败' };
      },
      run: async () => ({ result: 'error', reason: 'unused' }),
    };
    const h = makeLocalHarness(executor);
    try {
      const reply = await h.delegator.request('帮我打开记事本');
      assert.equal(reply.ok, false);
      if (!reply.ok) assert.match(reply.message, /本地控制器编译失败/);
      assert.equal(probed, 1);
      assert.equal(snapshotOf(h.state).available, false);
      assert.equal(snapshotOf(h.state).unavailableReason, 'local-controller');
      assert.deepEqual(h.dispatchCalls, []);
    } finally {
      h.cleanup();
    }
  });

  test('允许本任务：独立模式无会话边界，后续委托仍需确认', async () => {
    let runs = 0;
    const executor: LocalAgentExecutor = {
      available: () => true,
      unavailableReason: () => '',
      run: async () => {
        runs += 1;
        return { result: 'done', reason: 'completed' };
      },
    };
    const h = makeLocalHarness(executor);
    try {
      const first = await h.delegator.request('任务一');
      assert.ok(first.ok);
      assert.equal(first.phase, 'confirming');
      await h.delegator.decide(first.requestId, 'task');
      await waitUntil(() => snapshotOf(h.state).phase === 'idle' && runs === 1);
      const second = await h.delegator.request('任务二');
      assert.ok(second.ok);
      assert.equal(second.phase, 'confirming', '本地模式不得因上次选择「允许本任务」自动放行');
      assert.equal(runs, 1);
      await h.delegator.decide(second.requestId, 'reject');
      await waitUntil(() => snapshotOf(h.state).phase === 'idle');
      assert.equal(runs, 1);
    } finally {
      h.cleanup();
    }
  });

  test('本地执行器接入宠物叙事回调：开始 / 进度 / 结束', async () => {
    const events: string[] = [];
    const executor: LocalAgentExecutor = {
      available: () => true,
      unavailableReason: () => '',
      run: (_task, hooks) => {
        hooks.onProgress({
          action: 'click',
          app: 'notepad',
          label: '在「notepad」里点一下',
          tierName: 'act',
        });
        return Promise.resolve({ result: 'done', reason: 'completed' });
      },
    };
    const h = makeLocalHarness(executor, {
      onLocalStart: () => events.push('start'),
      onLocalProgress: (p) => events.push(`progress:${p.tierName}:${p.label}`),
      onLocalEnd: (done) => events.push(`end:${String(done)}`),
    });
    try {
      const reply = await h.delegator.request('打开记事本');
      assert.ok(reply.ok);
      await h.delegator.decide(reply.requestId, 'once');
      await waitUntil(() => snapshotOf(h.state).phase === 'idle');
      assert.deepEqual(events, ['start', 'progress:act:在「notepad」里点一下', 'end:true']);
    } finally {
      h.cleanup();
    }
  });

  test('预检进行中并发提交第二笔：被拒绝，不覆盖第一笔确认卡', async () => {
    const probe = deferred<{ ok: boolean; reason: string; message?: string }>();
    let probes = 0;
    const executor: LocalAgentExecutor = {
      available: () => true,
      unavailableReason: () => '',
      probe: () => {
        probes += 1;
        return probe.promise;
      },
      run: async () => ({ result: 'done', reason: 'completed' }),
    };
    const h = makeLocalHarness(executor);
    try {
      const first = h.delegator.request('任务一');
      const second = await h.delegator.request('任务二');
      assert.equal(second.ok, false);
      if (!second.ok) assert.match(second.message, /已有一个委托/);
      assert.equal(probes, 1);
      probe.resolve({ ok: true, reason: '' });
      const reply = await first;
      assert.ok(reply.ok);
      assert.equal(reply.phase, 'confirming');
      assert.equal(snapshotOf(h.state).requestId, reply.requestId);
      await h.delegator.cancel();
    } finally {
      h.cleanup();
    }
  });
});
