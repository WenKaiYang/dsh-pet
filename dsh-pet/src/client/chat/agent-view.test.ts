import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { jsx } from 'react/jsx-runtime';

import { emptyAgentSnapshot } from '../../shared/agent.ts';
import { agentNode } from './view-node.ts';
import type { ChatPanelState } from './types.ts';

interface Node {
  tag: string;
  props: Record<string, unknown>;
}

const h = ((tag: unknown, props: Record<string, unknown>) => ({ tag, props })) as unknown as typeof jsx;

function flatten(node: unknown): Node[] {
  if (node === null || node === undefined || typeof node === 'string') return [];
  if (Array.isArray(node)) return node.flatMap(flatten);
  const element = node as Node;
  return [element, ...flatten(element.props?.children)];
}

function makeState(agent: Partial<ChatPanelState['agent']>, calls: string[]): ChatPanelState {
  return {
    agent: { ...emptyAgentSnapshot(true), ...agent },
    delegateMode: true,
    decideAgent: (decision: string) => calls.push('decide:' + decision),
    cancelAgent: () => calls.push('cancel'),
  } as unknown as ChatPanelState;
}

function call(fn: unknown, arg?: unknown): void {
  (fn as (a?: unknown) => void)(arg);
}

describe('agentNode —— 代操作确认 / 进度 / 结果', () => {
  test('确认卡片：三个按钮分别回传 once / task / reject（拒绝带危险样式）', () => {
    const calls: string[] = [];
    const tree = agentNode(
      { h, t: (key: string, vars?: Record<string, unknown>) => `${key}${vars ? JSON.stringify(vars) : ''}` } as never,
      makeState(
        {
          phase: 'confirming',
          requestId: 'req-1',
          task: '帮我打开浏览器',
          deadlineAt: Date.now() + 10_000,
        },
        calls,
      ),
    );
    const nodes = flatten(tree);
    const buttons = nodes.filter((n) => n.tag === 'button');
    assert.equal(buttons.length, 3);
    for (const b of buttons) call(b.props.onClick);
    assert.deepEqual(calls, ['decide:once', 'decide:task', 'decide:reject']);
    assert.ok(String(buttons[2].props.className).includes('pet-chat-danger'));
    assert.ok(JSON.stringify(tree).includes('帮我打开浏览器'));
  });

  test('执行中：展示进度短语并提供停止按钮', () => {
    const calls: string[] = [];
    const tree = agentNode(
      { h, t: (key: string, vars?: Record<string, unknown>) => `${key}${vars ? JSON.stringify(vars) : ''}` } as never,
      makeState(
        {
          phase: 'running',
          requestId: 'req-2',
          progress: { action: 'click', app: 'Chrome', label: '在「Chrome」里点一下', at: 1 },
        },
        calls,
      ),
    );
    const nodes = flatten(tree);
    assert.ok(JSON.stringify(tree).includes('在「Chrome」里点一下'));
    const stop = nodes.find((n) => n.tag === 'button');
    assert.ok(stop);
    call(stop.props.onClick);
    assert.deepEqual(calls, ['cancel']);
  });

  test('不可用时说明原因；最近结果映射文案', () => {
    const rt = { h, t: (key: string) => key } as never;
    const unavailable = agentNode(rt, makeState({ available: false, unavailableReason: 'cua-unavailable' }, []));
    assert.ok(JSON.stringify(unavailable).includes('agentUnavailableCua'));
    const cases: Array<[string, string]> = [
      ['host-api-unavailable', 'agentUnavailableHost'],
      ['local-model-unavailable', 'agentUnavailableModel'],
      ['local-controller', 'agentUnavailableController'],
      ['local-unavailable', 'agentUnavailableLocal'],
    ];
    for (const [reason, key] of cases) {
      const tree = agentNode(rt, makeState({ available: false, unavailableReason: reason }, []));
      assert.ok(JSON.stringify(tree).includes(key), `${reason} 应映射到 ${key}`);
    }
    const last = agentNode(rt, makeState({ last: { result: 'error', reason: 'sensitive-app', at: 1 } }, []));
    assert.ok(JSON.stringify(last).includes('agentLastSensitive'));
  });
});
