/**
 * 代操作委托的状态形状与共享常量：宿主写入 `sections.agent`，客户端解析后渲染确认 / 进度 / 结果。
 *
 * 只做形状定义与防御性收窄，不发请求、不读配置；写端在 host/agent，读端在 client/chat。
 * 隐私约定：task 仅在确认 / 执行期间保留用户输入原文；last / progress 只放动作类型、应用名与原因码。
 * @module dsh-pet/src/shared/agent
 */

/** 委托阶段：空闲 / 等用户确认 / 已确认执行中。 */
export type AgentPhase = 'idle' | 'confirming' | 'running';

/** 确认卡片的三种选择：允许这一次 / 允许本任务（DSH 会话后续不再询问；独立模式仅本次）/ 拒绝。 */
export type AgentDecision = 'once' | 'task' | 'reject';

/** 终态结果类别。 */
export type AgentLastResult = 'done' | 'cancelled' | 'rejected' | 'error';

/** 一次 CUA 操作的进度摘要（不含输入文本）。 */
export interface AgentProgress {
  /** CUA 方法名（如 click / typeText）。 */
  readonly action: string;
  /** 目标应用名（已脱敏；无则空串）。 */
  readonly app: string;
  /** 叙事短语（由 narrateOperation 生成，已脱敏）。 */
  readonly label: string;
  /** 写入时刻（ms）。 */
  readonly at: number;
}

/** 最近一次委托的终态。 */
export interface AgentLast {
  readonly result: AgentLastResult;
  /** 原因码：completed / user / timeout / cancelled / sensitive-app / aborted / turn-error … */
  readonly reason: string;
  readonly at: number;
}

/** `sections.agent` 的完整快照。 */
export interface AgentSnapshot {
  /** 当前宿主是否具备代操作条件（CUA + 宿主会话接口）。 */
  readonly available: boolean;
  /** 不可用原因码：'' / cua-unavailable / host-api-unavailable / local-model-unavailable / local-controller / local-unavailable。 */
  readonly unavailableReason: string;
  readonly phase: AgentPhase;
  /** 待确认 / 执行中的请求 id；空闲为 null。 */
  readonly requestId: string | null;
  /** 用户任务原文（仅确认 / 执行期间保留）。 */
  readonly task: string;
  /** 确认截止时刻（ms）；非 confirming 为 null。 */
  readonly deadlineAt: number | null;
  readonly progress: AgentProgress | null;
  readonly last: AgentLast | null;
}

/** 任务文本长度上限（码点数，与对话消息同量级）。 */
export const AGENT_TASK_MAX = 2000;

/** 确认超时默认值（毫秒）：超时自动拒绝，零操作发出。 */
export const AGENT_CONFIRM_TIMEOUT_MS = 30_000;

/** 合法的确认决策值（路由入参校验用）。 */
export const AGENT_DECISIONS: readonly AgentDecision[] = ['once', 'task', 'reject'];

/** 合法的终态结果值。 */
const LAST_RESULTS: readonly AgentLastResult[] = ['cancelled', 'done', 'error', 'rejected'];

/**
 * 不可用原因码 → 面向用户的中文说明（桌面 Helper 对话弹窗等无 i18n 的消费方使用）。
 *
 * @param reason - `sections.agent.unavailableReason`。
 * @returns 可直接展示的说明；未知原因回落 DSH 内置 CUA 提示。
 */
export function agentUnavailableText(reason: string): string {
  switch (reason) {
    case 'host-api-unavailable':
      return '当前环境不支持代操作（找不到宿主会话接口）';
    case 'local-model-unavailable':
      return '独立模式代操作需要先在 AI 设置里配置并启用模型';
    case 'local-controller':
      return '当前环境不支持代操作（本地控制组件启动失败，可能被安全软件拦截）';
    case 'local-unavailable':
      return '当前环境不支持代操作（独立模式本地控制仅支持 Windows）';
    default:
      return '当前环境不支持代操作（未启用 DSH 内置 CUA）';
  }
}

/** 空快照（未启用 / 初始状态）。 */
export function emptyAgentSnapshot(available = false, unavailableReason = ''): AgentSnapshot {
  return {
    available,
    unavailableReason,
    phase: 'idle',
    requestId: null,
    task: '',
    deadlineAt: null,
    progress: null,
    last: null,
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * 把 `/state` 的 `sections.agent.data` 收窄成快照；形状不对返回 null（消费端跳过这一拍）。
 *
 * @param data - 状态叶子载荷。
 * @returns 合法快照或 null。
 */
export function readAgentSnapshot(data: unknown): AgentSnapshot | null {
  if (!isRecord(data)) return null;
  const phase: AgentPhase =
    data.phase === 'confirming' || data.phase === 'running' ? data.phase : data.phase === 'idle' ? 'idle' : 'idle';
  const available = data.available === true;
  const unavailableReason = typeof data.unavailableReason === 'string' ? data.unavailableReason : '';
  const requestId = typeof data.requestId === 'string' && data.requestId !== '' ? data.requestId : null;
  const task = typeof data.task === 'string' ? data.task : '';
  const deadlineAt = typeof data.deadlineAt === 'number' && Number.isFinite(data.deadlineAt) ? data.deadlineAt : null;

  let progress: AgentProgress | null = null;
  if (isRecord(data.progress)) {
    const p = data.progress;
    if (typeof p.label === 'string' && p.label !== '') {
      progress = {
        action: typeof p.action === 'string' ? p.action : '',
        app: typeof p.app === 'string' ? p.app : '',
        label: p.label,
        at: typeof p.at === 'number' && Number.isFinite(p.at) ? p.at : 0,
      };
    }
  }

  let last: AgentLast | null = null;
  if (isRecord(data.last)) {
    const l = data.last;
    if (typeof l.result === 'string' && (LAST_RESULTS as readonly string[]).includes(l.result)) {
      last = {
        result: l.result as AgentLastResult,
        reason: typeof l.reason === 'string' ? l.reason : '',
        at: typeof l.at === 'number' && Number.isFinite(l.at) ? l.at : 0,
      };
    }
  }

  return { available, unavailableReason, phase, requestId, task, deadlineAt, progress, last };
}

/** 委托请求回执（成功拿 requestId / phase，失败拿可读文案）。 */
export type AgentRequestReply =
  | { readonly ok: true; readonly requestId: string; readonly phase: 'confirming' | 'running' }
  | { readonly ok: false; readonly message: string };

/** 通用动作回执。 */
export type AgentActionReply = { readonly ok: true } | { readonly ok: false; readonly message: string };

/** 从对话端点地址推导插件根地址（去掉尾部 `/chat` 与查询串）。 */
export function agentBaseOfChatUrl(chatUrl: string): string {
  return chatUrl.replace(/\/chat(?:\?.*)?$/, '');
}

/** 读响应体里的失败文案。 */
async function failureMessage(res: Response, fallback: string): Promise<string> {
  const body = (await res.json().catch(() => null)) as { message?: unknown; reason?: unknown } | null;
  const message = body && typeof body.message === 'string' ? body.message : '';
  if (message !== '') return message;
  const reason = body && typeof body.reason === 'string' ? body.reason : '';
  return reason !== '' ? reason : fallback + ' HTTP ' + res.status;
}

/**
 * 创建待确认委托。
 *
 * @param baseUrl - 插件根地址（相对或绝对）。
 * @param text - 用户任务原文（宿主 trim 并校验上限）。
 * @param sessionId - 可选目标会话；缺省由宿主取最近活动会话。
 * @returns 回执或可展示的失败文案。
 */
export async function requestAgentTask(baseUrl: string, text: string, sessionId?: string): Promise<AgentRequestReply> {
  try {
    const res = await fetch(baseUrl + '/agent/request', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(sessionId === undefined ? { text } : { text, sessionId }),
    });
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (body?.ok === true) {
      return {
        ok: true,
        requestId: String(body.requestId ?? ''),
        phase: body.phase === 'running' ? 'running' : 'confirming',
      };
    }
    return { ok: false, message: await failureMessage(res, '委托失败') };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * 提交确认卡片选择。
 *
 * @param baseUrl - 插件根地址。
 * @param requestId - 待确认请求 id。
 * @param decision - once / task / reject。
 * @returns 回执或失败文案。
 */
export async function decideAgentTask(
  baseUrl: string,
  requestId: string,
  decision: AgentDecision,
): Promise<AgentActionReply> {
  try {
    const res = await fetch(baseUrl + '/agent/decide', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ requestId, decision }),
    });
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (body?.ok === true) return { ok: true };
    return { ok: false, message: await failureMessage(res, '确认失败') };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}

/**
 * 拉一次 `/state` 并解析 `sections.agent`：弹窗等无状态订阅的消费方用。
 *
 * @param baseUrl - 插件根地址。
 * @returns 合法快照；请求失败 / 形状不对返回 null（调用方保留上一拍）。
 */
export async function fetchAgentState(baseUrl: string): Promise<AgentSnapshot | null> {
  try {
    const res = await fetch(baseUrl + '/state', { cache: 'no-store' });
    if (!res.ok) return null;
    const body = (await res.json().catch(() => null)) as {
      sections?: { agent?: { data?: unknown } };
    } | null;
    return readAgentSnapshot(body?.sections?.agent?.data);
  } catch {
    return null;
  }
}

/**
 * 取消待确认或执行中的委托（急停）。
 *
 * @param baseUrl - 插件根地址。
 * @returns 回执或失败文案。
 */
export async function cancelAgentTask(baseUrl: string): Promise<AgentActionReply> {
  try {
    const res = await fetch(baseUrl + '/agent/cancel', { method: 'POST' });
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (body?.ok === true) return { ok: true };
    return { ok: false, message: await failureMessage(res, '取消失败') };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}
