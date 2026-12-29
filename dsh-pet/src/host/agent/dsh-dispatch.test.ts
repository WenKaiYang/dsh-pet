import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { createDshDispatch } from './dsh-dispatch.ts';

describe('agent/dsh-dispatch —— 宿主会话投递（方案 A）', () => {
  test('经 sessionController.resolveAgent 拿 Agent 并 followup 用户消息', async () => {
    let received: unknown;
    const dispatch = createDshDispatch((name) => {
      if (name !== 'sessionController') return undefined;
      return {
        resolveAgent: async () => ({
          agent: {
            followup: (message: unknown) => {
              received = message;
            },
          },
        }),
      };
    });
    const result = await dispatch.send('sess-1', '帮我打开记事本');
    assert.equal(result.ok, true);
    const msg = received as { role: string; content: Array<{ type: string; text: string }>; source?: unknown };
    assert.equal(msg.role, 'user');
    assert.deepEqual(msg.content, [{ type: 'text', text: '帮我打开记事本' }]);
  });

  test('resolveAgent 失败时回落 agents.get；都没有则返回失败文案', async () => {
    let followed = false;
    const dispatch = createDshDispatch((name) => {
      if (name === 'sessionController') {
        return { resolveAgent: async () => ({ error: new Error('gone') }) };
      }
      if (name === 'agents') {
        return {
          get: () => ({
            followup: () => {
              followed = true;
            },
          }),
        };
      }
      return undefined;
    });
    assert.equal((await dispatch.send('sess-2', '任务')).ok, true);
    assert.equal(followed, true);

    const none = createDshDispatch(() => undefined);
    const failed = await none.send('sess-3', '任务');
    assert.equal(failed.ok, false);
  });

  test('取消优先 sessionController.cancel，缺失时降级 agent.cancel', async () => {
    const calls: string[] = [];
    const viaController = createDshDispatch((name) =>
      name === 'sessionController'
        ? {
            cancel: (req: { sessionId: string }) => {
              calls.push('controller:' + req.sessionId);
            },
          }
        : undefined,
    );
    await viaController.cancel('sess-1');
    assert.deepEqual(calls, ['controller:sess-1']);

    const viaAgent = createDshDispatch((name) =>
      name === 'agents'
        ? {
            get: () => ({
              cancel: (cause: { kind: string }) => {
                calls.push('agent:' + cause.kind);
              },
            }),
          }
        : undefined,
    );
    await viaAgent.cancel('sess-2');
    assert.deepEqual(calls, ['controller:sess-1', 'agent:user']);
  });
});
