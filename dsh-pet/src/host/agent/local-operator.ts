/**
 * 独立模式的本地代操作执行器：截图 → 当前模型决策 → 本地键鼠执行 → 再截图，循环直到完成。
 *
 * 只服务没有 DSH 内置 CUA 的独立模式：依赖独立 AI 服务、附件服务与本地桌面控制（Windows）。
 * 敏感应用每步检查；进度只含动作类型 / 应用名 / 脱敏短语，输入文本不写日志与审计；
 * 取消信号每步检查，确认后才调用，任何一步失败都给出结构化结果而不伪造成功。
 * @module dsh-pet/src/host/agent/local-operator
 */
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm';
import type { PetImageRef, PetImageSink } from '../image-attachment.ts';
import type { FileLogger } from '../log-file.ts';
import { narrateOperation, type CuaTierName } from '../cua/narrate.ts';
import { PET_CALL_IDENTITY, PET_OBSERVE_PURPOSE } from '../llm-call.ts';
import { currentModel, modelLabel } from '../model-selection.ts';
import { isSensitiveDelegationApp } from './policy.ts';
import type { LocalDesktop, LocalDesktopAction } from './local-desktop.ts';

/** 单次本地代操作最多步数。 */
export const LOCAL_AGENT_MAX_STEPS = 12;

/** 单步模型调用超时（ms）。 */
export const LOCAL_AGENT_STEP_TIMEOUT_MS = 60_000;

/** 动作执行后等待界面稳定再截图的时长（ms）。 */
const ACTION_SETTLE_MS = 350;

/** 模型可见的本地动作（比本地控制多出 wait / done / fail）。 */
export type LocalModelAction =
  | LocalDesktopAction
  | { type: 'wait'; ms: number }
  | { type: 'done'; summary?: string }
  | { type: 'fail'; reason?: string };

/** 一步模型输出解析结果。 */
export type ParsedLocalAction = { ok: true; thought: string; action: LocalModelAction } | { ok: false; error: string };

/** 进度回调载荷（已脱敏，可直接写 sections.agent）。 */
export interface LocalAgentProgress {
  action: string;
  app: string;
  label: string;
  /** 动画档位名（与 CUA 叙事共用 events.cua 槽位）。 */
  tierName: CuaTierName;
}

/** 执行器每步需要宿主提供的回调。 */
export interface LocalAgentHooks {
  signal: AbortSignal;
  onProgress(progress: LocalAgentProgress): void;
  onSensitiveApp(app: string): void;
}

/** 本地执行结果。 */
export interface LocalAgentOutcome {
  result: 'done' | 'error' | 'cancelled';
  reason: string;
  app?: string;
}

/** 本地代操作不可用原因。 */
export type LocalUnavailableReason = 'platform' | 'model' | 'service' | 'controller' | '';

/** 本地代操作执行器。 */
export interface LocalAgentExecutor {
  available(): boolean;
  unavailableReason(): LocalUnavailableReason;
  /** 预检本地控制组件（编译 / 启动 / ping）；失败时给出可读原因，便于入口如实显示不可用。 */
  probe?(): Promise<{ ok: boolean; reason: string; message?: string }>;
  run(task: string, hooks: LocalAgentHooks): Promise<LocalAgentOutcome>;
}

/** 执行器依赖。 */
export interface LocalOperatorDeps {
  /** 独立 AI 服务（只用来判断是否已配置可用）。 */
  readonly ai: { isReady(): boolean };
  /** 本地桌面控制。 */
  readonly desktop: LocalDesktop;
  /** 附件服务：截图存临时引用后交给模型。 */
  readonly attachments: PetImageSink | undefined;
  /** 宿主上下文（llm / agentDefaultModel）。 */
  readonly ctx: {
    agentDefaultModel?: { currentSelection(): { provider: string; model: string } };
    llm?: { stream(options: Record<string, unknown>): AsyncIterable<unknown> };
  };
  readonly log: Pick<FileLogger, 'info' | 'warn'>;
  /** 步数上限（测试可缩短）。 */
  readonly maxSteps?: number;
  /** 单步超时（ms，测试可缩短）。 */
  readonly stepTimeoutMs?: number;
}

/** 截图尺寸：用于校验模型给出的坐标落在画面内。 */
export interface ScreenBounds {
  readonly width: number;
  readonly height: number;
}

/** 系统提示：只让模型输出一个 JSON 对象。 */
const AGENT_SYSTEM = [
  '你是桌面宠物内置的电脑操作助手，通过截图和键鼠控制 Windows 桌面帮用户完成任务。',
  '每一步只输出一个 JSON 对象，不要解释、不要 Markdown 代码块。格式：',
  '{"thought":"一句话想法","action":{...}}',
  '可用的 action：',
  '- {"type":"click","x":123,"y":456,"button":"left","count":1}  点击；count=2 双击，button 可为 right',
  '- {"type":"move","x":123,"y":456}  移动鼠标',
  '- {"type":"type","text":"要输入的文字"}  向当前焦点输入文本',
  '- {"type":"key","key":"enter","modifiers":["ctrl"]}  按单键或组合键（key 支持 a-z 0-9 enter esc tab space backspace delete up down left right f1-f12 等）',
  '- {"type":"scroll","x":123,"y":456,"deltaY":-3}  在 (x,y) 滚动，正数向上、负数向下，单位是格',
  '- {"type":"wait","ms":500}  等待一会儿',
  '- {"type":"done","summary":"完成说明"}  任务完成',
  '- {"type":"fail","reason":"原因"}  做不了或遇到风险操作',
  '坐标是截图像素坐标：左上角 (0,0)，x 向右、y 向下。每次只做一个动作，执行后你会看到新的截图。',
  '规则：根据最新截图判断上一步是否生效；有弹窗遮挡时先处理弹窗；不要操作密码管理器、银行、支付类应用；',
  '如果上一步执行后截图没有变化，不要原样重复同一个动作：换一种做法，或在确认已完成/无法完成时调用 done / fail。',
  '遇到登录、支付、删除重要数据等风险操作直接 fail；任务完成立即 done。',
].join('\n');

/** 有限数且为整数坐标。 */
function coordOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value) : null;
}

/**
 * 解析模型一步输出为动作；输出非法或坐标越界返回错误说明（调用方把它回喂给模型重试）。
 *
 * @param text - 模型原始输出。
 * @param bounds - 截图尺寸；提供时校验坐标落在画面内。
 * @returns 解析结果。
 */
export function parseLocalAction(text: string, bounds?: ScreenBounds): ParsedLocalAction {
  const trimmed = text.trim();
  if (trimmed === '') return { ok: false, error: '输出为空' };
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let raw: unknown;
  try {
    raw = JSON.parse(unfenced);
  } catch {
    const start = unfenced.indexOf('{');
    const end = unfenced.lastIndexOf('}');
    if (start < 0 || end <= start) return { ok: false, error: '输出不是合法 JSON' };
    try {
      raw = JSON.parse(unfenced.slice(start, end + 1));
    } catch {
      return { ok: false, error: '输出不是合法 JSON' };
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, error: '输出必须是 JSON 对象' };
  const root = raw as Record<string, unknown>;
  const thought = typeof root.thought === 'string' ? root.thought.trim().slice(0, 200) : '';
  const a = root.action;
  if (!a || typeof a !== 'object' || Array.isArray(a)) return { ok: false, error: '缺少 action 对象' };
  const action = a as Record<string, unknown>;
  const type = typeof action.type === 'string' ? action.type : '';
  const inBounds = (x: number, y: number): boolean =>
    bounds === undefined || (x >= 0 && y >= 0 && x < bounds.width && y < bounds.height);

  if (type === 'click' || type === 'move') {
    const x = coordOf(action.x);
    const y = coordOf(action.y);
    if (x === null || y === null) return { ok: false, error: `${type} 需要数字 x 与 y` };
    if (!inBounds(x, y)) return { ok: false, error: `坐标 (${x},${y}) 超出截图范围` };
    if (type === 'move') return { ok: true, thought, action: { type: 'move', x, y } };
    const button = action.button === 'right' ? 'right' : 'left';
    const count = action.count === 2 ? 2 : 1;
    return { ok: true, thought, action: { type: 'click', x, y, button, count } };
  }
  if (type === 'type') {
    if (typeof action.text !== 'string') return { ok: false, error: 'type 需要字符串 text' };
    const content = action.text.replace(/\r\n?/g, '\n');
    if (content === '') return { ok: false, error: 'type.text 不能为空' };
    if ([...content].length > 1000) return { ok: false, error: 'type.text 过长（最多 1000 字）' };
    return { ok: true, thought, action: { type: 'type', text: content } };
  }
  if (type === 'key') {
    const key = typeof action.key === 'string' ? action.key.trim().toLowerCase() : '';
    if (!/^[a-z0-9_-]{1,16}$/.test(key)) return { ok: false, error: 'key 必须是单个键名（如 enter / a / f5）' };
    const rawMods = Array.isArray(action.modifiers) ? action.modifiers : [];
    const modifiers: string[] = [];
    for (const m of rawMods) {
      if (typeof m !== 'string' || !/^[a-z0-9]{1,12}$/i.test(m)) return { ok: false, error: 'modifiers 非法' };
      modifiers.push(m.toLowerCase());
    }
    if (modifiers.length > 3) return { ok: false, error: 'modifiers 最多 3 个' };
    return { ok: true, thought, action: { type: 'key', key, modifiers } };
  }
  if (type === 'scroll') {
    const deltaY = coordOf(action.deltaY);
    if (deltaY === null || deltaY === 0 || Math.abs(deltaY) > 20) {
      return { ok: false, error: 'scroll 需要非零 deltaY（单位格，绝对值 ≤ 20）' };
    }
    const hasPos = action.x !== undefined || action.y !== undefined;
    let x: number | undefined;
    let y: number | undefined;
    if (hasPos) {
      const px = coordOf(action.x);
      const py = coordOf(action.y);
      if (px === null || py === null) return { ok: false, error: 'scroll 的 x 与 y 必须同时提供且为数字' };
      if (!inBounds(px, py)) return { ok: false, error: `坐标 (${px},${py}) 超出截图范围` };
      x = px;
      y = py;
    }
    return {
      ok: true,
      thought,
      action: { type: 'scroll', deltaY, ...(x === undefined || y === undefined ? {} : { x, y }) },
    };
  }
  if (type === 'wait') {
    const ms = coordOf(action.ms);
    if (ms === null || ms < 0 || ms > 5000) return { ok: false, error: 'wait.ms 需在 0..5000 之间' };
    return { ok: true, thought, action: { type: 'wait', ms } };
  }
  if (type === 'done') {
    const summary = typeof action.summary === 'string' ? [...action.summary.trim()].slice(0, 120).join('') : undefined;
    return { ok: true, thought, action: { type: 'done', ...(summary === undefined ? {} : { summary }) } };
  }
  if (type === 'fail') {
    const reason = typeof action.reason === 'string' ? [...action.reason.trim()].slice(0, 120).join('') : undefined;
    return { ok: true, thought, action: { type: 'fail', ...(reason === undefined ? {} : { reason }) } };
  }
  return { ok: false, error: `未知 action.type：${type || '(空)'}` };
}

/** 动作对应的 CUA 叙事方法名（复用敏感名单脱敏与短语表）。 */
function methodOf(action: LocalModelAction): string {
  switch (action.type) {
    case 'click':
      return 'click';
    case 'move':
      return 'mouseMove';
    case 'scroll':
      return 'scroll';
    case 'type':
      return 'typeText';
    case 'key':
      return 'pressKey';
    case 'wait':
      return 'wait';
    case 'done':
    case 'fail':
      return 'getState';
  }
}

/** 动作对应的叙事输入（文本只取长度，不落任何日志）。 */
function inputOf(action: LocalModelAction): unknown {
  if (action.type === 'type') return { type: 'text', text: action.text };
  if (action.type === 'key') return { type: 'key', key: action.key, modifiers: action.modifiers ?? [] };
  return undefined;
}

/** 把一步动作压成模型下一轮可读的简短记录（不写日志与审计）。 */
function historyLine(action: LocalModelAction, thought: string, result: string): string {
  let summary: string;
  switch (action.type) {
    case 'type':
      summary = `type(${action.text.slice(0, 80)})`;
      break;
    default:
      summary = JSON.stringify(action).slice(0, 160);
  }
  return `- thought: ${thought.slice(0, 100) || '(无)'} | action: ${summary} | result: ${result}`;
}

/** 可被取消信号中断的等待。 */
function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 造本地代操作执行器。
 *
 * @param deps - 独立 AI、本地桌面控制、附件服务与宿主上下文。
 * @returns 执行器（available 明确反映当前是否具备全部条件）。
 */
export function createLocalOperator(deps: LocalOperatorDeps): LocalAgentExecutor {
  const { ai, desktop, attachments, ctx, log } = deps;
  const maxSteps = deps.maxSteps ?? LOCAL_AGENT_MAX_STEPS;
  const stepTimeoutMs = deps.stepTimeoutMs ?? LOCAL_AGENT_STEP_TIMEOUT_MS;

  const hasLlm = typeof ctx.llm?.stream === 'function';
  const hasSink = typeof attachments?.saveImages === 'function';
  /** 最近一次控制器预检是否失败：失败后 /state 立即如实报不可用，下一次 request 会再探一次。 */
  let controllerFailed = false;

  const unavailableReason = (): LocalUnavailableReason => {
    if (!desktop.supported) return 'platform';
    if (!hasLlm || !hasSink) return 'service';
    if (!ai.isReady()) return 'model';
    if (controllerFailed) return 'controller';
    return '';
  };

  /** 预检桌面控制器：不依赖平台就绪则视为通过（单元测试里的假桌面没有 probe）。 */
  async function probe(): Promise<{ ok: boolean; reason: string; message?: string }> {
    if (!desktop.supported) return { ok: false, reason: 'platform' };
    if (!hasLlm || !hasSink) return { ok: false, reason: 'service' };
    if (!ai.isReady()) return { ok: false, reason: 'model' };
    if (typeof desktop.probe !== 'function') {
      controllerFailed = false;
      return { ok: true, reason: '' };
    }
    try {
      await desktop.probe();
      controllerFailed = false;
      return { ok: true, reason: '' };
    } catch (e) {
      controllerFailed = true;
      const message = e instanceof Error ? e.message : String(e);
      log.warn(`[dsh-pet] 本地桌面控制预检失败：${message}`);
      return { ok: false, reason: 'controller', message };
    }
  }

  async function askModel(input: {
    task: string;
    history: string[];
    step: number;
    app: string;
    image: PetImageRef;
    bounds: ScreenBounds;
    signal: AbortSignal;
  }): Promise<{ ok: true; text: string } | { ok: false; reason: string }> {
    const llm = ctx.llm;
    if (!llm || typeof llm.stream !== 'function') return { ok: false, reason: 'no-llm' };
    const sel = currentModel(ctx);
    if (sel === undefined) return { ok: false, reason: 'no-model' };
    const historyText = input.history.length === 0 ? '（还没有执行过动作）' : input.history.join('\n');
    const prompt = [
      `任务：${input.task}`,
      `当前前台应用：${input.app || '未知'}`,
      `截图尺寸：${input.bounds.width}x${input.bounds.height} 像素`,
      `进度：第 ${input.step}/${maxSteps} 步`,
      '之前的动作：',
      historyText,
      '请查看最新截图，输出下一步的一个 JSON 对象。',
    ].join('\n');
    const signal = AbortSignal.any([input.signal, AbortSignal.timeout(stepTimeoutMs)]);
    const options = {
      provider: sel.provider,
      model: sel.model,
      sessionId: PET_CALL_IDENTITY,
      purpose: PET_OBSERVE_PURPOSE,
      system: AGENT_SYSTEM,
      messages: [
        createUserMessage({
          content: [
            { type: 'text', text: prompt },
            { type: 'image', attachment: input.image },
          ] as unknown as Parameters<typeof createUserMessage>[0]['content'],
          source: { kind: 'user' },
        }),
      ],
      temperature: 0.2,
      signal,
    };
    const assembler = new BlockAssembler();
    try {
      for await (const chunk of llm.stream(options)) {
        assembler.push(chunk as Parameters<BlockAssembler['push']>[0]);
        if (input.signal.aborted) return { ok: false, reason: 'cancelled' };
      }
    } catch (e) {
      if (input.signal.aborted) return { ok: false, reason: 'cancelled' };
      const message = e instanceof Error ? e.message : String(e);
      log.warn(`[dsh-pet] 本地代操作模型调用失败：${message}`);
      return { ok: false, reason: /timeout|abort/i.test(message) ? 'model-timeout' : 'model-error' };
    }
    const text = assembler
      .blocks()
      .filter((b) => b.type === 'text')
      .map((b) => ('text' in b ? (b as { text: string }).text : ''))
      .join('')
      .trim();
    if (text === '') {
      log.warn(`[dsh-pet] 本地代操作模型无输出（${modelLabel(sel)}）`);
      return { ok: false, reason: 'model-empty' };
    }
    return { ok: true, text };
  }

  return {
    available(): boolean {
      return unavailableReason() === '';
    },
    unavailableReason,
    probe,
    async run(task, hooks): Promise<LocalAgentOutcome> {
      const base = unavailableReason();
      if (base !== '' && base !== 'controller') {
        return { result: 'error', reason: `local-${base}` };
      }
      if (attachments === undefined) return { result: 'error', reason: 'local-service' };
      const probed = await probe();
      if (!probed.ok) {
        return { result: 'error', reason: `local-${probed.reason}` };
      }
      const history: string[] = [];
      let app = '';
      let invalidSteps = 0;
      let staleSteps = 0;
      /** 上一帧截图（base64）与上一动作签名：用于识别「画面没变还反复点同一处」的空转。 */
      let previousShot = '';
      let lastActionSig = '';
      let repeatedNoChange = 0;
      for (let step = 1; step <= maxSteps; step += 1) {
        if (hooks.signal.aborted) return { result: 'cancelled', reason: 'user', ...(app ? { app } : {}) };
        try {
          app = await desktop.foregroundApp();
        } catch {
          app = '';
        }
        // 读不到前台应用时无法确认安全（可能正停在密码管理器上），按不可验证中止，不截屏不执行。
        if (app === '') {
          log.warn('[dsh-pet] 本地代操作无法确认前台应用，已中止');
          return { result: 'error', reason: 'foreground-unavailable' };
        }
        if (isSensitiveDelegationApp(app)) {
          hooks.onSensitiveApp(app);
          return { result: 'error', reason: 'sensitive-app', app };
        }
        let shot;
        try {
          shot = await desktop.capture();
        } catch (e) {
          log.warn(`[dsh-pet] 本地代操作截屏失败：${e instanceof Error ? e.message : String(e)}`);
          return { result: 'error', reason: 'capture-failed', ...(app ? { app } : {}) };
        }
        let image: PetImageRef | undefined;
        try {
          const bytes = Buffer.from(shot.base64, 'base64');
          const saved = await attachments.saveImages([{ data: new Uint8Array(bytes), mediaType: 'image/jpeg' }]);
          image = saved[0];
        } catch (e) {
          log.warn(`[dsh-pet] 本地代操作保存截图失败：${e instanceof Error ? e.message : String(e)}`);
          return { result: 'error', reason: 'attachment-failed', ...(app ? { app } : {}) };
        }
        if (image === undefined) return { result: 'error', reason: 'attachment-failed', ...(app ? { app } : {}) };
        const screenUnchanged = previousShot !== '' && shot.base64 === previousShot;
        previousShot = shot.base64;

        const answer = await askModel({
          task,
          history,
          step,
          app,
          image,
          bounds: { width: shot.width, height: shot.height },
          signal: hooks.signal,
        });
        if (!answer.ok) {
          if (answer.reason === 'cancelled') return { result: 'cancelled', reason: 'user', ...(app ? { app } : {}) };
          return { result: 'error', reason: answer.reason, ...(app ? { app } : {}) };
        }
        const parsed = parseLocalAction(answer.text, { width: shot.width, height: shot.height });
        if (!parsed.ok) {
          invalidSteps += 1;
          history.push(`- 上一步输出不合法（${parsed.error}），请只输出一个符合格式的 JSON 对象`);
          if (invalidSteps >= 3) return { result: 'error', reason: 'model-invalid', ...(app ? { app } : {}) };
          continue;
        }
        const { thought, action } = parsed;
        if (action.type === 'done') {
          log.info(`[dsh-pet] 本地代操作完成 steps=${step}`);
          return { result: 'done', reason: 'completed', ...(app ? { app } : {}) };
        }
        if (action.type === 'fail') {
          log.info('[dsh-pet] 本地代操作中止 reason=task-failed');
          return { result: 'error', reason: 'task-failed', ...(app ? { app } : {}) };
        }
        if (hooks.signal.aborted) return { result: 'cancelled', reason: 'user', ...(app ? { app } : {}) };
        if (action.type !== 'wait') {
          const signature = JSON.stringify(action);
          if (signature === lastActionSig && screenUnchanged) {
            repeatedNoChange += 1;
            if (repeatedNoChange >= 2) {
              log.info(`[dsh-pet] 本地代操作无进展：连续重复同一动作且画面未变化 steps=${step}`);
              return { result: 'error', reason: 'no-progress', ...(app ? { app } : {}) };
            }
            history.push(`- 上一步（${action.type}）执行后画面没有变化；请不要原样重复，换一种做法或调用 done / fail`);
          } else {
            repeatedNoChange = 0;
          }
          lastActionSig = signature;
        }
        const method = methodOf(action);
        // 观察到决定执行之间前台可能已经切换：动作前再验一次，变化或读不到就放弃这一步并回到新截图。
        if (action.type !== 'wait') {
          let currentApp = '';
          try {
            currentApp = await desktop.foregroundApp();
          } catch {
            /* 读不到前台：保持空串，下面按不可验证中止 */
          }
          if (currentApp === '') {
            log.warn('[dsh-pet] 本地代操作动作前无法确认前台应用，已中止');
            return { result: 'error', reason: 'foreground-unavailable', ...(app ? { app } : {}) };
          }
          if (isSensitiveDelegationApp(currentApp)) {
            hooks.onSensitiveApp(currentApp);
            return { result: 'error', reason: 'sensitive-app', app: currentApp };
          }
          if (currentApp !== app) {
            staleSteps += 1;
            history.push(`- 观察后前台应用已从 ${app} 变为 ${currentApp}，已放弃上一步动作，请基于最新截图重新判断`);
            if (staleSteps >= 3) return { result: 'error', reason: 'focus-changed', ...(app ? { app } : {}) };
            continue;
          }
        }
        const narrated =
          action.type === 'wait'
            ? { text: '想一下', tierName: 'wait' as const }
            : narrateOperation(method, inputOf(action), app);
        hooks.onProgress({ action: method, app, label: narrated.text, tierName: narrated.tierName });
        try {
          if (action.type === 'wait') {
            await waitAbortable(action.ms, hooks.signal);
            history.push(historyLine(action, thought, 'ok'));
          } else {
            await desktop.execute(action);
            staleSteps = 0;
            history.push(historyLine(action, thought, 'ok'));
          }
        } catch (e) {
          const message = e instanceof Error ? e.message : String(e);
          log.warn(`[dsh-pet] 本地代操作执行失败 action=${method}：${message}`);
          history.push(historyLine(action, thought, `失败：${message.slice(0, 80)}`));
          // 提权窗口 / UIPI 拦截：后续动作大概率同样失败，直接给出可读原因并中止。
          if (/access is denied|access denied|拒绝访问|权限不足|0x80070005|uipi/i.test(message)) {
            return { result: 'error', reason: 'input-blocked', ...(app ? { app } : {}) };
          }
        }
        if (hooks.signal.aborted) return { result: 'cancelled', reason: 'user', ...(app ? { app } : {}) };
        await waitAbortable(ACTION_SETTLE_MS, hooks.signal);
      }
      log.info(`[dsh-pet] 本地代操作达到步数上限 maxSteps=${maxSteps}`);
      return { result: 'error', reason: 'max-steps', ...(app ? { app } : {}) };
    },
  };
}
