/**
 * 外部开发工具监听的纯逻辑：把各常见 AI 编程工具的本地会话记录
 * 折叠成工作状态与完成 / 失败 / 卡住的通知动作。
 *
 * 不读磁盘、不挂定时器（归 host/plugin/external-agents）；只做解析、状态机与去重。
 * 必须始终成立：只读本地会话记录，不修改、不触发任何模型调用；「等待权限 / 卡住」只能靠
 * 无新输出的时长推断（只读方案拿不到权限弹窗事件），首次进入等待只提醒一次，恢复活动后才重置。
 * @module dsh-pet/src/host/external-agents
 */
import { TASK_TEXT_MAX, type HostWorkStatusState } from './work-status.ts';
import { externalAgentLabel as labelOfSource, type ExternalAgentSource } from '../shared/external-agents.ts';

export { EXTERNAL_AGENT_SOURCES, isExternalAgentSource, type ExternalAgentSource } from '../shared/external-agents.ts';

/** 外部代理写入工作状态时使用的会话 id 前缀：不是 DSH 会话，气泡不提供跳转。 */
export const EXTERNAL_AGENT_SESSION_PREFIX = 'ext:';

/** 从会话记录里折叠出来的归一化信号。 */
export type ExternalAgentSignal =
  | { kind: 'start' }
  | { kind: 'activity' }
  | { kind: 'complete'; text?: string }
  | { kind: 'error'; message?: string }
  | { kind: 'aborted'; message?: string };

/** 一条外部会话的身份信息。 */
export interface ExternalAgentMeta {
  /** 工具来源。 */
  source: ExternalAgentSource;
  /** tracker 内部键（监听侧传文件路径）。 */
  key: string;
  /** 原始会话 id（文件名 / session_meta）。 */
  id: string;
  /** 项目名（cwd 尾段；取不到为空串）。 */
  project: string;
}

/** 外部代理通知帧（与 shared/notify.ts 的 frameToToast 同契约）。 */
export type ExternalAgentNotifyFrame = {
  type: 'external/agent';
  source: ExternalAgentSource;
  kind: 'completed' | 'error' | 'waiting';
  project: string;
  text?: string;
};

/** 状态机吐出的一步动作：写工作状态，或者推一条通知帧。 */
export type ExternalAgentAction =
  | {
      type: 'status';
      sessionId: string;
      /** null = 清掉该会话条目（回空闲）。 */
      state: HostWorkStatusState | null;
      task: string | null;
      seq: number;
    }
  | { type: 'notify'; frame: ExternalAgentNotifyFrame };

/** 工具在通知标题与任务文案里的显示名。 */
export function externalAgentLabel(source: ExternalAgentSource): string {
  return labelOfSource(source);
}

/** cwd → 项目名：取最后一段路径（兼容 Windows 盘符路径与 WSL UNC 路径）。 */
export function projectNameFromCwd(cwd: string): string {
  const parts = cwd
    .replace(/[\\/]+$/u, '')
    .split(/[\\/]+/u)
    .filter((part) => part !== '' && !/^[A-Za-z]:$/u.test(part));
  return parts.length > 0 ? parts[parts.length - 1] : '';
}

/** 任务详情截断到 TASK_TEXT_MAX（按码点，避免劈开 emoji）。 */
export function clipTaskText(text: string): string {
  const points = Array.from(text);
  return points.length > TASK_TEXT_MAX ? `${points.slice(0, TASK_TEXT_MAX - 1).join('')}…` : text;
}

/** 一条会话记录的解析结果：信号可选（只有元信息时也要用来识别项目与会话）。 */
export interface ExternalAgentRecordInfo {
  signal?: ExternalAgentSignal;
  cwd?: string;
  sessionId?: string;
}

/** Claude Code 一条记录的解析结果。 */
export type ClaudeRecordInfo = ExternalAgentRecordInfo;

/** Codex（ChatGPT 桌面版）一条记录的解析结果。 */
export type CodexRecordInfo = ExternalAgentRecordInfo;

/** 从 Claude Code assistant.message.content 提取文本块（忽略 thinking / tool_use）。 */
function claudeText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as { type?: unknown; text?: unknown };
    if (b.type === 'text' && typeof b.text === 'string' && b.text.trim() !== '') parts.push(b.text);
  }
  return parts.join('\n').trim();
}

/** Claude Code 注入的本地命令 / 系统提醒文本：不算用户发起的新回合。 */
const CLAUDE_INJECTED_PREFIX = /^<(?:local-command|command-name|command-message|command-args|system-reminder|bash-)/iu;

/** 用户中断提示（Claude Code 写入的 user 文本）。 */
const CLAUDE_INTERRUPTED = /^\[Request interrupted by user/iu;

/**
 * 解析 Claude Code 会话记录（~/.claude/projects/<项目>/<会话>.jsonl 的一行）。
 *
 * @param record - JSON.parse 后的单行对象。
 * @returns 归一化信号与元信息；非会话记录返回 null。
 */
export function parseClaudeRecord(record: unknown): ClaudeRecordInfo | null {
  return parseClaudeStyleRecord(record);
}

/** Codex response_item 里算「工具活动」的类型。 */
const CODEX_ACTIVITY_ITEMS = new Set([
  'function_call',
  'function_call_output',
  'custom_tool_call',
  'custom_tool_call_output',
  'web_search_call',
  'local_shell_call',
  'reasoning',
]);

/**
 * 解析 Codex 会话记录（~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl 的一行）。
 *
 * @param record - JSON.parse 后的单行对象。
 * @returns 归一化信号与元信息；无关记录返回 null。
 */
export function parseCodexRecord(record: unknown): CodexRecordInfo | null {
  if (!record || typeof record !== 'object') return null;
  const r = record as Record<string, unknown>;
  const payload = r.payload && typeof r.payload === 'object' ? (r.payload as Record<string, unknown>) : undefined;
  if (!payload) return null;
  const info: CodexRecordInfo = {};
  if (r.type === 'session_meta') {
    if (typeof payload.session_id === 'string' && payload.session_id !== '') info.sessionId = payload.session_id;
    if (typeof payload.cwd === 'string' && payload.cwd !== '') info.cwd = payload.cwd;
    return info;
  }
  if (r.type === 'turn_context') {
    if (typeof payload.cwd === 'string' && payload.cwd !== '') info.cwd = payload.cwd;
    return info;
  }
  if (r.type === 'event_msg') {
    const pt = payload.type;
    if (pt === 'task_started') {
      info.signal = { kind: 'start' };
    } else if (pt === 'task_complete') {
      const text = typeof payload.last_agent_message === 'string' ? payload.last_agent_message.trim() : '';
      info.signal = { kind: 'complete', ...(text ? { text } : {}) };
    } else if (pt === 'turn_aborted') {
      const reason = typeof payload.reason === 'string' ? payload.reason : '';
      info.signal = {
        kind: 'aborted',
        ...(reason !== '' && reason !== 'interrupted' ? { message: reason } : {}),
      };
    } else if (pt === 'item_completed') {
      const item =
        payload.item && typeof payload.item === 'object' ? (payload.item as Record<string, unknown>) : undefined;
      const itemType = typeof item?.type === 'string' ? item.type : '';
      if (itemType !== '' && itemType !== 'AgentMessage' && itemType !== 'UserMessage') {
        info.signal = { kind: 'activity' };
      }
    }
    return info;
  }
  if (r.type === 'response_item') {
    const pt = payload.type;
    if (typeof pt === 'string' && CODEX_ACTIVITY_ITEMS.has(pt)) info.signal = { kind: 'activity' };
    return info;
  }
  return null;
}

/** 通用 content 提取：字符串或 [{text}] / [{type:'text'|'input_text'|'output_text', text}] 数组。 */
function contentText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as { type?: unknown; text?: unknown };
    const typeOk = b.type === undefined || b.type === 'text' || b.type === 'input_text' || b.type === 'output_text';
    if (typeOk && typeof b.text === 'string' && b.text.trim() !== '') parts.push(b.text);
  }
  return parts.join('\n').trim();
}

/** 从记录里取字符串字段（可能嵌套在 message / payload 里由调用方自行取出）。 */
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value : undefined;
}

/** 判断记录是否像 Claude Code 的结构化消息（Claude / Qoder / Qwen / CodeBuddy 的会话都源于此）。 */
function parseClaudeStyleRecord(
  record: unknown,
  options: { completeOnTextOnly?: boolean } = {},
): ExternalAgentRecordInfo | null {
  if (!record || typeof record !== 'object') return null;
  const r = record as Record<string, unknown>;
  const info: ExternalAgentRecordInfo = {};
  if (typeof r.cwd === 'string' && r.cwd !== '') info.cwd = r.cwd;
  if (typeof r.sessionId === 'string' && r.sessionId !== '') info.sessionId = r.sessionId;
  const type = r.type;
  if (type !== 'user' && type !== 'assistant') return info;
  if (r.isSidechain === true || r.isMeta === true) return info;
  const message = r.message && typeof r.message === 'object' ? (r.message as Record<string, unknown>) : undefined;
  if (!message) return info;

  if (type === 'user') {
    const content = message.content;
    if (typeof content === 'string') {
      const text = content.trim();
      if (text === '') return info;
      if (CLAUDE_INTERRUPTED.test(text)) {
        info.signal = { kind: 'aborted', message: '任务被中断' };
        return info;
      }
      if (text.startsWith('<')) return info;
      info.signal = { kind: 'start' };
      return info;
    }
    if (Array.isArray(content)) {
      const blocks = content.filter((b): b is Record<string, unknown> => Boolean(b) && typeof b === 'object');
      if (blocks.some((b) => b.type === 'tool_result')) {
        info.signal = { kind: 'activity' };
        return info;
      }
      const joined = blocks
        .filter((b) => (b.type === 'text' || b.type === undefined) && typeof b.text === 'string')
        .map((b) => String(b.text))
        .join('\n')
        .trim();
      if (joined === '') return info;
      if (CLAUDE_INTERRUPTED.test(joined)) {
        info.signal = { kind: 'aborted', message: '任务被中断' };
        return info;
      }
      if (CLAUDE_INJECTED_PREFIX.test(joined)) return info;
      info.signal = { kind: 'start' };
      return info;
    }
    return info;
  }

  // assistant
  if (r.isApiErrorMessage === true) {
    const detail = claudeText(message.content);
    info.signal = { kind: 'error', ...(detail ? { message: detail } : {}) };
    return info;
  }
  const blocks = Array.isArray(message.content)
    ? message.content.filter((b): b is Record<string, unknown> => Boolean(b) && typeof b === 'object')
    : [];
  const stop = typeof message.stop_reason === 'string' ? message.stop_reason : undefined;
  if (stop === 'end_turn') {
    const text = claudeText(message.content);
    info.signal = { kind: 'complete', ...(text ? { text } : {}) };
    return info;
  }
  if (stop === 'tool_use' || blocks.some((b) => b.type === 'tool_use')) {
    info.signal = { kind: 'activity' };
    return info;
  }
  if (options.completeOnTextOnly) {
    const text = claudeText(message.content);
    if (text !== '') info.signal = { kind: 'complete', text };
    else if (blocks.some((b) => b.type === 'thinking' || b.type === 'redacted_thinking')) {
      info.signal = { kind: 'activity' };
    }
    return info;
  }
  return info;
}

/**
 * 解析 Gemini CLI 会话记录（~/.gemini/tmp/<项目>/chats/session-*.jsonl 的一行）。
 *
 * @param record - JSON.parse 后的单行对象。
 * @returns 归一化信号与元信息；非会话记录返回 null。
 */
export function parseGeminiRecord(record: unknown): ExternalAgentRecordInfo | null {
  if (!record || typeof record !== 'object') return null;
  const r = record as Record<string, unknown>;
  const info: ExternalAgentRecordInfo = {};
  if (typeof r.sessionId === 'string' && r.sessionId !== '') info.sessionId = r.sessionId;
  if (typeof r.cwd === 'string' && r.cwd !== '') info.cwd = r.cwd;
  const type = r.type;
  if (type === 'user') {
    const text = contentText(r.content).trim();
    if (text === '') return info;
    if (
      text.startsWith('/') ||
      text.startsWith('?') ||
      text.startsWith('<session_context>') ||
      text.startsWith('<hook_context>')
    ) {
      return info;
    }
    info.signal = { kind: 'start' };
    return info;
  }
  if (type === 'gemini') {
    const toolCalls = Array.isArray(r.toolCalls) ? r.toolCalls : [];
    if (toolCalls.length > 0) {
      info.signal = { kind: 'activity' };
      return info;
    }
    const text = contentText(r.content);
    if (text !== '') info.signal = { kind: 'complete', text };
    else if (Array.isArray(r.thoughts) && r.thoughts.length > 0) info.signal = { kind: 'activity' };
    return info;
  }
  if (type === 'error') {
    const text = contentText(r.content);
    info.signal = { kind: 'error', ...(text ? { message: text } : {}) };
    return info;
  }
  if (type === 'info') return info;
  return null;
}

/**
 * 解析 Qwen Code 会话记录：新版本是 Claude 风格 JSONL（~/.qwen/projects），旧版本沿用 Gemini 格式。
 *
 * @param record - JSON.parse 后的单行对象。
 * @returns 归一化信号与元信息；无关记录返回 null。
 */
export function parseQwenRecord(record: unknown): ExternalAgentRecordInfo | null {
  if (!record || typeof record !== 'object') return null;
  const r = record as Record<string, unknown>;
  if (r.message && typeof r.message === 'object') {
    return parseClaudeStyleRecord(record, { completeOnTextOnly: true });
  }
  return parseGeminiRecord(record);
}

/** Kimi wire.jsonl 一行的消息结构（新格式在 message.message 下，旧格式在 message 下）。 */
interface KimiMessage {
  role?: unknown;
  content?: unknown;
  toolCalls?: unknown;
  origin?: { kind?: unknown } | null;
}

/** 从 Kimi wire 记录里取出消息本体与所属会话的 meta。 */
function kimiMessageOf(record: Record<string, unknown>): { raw: KimiMessage; meta?: Record<string, unknown> } | null {
  const type = record.type;
  let entry: Record<string, unknown> | undefined;
  if (type === 'agent.message.appended' || type === 'human.agent.message.appended') {
    entry =
      record.message && typeof record.message === 'object' ? (record.message as Record<string, unknown>) : undefined;
    const raw = entry?.message;
    if (!raw || typeof raw !== 'object') return null;
    const meta = entry?.meta && typeof entry.meta === 'object' ? (entry.meta as Record<string, unknown>) : undefined;
    return { raw: raw as KimiMessage, meta };
  }
  if (type === 'context.append_message') {
    const raw = record.message;
    if (!raw || typeof raw !== 'object') return null;
    return { raw: raw as KimiMessage };
  }
  return null;
}

/**
 * 解析 Kimi Code 会话记录（~/.kimi/sessions/<工作区>/<会话>/agents/main/wire.jsonl 的一行）。
 *
 * @param record - JSON.parse 后的单行对象。
 * @returns 归一化信号与元信息；无关记录返回 null。
 */
export function parseKimiRecord(record: unknown): ExternalAgentRecordInfo | null {
  if (!record || typeof record !== 'object') return null;
  const r = record as Record<string, unknown>;
  const found = kimiMessageOf(r);
  if (!found) {
    // 其它记录里偶尔带 cwd / sessionId 之类元信息
    const info: ExternalAgentRecordInfo = {};
    if (typeof r.cwd === 'string' && r.cwd !== '') info.cwd = r.cwd;
    if (typeof r.sessionId === 'string' && r.sessionId !== '') info.sessionId = r.sessionId;
    return Object.keys(info).length > 0 ? info : null;
  }
  const { raw, meta } = found;
  const info: ExternalAgentRecordInfo = {};
  if (typeof r.cwd === 'string' && r.cwd !== '') info.cwd = r.cwd;
  const originKind =
    (meta?.origin && typeof meta.origin === 'object' ? (meta.origin as Record<string, unknown>).kind : undefined) ??
    (raw.origin && typeof raw.origin === 'object' ? raw.origin.kind : undefined);
  if (
    originKind === 'injection' ||
    originKind === 'system_trigger' ||
    originKind === 'retry' ||
    originKind === 'compaction_summary'
  ) {
    return info;
  }
  const role = raw.role;
  if (role === 'system') return info;
  const content = Array.isArray(raw.content) ? raw.content : [];
  const textParts: string[] = [];
  let hasThink = false;
  for (const part of content) {
    if (!part || typeof part !== 'object') continue;
    const p = part as { type?: unknown; text?: unknown; think?: unknown };
    if (p.type === 'text' && typeof p.text === 'string' && p.text.trim() !== '') textParts.push(p.text);
    else if (p.type === 'think') hasThink = true;
  }
  const text = textParts.join('\n').trim();
  const toolCalls = Array.isArray(raw.toolCalls) ? raw.toolCalls : [];
  if (role === 'user') {
    if (text !== '') info.signal = { kind: 'start' };
    return info;
  }
  if (role === 'tool') {
    info.signal = { kind: 'activity' };
    return info;
  }
  if (role === 'assistant') {
    if (toolCalls.length > 0) info.signal = { kind: 'activity' };
    else if (text !== '') info.signal = { kind: 'complete', text };
    else if (hasThink) info.signal = { kind: 'activity' };
    return info;
  }
  return info;
}

/**
 * 解析 GitHub Copilot CLI 会话记录（~/.copilot/session-state/<会话>/events.jsonl 的一行）。
 *
 * @param record - JSON.parse 后的单行对象。
 * @returns 归一化信号与元信息；无关记录返回 null。
 */
export function parseCopilotRecord(record: unknown): ExternalAgentRecordInfo | null {
  if (!record || typeof record !== 'object') return null;
  const r = record as Record<string, unknown>;
  const data = r.data && typeof r.data === 'object' ? (r.data as Record<string, unknown>) : undefined;
  if (!data) return null;
  // 子代理内部的消息与工具调用不算主会话
  if (data.parentToolCallId !== undefined && data.parentToolCallId !== null) return null;
  const info: ExternalAgentRecordInfo = {};
  if (typeof data.sessionId === 'string' && data.sessionId !== '') info.sessionId = data.sessionId;
  const context =
    data.context && typeof data.context === 'object' ? (data.context as Record<string, unknown>) : undefined;
  if (typeof context?.cwd === 'string' && context.cwd !== '') info.cwd = context.cwd;
  if (typeof data.cwd === 'string' && data.cwd !== '') info.cwd = data.cwd;
  const type = r.type;
  if (type === 'user.message') {
    const text = nonEmptyString(data.content);
    if (text) info.signal = { kind: 'start' };
    return info;
  }
  if (type === 'assistant.message') {
    const toolRequests = Array.isArray(data.toolRequests) ? data.toolRequests : [];
    const text = nonEmptyString(data.content);
    if (toolRequests.length > 0) info.signal = { kind: 'activity' };
    else if (text) info.signal = { kind: 'complete', text: text.trim() };
    else if (nonEmptyString(data.reasoningText)) info.signal = { kind: 'activity' };
    return info;
  }
  if (type === 'tool.execution_complete' || type === 'tool.execution_start' || type === 'tool.execution_partial') {
    info.signal = { kind: 'activity' };
    return info;
  }
  if (type === 'session.error' || type === 'error') {
    const message =
      nonEmptyString(data.message) ??
      (data.error && typeof data.error === 'object'
        ? nonEmptyString((data.error as Record<string, unknown>).message)
        : undefined);
    info.signal = { kind: 'error', ...(message ? { message } : {}) };
    return info;
  }
  return info;
}

/** WorkBuddy 把真实提问包在 <user_query> 里，前面是引擎注入的上下文。 */
function userQueryText(text: string): string {
  const open = '<user_query>';
  const close = '</user_query>';
  const start = text.lastIndexOf(open);
  if (start < 0) return text.trim();
  const rest = text.slice(start + open.length);
  const end = rest.indexOf(close);
  return (end >= 0 ? rest.slice(0, end) : rest).trim();
}

/** 取 CodeBuddy / WorkBuddy 记录里 content 数组的文本。 */
function codeBuddyContentText(record: Record<string, unknown>, key: string): string {
  return contentText(record[key]);
}

/**
 * 解析 CodeBuddy / WorkBuddy 会话记录（<数据目录>/projects/<项目>/<会话>.jsonl 的一行）。
 * 两者引擎同源：type=message（role user/assistant）+ reasoning / function_call / function_call_result。
 *
 * @param record - JSON.parse 后的单行对象。
 * @returns 归一化信号与元信息；无关记录返回 null。
 */
export function parseCodeBuddyRecord(record: unknown): ExternalAgentRecordInfo | null {
  if (!record || typeof record !== 'object') return null;
  const r = record as Record<string, unknown>;
  const info: ExternalAgentRecordInfo = {};
  if (typeof r.sessionId === 'string' && r.sessionId !== '') info.sessionId = r.sessionId;
  if (typeof r.cwd === 'string' && r.cwd !== '') info.cwd = r.cwd;
  const type = r.type;
  if (type === 'message') {
    const role = r.role;
    const providerData =
      r.providerData && typeof r.providerData === 'object' ? (r.providerData as Record<string, unknown>) : undefined;
    if (providerData?.isMeta === true) return info;
    const text = codeBuddyContentText(r, 'content');
    if (role === 'user') {
      const query = userQueryText(text);
      if (query !== '') info.signal = { kind: 'start' };
      return info;
    }
    if (role === 'assistant') {
      if (text !== '') info.signal = { kind: 'complete', text };
      return info;
    }
    return info;
  }
  if (type === 'reasoning' || type === 'function_call' || type === 'function_call_result') {
    info.signal = { kind: 'activity' };
    return info;
  }
  if (type === 'ai-title' || type === 'session-meta' || type === 'file-history-snapshot') return info;
  return null;
}

/** 豆包工作一条 trajectory 记录的解析结果。 */
export function parseDoubaoWorkRecord(record: unknown): ExternalAgentRecordInfo | null {
  if (!record || typeof record !== 'object') return null;
  const r = record as Record<string, unknown>;
  const info: ExternalAgentRecordInfo = {};
  if (typeof r.cwd === 'string' && r.cwd !== '') info.cwd = r.cwd;
  if (typeof r.sessionId === 'string' && r.sessionId !== '') info.sessionId = r.sessionId;
  const role = r.role;
  if (role === 'user') {
    const text = contentText(r.content);
    if (text !== '') info.signal = { kind: 'start' };
    return info;
  }
  if (role === 'tool') {
    info.signal = { kind: 'activity' };
    return info;
  }
  if (role === 'assistant') {
    const toolCalls = Array.isArray(r.tool_calls) ? r.tool_calls : [];
    const text = contentText(r.content);
    if (toolCalls.length > 0) info.signal = { kind: 'activity' };
    else if (text !== '') info.signal = { kind: 'complete', text };
    return info;
  }
  return info;
}

/** tracker 内部的会话档位（idle = 无展示条目）。 */
type TrackedState = 'idle' | 'thinking' | 'working' | 'waiting' | 'success' | 'error';

/** 每会话的状态机记录。 */
interface TrackedSession {
  meta: ExternalAgentMeta;
  sessionId: string;
  state: TrackedState;
  /** 当前等待是否由无活动超时触发（活动恢复后要切回 working）。 */
  stalled: boolean;
  task: string | null;
  lastActivityAt: number;
  stateSince: number;
}

/** 状态机参数。 */
export interface ExternalAgentTrackerOptions {
  /** 进行中超过这么久没有新活动 → 视为等待 / 卡住（ms）。 */
  stallMs: number;
  /** 时间源；测试注入固定时钟。 */
  now?: () => number;
  /** 成功 / 出错终态保留时长（ms），到点自动清掉回空闲；默认 5s（与 DSH 会话终态一致）。 */
  terminalKeepMs?: number;
  /** 等待态保留时长（ms），超时无活动就清掉；默认 30 分钟。 */
  waitingKeepMs?: number;
}

const DEFAULT_TERMINAL_KEEP_MS = 5_000;
const DEFAULT_WAITING_KEEP_MS = 30 * 60_000;

/**
 * 外部会话状态机（纯逻辑，可单测）：
 * 把归一化信号折叠成每会话的工作状态与通知动作，负责去重（重复完成只通知一次、卡住只提醒一次）
 * 与超时（进行中无活动 → 等待；终态自动清理；等待超时清理）。
 */
export class ExternalAgentTracker {
  // 类字段一律 declare + 构造器赋值：带初始化器的类字段在 target es2020 下要被降级，
  // 降级产物会 import 未声明的 @oxc-project/runtime helper（宿主加载插件树时会失败）。
  declare private readonly sessions: Map<string, TrackedSession>;
  declare private stallMs: number;
  declare private readonly terminalKeepMs: number;
  declare private readonly waitingKeepMs: number;
  declare private readonly now: () => number;
  declare private seq: number;

  constructor(options: ExternalAgentTrackerOptions) {
    this.sessions = new Map();
    this.stallMs = options.stallMs;
    this.terminalKeepMs = options.terminalKeepMs ?? DEFAULT_TERMINAL_KEEP_MS;
    this.waitingKeepMs = options.waitingKeepMs ?? DEFAULT_WAITING_KEEP_MS;
    this.now = options.now ?? Date.now;
    this.seq = 0;
  }

  /** 配置里的卡住阈值改了就跟着改（下一拍 tick 生效）。 */
  setStallMs(ms: number): void {
    this.stallMs = ms;
  }

  /** 该键是否有会话在跟踪。 */
  has(key: string): boolean {
    return this.sessions.has(key);
  }

  /** 当前有展示条目的会话 id（停用 / 卸载时清状态用）。 */
  sessionIds(): string[] {
    return [...this.sessions.values()].filter((s) => s.state !== 'idle').map((s) => s.sessionId);
  }

  private nextSeq(): number {
    this.seq += 1;
    return this.seq;
  }

  private sessionIdOf(meta: ExternalAgentMeta): string {
    return `${EXTERNAL_AGENT_SESSION_PREFIX}${meta.source}:${meta.id || meta.key}`;
  }

  private ensure(meta: ExternalAgentMeta, now: number): TrackedSession {
    let session = this.sessions.get(meta.key);
    if (!session) {
      session = {
        meta: { ...meta },
        sessionId: this.sessionIdOf(meta),
        state: 'idle',
        stalled: false,
        task: null,
        lastActivityAt: now,
        stateSince: now,
      };
      this.sessions.set(meta.key, session);
      return session;
    }
    let changed = false;
    if (meta.id && meta.id !== session.meta.id) {
      session.meta = { ...session.meta, id: meta.id };
      session.sessionId = this.sessionIdOf(session.meta);
      changed = true;
    }
    if (meta.project && meta.project !== session.meta.project) {
      session.meta = { ...session.meta, project: meta.project };
      changed = true;
    }
    if (changed) this.sessions.set(meta.key, session);
    return session;
  }

  private taskText(session: TrackedSession): string {
    const label = externalAgentLabel(session.meta.source);
    return clipTaskText(session.meta.project ? `${label} · ${session.meta.project}` : label);
  }

  private setState(
    session: TrackedSession,
    state: TrackedState,
    now: number,
    task: string | null,
  ): ExternalAgentAction {
    session.state = state;
    session.stateSince = now;
    session.task = task;
    return {
      type: 'status',
      sessionId: session.sessionId,
      state: state === 'idle' ? null : state,
      task,
      seq: this.nextSeq(),
    };
  }

  /**
   * 吃进一条会话信号，返回要执行的动作。
   *
   * @param meta - 会话身份（文件路径 / 会话 id / 项目）。
   * @param signal - 归一化信号。
   * @param now - 当前时间（ms）。
   * @returns 工作状态写入与通知动作；重复的终态不重复通知。
   */
  ingest(meta: ExternalAgentMeta, signal: ExternalAgentSignal, now = this.now()): ExternalAgentAction[] {
    const session = this.ensure(meta, now);
    const actions: ExternalAgentAction[] = [];
    const task = this.taskText(session);

    if (signal.kind === 'start') {
      session.lastActivityAt = now;
      session.stalled = false;
      if (session.state !== 'thinking') actions.push(this.setState(session, 'thinking', now, task));
      return actions;
    }
    if (signal.kind === 'activity') {
      session.lastActivityAt = now;
      if (session.state !== 'working') {
        session.stalled = false;
        actions.push(this.setState(session, 'working', now, task));
      }
      return actions;
    }
    if (signal.kind === 'complete') {
      session.lastActivityAt = now;
      session.stalled = false;
      if (session.state !== 'success') {
        actions.push(this.setState(session, 'success', now, task));
        actions.push({
          type: 'notify',
          frame: {
            type: 'external/agent',
            source: session.meta.source,
            kind: 'completed',
            project: session.meta.project,
            ...(signal.text ? { text: signal.text } : {}),
          },
        });
      }
      return actions;
    }
    // error / aborted
    session.lastActivityAt = now;
    session.stalled = false;
    if (session.state !== 'error') {
      actions.push(this.setState(session, 'error', now, task));
      actions.push({
        type: 'notify',
        frame: {
          type: 'external/agent',
          source: session.meta.source,
          kind: 'error',
          project: session.meta.project,
          ...(signal.message ? { text: signal.message } : {}),
        },
      });
    }
    return actions;
  }

  /**
   * 文件有新内容、但没有解析出可识别的信号：只刷新活动时间；若此前是超时触发的等待态，
   * 说明任务又动起来了，切回 working。
   *
   * @param meta - 会话身份。
   * @param now - 当前时间（ms）。
   * @returns 状态动作（通常为空）。
   */
  touch(meta: ExternalAgentMeta, now = this.now()): ExternalAgentAction[] {
    const session = this.ensure(meta, now);
    session.lastActivityAt = now;
    if (session.state === 'waiting' && session.stalled) {
      session.stalled = false;
      return [this.setState(session, 'working', now, this.taskText(session))];
    }
    return [];
  }

  /**
   * 一拍巡检：进行中超过阈值 → 切等待并提醒一次；终态展示窗口到期 → 清掉；等待超时 → 清掉。
   *
   * @param now - 当前时间（ms）。
   * @returns 状态动作与通知动作。
   */
  tick(now = this.now()): ExternalAgentAction[] {
    const actions: ExternalAgentAction[] = [];
    for (const [key, session] of this.sessions) {
      if (session.state === 'success' || session.state === 'error') {
        if (now - session.stateSince >= this.terminalKeepMs) {
          actions.push({
            type: 'status',
            sessionId: session.sessionId,
            state: null,
            task: null,
            seq: this.nextSeq(),
          });
          session.state = 'idle';
          session.task = null;
          session.stateSince = now;
        }
        continue;
      }
      if (session.state === 'waiting') {
        if (now - session.stateSince >= this.waitingKeepMs) {
          actions.push({
            type: 'status',
            sessionId: session.sessionId,
            state: null,
            task: null,
            seq: this.nextSeq(),
          });
          this.sessions.delete(key);
        }
        continue;
      }
      if (
        (session.state === 'thinking' || session.state === 'working') &&
        !session.stalled &&
        now - session.lastActivityAt >= this.stallMs
      ) {
        session.stalled = true;
        const minutes = Math.max(1, Math.round((now - session.lastActivityAt) / 60_000));
        const task = clipTaskText(`${this.taskText(session)}（${minutes}分钟无动静）`);
        actions.push(this.setState(session, 'waiting', now, task));
        actions.push({
          type: 'notify',
          frame: {
            type: 'external/agent',
            source: session.meta.source,
            kind: 'waiting',
            project: session.meta.project,
            text: `已 ${minutes} 分钟没有新输出，可能在等你确认或已卡住`,
          },
        });
      }
    }
    return actions;
  }

  /**
   * 用历史信号重建一个会话的当前状态（插件启动 / 文件刚被发现时用）：
   * 只回放状态、不发任何历史通知；已经结束或早已超时的会话不出状态。
   *
   * @param meta - 会话身份。
   * @param signals - 文件尾部解析出的历史信号（按时间顺序）。
   * @param lastActivityAt - 该会话最后一次活动时间（文件 mtime，ms）。
   * @param now - 当前时间（ms）。
   * @returns 需要写入的工作状态动作（通常 0 或 1 条，不含通知）。
   */
  seed(
    meta: ExternalAgentMeta,
    signals: readonly ExternalAgentSignal[],
    lastActivityAt: number,
    now = this.now(),
  ): ExternalAgentAction[] {
    const session = this.ensure(meta, now);
    for (const signal of signals) this.ingest(meta, signal, now);
    const current = this.sessions.get(meta.key) ?? session;
    current.lastActivityAt = lastActivityAt;
    current.stateSince = now;
    if (current.state === 'success' || current.state === 'error' || current.state === 'idle') {
      current.state = 'idle';
      current.task = null;
      return [];
    }
    if ((current.state === 'thinking' || current.state === 'working') && now - lastActivityAt >= this.stallMs) {
      current.stalled = true;
      const minutes = Math.max(1, Math.round((now - lastActivityAt) / 60_000));
      const task = clipTaskText(`${this.taskText(current)}（${minutes}分钟无动静）`);
      return [this.setState(current, 'waiting', now, task)];
    }
    return [
      {
        type: 'status',
        sessionId: current.sessionId,
        state: current.state,
        task: current.task,
        seq: this.nextSeq(),
      },
    ];
  }

  /** 忘掉一个会话（文件被删 / 来源关闭）：仍有展示条目时返回清状态动作。 */
  forget(key: string): ExternalAgentAction[] {
    const session = this.sessions.get(key);
    if (!session) return [];
    this.sessions.delete(key);
    if (session.state === 'idle') return [];
    return [{ type: 'status', sessionId: session.sessionId, state: null, task: null, seq: this.nextSeq() }];
  }

  /** 清空全部会话（停用 / 卸载）：返回所有非空闲条目的清状态动作。 */
  reset(): ExternalAgentAction[] {
    const actions: ExternalAgentAction[] = [];
    for (const [key, session] of this.sessions) {
      if (session.state !== 'idle') {
        actions.push({ type: 'status', sessionId: session.sessionId, state: null, task: null, seq: this.nextSeq() });
      }
      this.sessions.delete(key);
    }
    return actions;
  }
}
