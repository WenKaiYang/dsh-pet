/**
 * 代操作委托路由：`POST /agent/request`（创建待确认委托）、`POST /agent/decide`（确认卡片选择）、
 * `POST /agent/cancel`（取消 / 急停）。
 *
 * 状态统一从 `/state` 的 `sections.agent` 读取；本模块只做参数校验与转发，委托状态机在 host/agent。
 * 不新增任何输入注入：确认后才经宿主会话接口投递任务。
 * @module dsh-pet/src/host/routes/agent
 */
import { AGENT_DECISIONS, type AgentDecision } from '../../shared/agent.ts';
import type { RouteResult } from '../http.ts';
import type { PetRouteDeps, RouteInput } from './types.ts';
import { failResult, invalidJson, methodNotAllowed, okResult } from './result.ts';

/** 代操作委托领域：未命中返回 undefined，命中返回应答。 */
export async function handleAgentRoutes(deps: PetRouteDeps, input: RouteInput): Promise<RouteResult | undefined> {
  const { body, method, rest } = input;

  if (rest === 'agent/request') {
    if (method !== 'POST') return methodNotAllowed();
    let parsed: unknown;
    try {
      parsed = JSON.parse(body ?? '');
    } catch {
      return invalidJson();
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return invalidJson();
    const payload = parsed as { text?: unknown; sessionId?: unknown };
    if (typeof payload.text !== 'string') return failResult('bad-request', 'text 必须是字符串');
    if (payload.sessionId !== undefined && typeof payload.sessionId !== 'string') {
      return failResult('bad-request', 'sessionId 必须是字符串');
    }
    const result = await deps.agent.request(
      payload.text,
      payload.sessionId === undefined ? undefined : { sessionId: payload.sessionId },
    );
    if (!result.ok) return failResult(result.reason, result.message);
    return okResult({ ok: true, requestId: result.requestId, phase: result.phase });
  }

  if (rest === 'agent/decide') {
    if (method !== 'POST') return methodNotAllowed();
    let parsed: unknown;
    try {
      parsed = JSON.parse(body ?? '');
    } catch {
      return invalidJson();
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return invalidJson();
    const payload = parsed as { requestId?: unknown; decision?: unknown };
    if (typeof payload.requestId !== 'string' || payload.requestId === '') {
      return failResult('bad-request', 'requestId 必填');
    }
    if (typeof payload.decision !== 'string' || !(AGENT_DECISIONS as readonly string[]).includes(payload.decision)) {
      return failResult('bad-request', 'decision 必须是 once / task / reject 之一');
    }
    const result = await deps.agent.decide(payload.requestId, payload.decision as AgentDecision);
    if (!result.ok) return failResult(result.reason, result.message);
    return okResult({ ok: true });
  }

  if (rest === 'agent/cancel') {
    if (method !== 'POST') return methodNotAllowed();
    const result = await deps.agent.cancel();
    if (!result.ok) return failResult(result.reason, result.message);
    return okResult({ ok: true });
  }

  return undefined;
}
