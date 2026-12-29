/**
 * 方案 A 的 DSH 会话投递实现：把代操作任务作为一条用户消息送进目标会话的 Agent 收件箱。
 *
 * 优先用宿主服务 `sessionController.resolveAgent`（可恢复冷会话），再调用公开 Agent API
 * `followup(createUserMessage(...))`；取消优先走 `sessionController.cancel`，降级 `agent.cancel`。
 * 不新增任何输入注入、不申请权限：执行与审批仍完全归 DSH 内置 CUA。
 * @module dsh-pet/src/host/agent/dsh-dispatch
 */
import { createUserMessage } from '@deepseek-ai/dsh-llm';

/** 投递结果。 */
export type DispatchResult = { readonly ok: true } | { readonly ok: false; readonly message: string };

/** 宿主会话投递 / 取消接口（测试可注入替身）。 */
export interface AgentDispatch {
  /** 向会话投递一条任务文本；失败给出可读原因。 */
  send(sessionId: string, text: string): Promise<DispatchResult>;
  /** 取消会话当前活动；失败静默（尽力而为）。 */
  cancel(sessionId: string): Promise<void>;
}

/** 宿主服务的宽松形状（只读取用到的方法，不依赖 DSH 类型包）。 */
interface SessionControllerLike {
  resolveAgent?(sessionId: string): Promise<unknown>;
  cancel?(request: { sessionId: string }): unknown;
}
interface AgentsLike {
  get?(sessionId: string): unknown;
  list?(): unknown;
}
interface AgentLike {
  followup?(message: unknown): void;
  cancel?(cause: { kind: 'user' }): void;
}

/** 从 resolveAgent 的返回值里取出 Agent：支持 `{ agent }` 与直接返回 Agent 两种形状。 */
function agentOf(found: unknown): AgentLike | null {
  if (!found || typeof found !== 'object') return null;
  if ('error' in found) return null;
  const withAgent = found as { agent?: unknown };
  const candidate = withAgent.agent !== undefined ? withAgent.agent : found;
  return candidate && typeof candidate === 'object' ? (candidate as AgentLike) : null;
}

/**
 * 造 DSH 投递器。
 *
 * @param getService - 软取宿主服务（缺失返回 undefined）。
 * @returns 投递 / 取消实现。
 */
export function createDshDispatch(getService: (name: string) => unknown): AgentDispatch {
  const resolveAgent = async (sessionId: string): Promise<AgentLike | null> => {
    const controller = getService('sessionController') as SessionControllerLike | undefined;
    if (controller && typeof controller.resolveAgent === 'function') {
      try {
        const found = await controller.resolveAgent(sessionId);
        const agent = agentOf(found);
        if (agent !== null) return agent;
      } catch {
        /* 落到 live agents 兜底 */
      }
    }
    const agents = getService('agents') as AgentsLike | undefined;
    const live = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined;
    return live && typeof live === 'object' ? (live as AgentLike) : null;
  };

  return {
    async send(sessionId, text): Promise<DispatchResult> {
      const agent = await resolveAgent(sessionId);
      if (agent === null || typeof agent.followup !== 'function') {
        return { ok: false, message: '找不到可用的宿主会话（可能尚未打开或缺少会话接口）' };
      }
      try {
        const message = createUserMessage({
          content: [{ type: 'text', text }],
          source: { kind: 'user' },
        });
        agent.followup(message);
        return { ok: true };
      } catch (e) {
        return { ok: false, message: e instanceof Error ? e.message : String(e) };
      }
    },
    async cancel(sessionId): Promise<void> {
      const controller = getService('sessionController') as SessionControllerLike | undefined;
      if (controller && typeof controller.cancel === 'function') {
        try {
          controller.cancel({ sessionId });
          return;
        } catch {
          /* 落到 agent.cancel 兜底 */
        }
      }
      const agents = getService('agents') as AgentsLike | undefined;
      const live = agents && typeof agents.get === 'function' ? agents.get(sessionId) : undefined;
      const agent = live && typeof live === 'object' ? (live as AgentLike) : null;
      try {
        agent?.cancel?.({ kind: 'user' });
      } catch {
        /* 取消是尽力而为：目标可能已经结束 */
      }
    },
  };
}
