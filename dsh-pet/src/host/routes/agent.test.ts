import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { handleAgentRoutes } from './agent.ts';
import type { RouteResult } from '../http.ts';
import type { PetRouteDeps } from './types.ts';
import type { AgentDelegator } from '../agent/service.ts';

function makeDeps(overrides: Partial<AgentDelegator> = {}): PetRouteDeps {
  const agent: AgentDelegator = {
    attach: () => () => {},
    request: async (text) =>
      text.trim() === ''
        ? { ok: false, reason: 'bad-request', message: 'empty' }
        : { ok: true, requestId: 'req-1', phase: 'confirming' },
    decide: async (requestId, decision) =>
      requestId === 'req-1'
        ? { ok: true }
        : { ok: false, reason: 'bad-request', message: `unknown ${requestId} ${decision}` },
    cancel: async () => ({ ok: true }),
    snapshot: () => ({}) as never,
    refresh: () => {},
    dispose: () => {},
    ...overrides,
  };
  return { agent } as unknown as PetRouteDeps;
}

function call(deps: PetRouteDeps, method: string, rest: string, body?: string): Promise<RouteResult | undefined> {
  return handleAgentRoutes(deps, { url: new URL('http://localhost/'), rest, method, body });
}

async function json(result: RouteResult | undefined): Promise<{ status: number; obj: Record<string, unknown> }> {
  assert.ok(result);
  assert.equal(result.kind, 'json');
  return { status: result.status, obj: result.obj as Record<string, unknown> };
}

describe('handleAgentRoutes —— 协议与参数校验', () => {
  test('非 agent 前缀返回 undefined；错误方法 405；坏 JSON 400', async () => {
    const deps = makeDeps();
    assert.equal(await call(deps, 'POST', 'state'), undefined);
    assert.equal((await json(await call(deps, 'GET', 'agent/request'))).status, 405);
    assert.equal((await json(await call(deps, 'GET', 'agent/decide'))).status, 405);
    assert.equal((await json(await call(deps, 'GET', 'agent/cancel'))).status, 405);
    assert.equal((await json(await call(deps, 'POST', 'agent/request', '{bad'))).status, 400);
    assert.equal((await json(await call(deps, 'POST', 'agent/decide', '[]'))).status, 400);
  });

  test('request 校验 text 与 sessionId 类型；转发服务结论', async () => {
    const deps = makeDeps();
    const noText = await json(await call(deps, 'POST', 'agent/request', JSON.stringify({ text: 1 })));
    assert.equal(noText.obj.ok, false);
    assert.equal(noText.obj.reason, 'bad-request');
    const badSession = await json(
      await call(deps, 'POST', 'agent/request', JSON.stringify({ text: 'hi', sessionId: 1 })),
    );
    assert.equal(badSession.obj.reason, 'bad-request');
    const ok = await json(await call(deps, 'POST', 'agent/request', JSON.stringify({ text: '帮我打开浏览器' })));
    assert.equal(ok.obj.ok, true);
    assert.equal(ok.obj.requestId, 'req-1');
    const empty = await json(await call(deps, 'POST', 'agent/request', JSON.stringify({ text: '  ' })));
    assert.equal(empty.obj.ok, false);
  });

  test('decide 校验 requestId / decision 枚举；cancel 转发', async () => {
    const deps = makeDeps();
    const missing = await json(await call(deps, 'POST', 'agent/decide', JSON.stringify({ decision: 'once' })));
    assert.equal(missing.obj.reason, 'bad-request');
    const bad = await json(
      await call(deps, 'POST', 'agent/decide', JSON.stringify({ requestId: 'req-1', decision: 'always' })),
    );
    assert.equal(bad.obj.reason, 'bad-request');
    const ok = await json(
      await call(deps, 'POST', 'agent/decide', JSON.stringify({ requestId: 'req-1', decision: 'task' })),
    );
    assert.equal(ok.obj.ok, true);
    const unknown = await json(
      await call(deps, 'POST', 'agent/decide', JSON.stringify({ requestId: 'nope', decision: 'reject' })),
    );
    assert.equal(unknown.obj.ok, false);
    const cancelled = await json(await call(deps, 'POST', 'agent/cancel'));
    assert.equal(cancelled.obj.ok, true);
  });
});
