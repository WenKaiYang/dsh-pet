/**
 * 桌面观察的视觉理解：把一张截图交给现有 `ctx.llm` 视觉模型，输出结构化场景判断。
 *
 * 不做截屏与附件落盘（由路由层复用现有附件管线）；失败 / 超时 / 模型不支持图片 / 输出非法
 * 一律返回结构化失败，由调用方回落纯规则结果，绝不编造新场景。
 * 隐私约定：图片只作为本次请求的 image block 发送，不落用户目录；日志不记录图片内容。
 * @module dsh-pet/src/host/observe/vision
 */
import { BlockAssembler, createUserMessage } from '@deepseek-ai/dsh-llm';
import { PET_CALL_IDENTITY, PET_OBSERVE_PURPOSE } from '../llm-call.ts';
import { currentModel, modelLabel } from '../model-selection.ts';
import type { PetImageRef } from '../image-attachment.ts';
import type { ObserveConfig } from '../../shared/types.ts';

/** 视觉模型允许输出的场景取值（其余视为非法输出）。 */
export const VISION_SCENES = ['coding', 'meeting', 'gaming', 'reading', 'idle', 'other'] as const;

/** 一次视觉理解的结论。 */
export interface VisionAnalysis {
  /** 场景：模型输出限定在 VISION_SCENES；规则回落时是规则场景（focus / meeting / …）。 */
  readonly scene: string;
  /** 一句话活动描述（可为空）。 */
  readonly activity: string;
  /** 是否建议提醒。 */
  readonly suggest: boolean;
  /** 给用户的气泡回复（一句中文）。 */
  readonly message: string;
}

/** 视觉模型调用结论。 */
export type ScreenAnalysis =
  | { readonly source: 'vision'; readonly result: VisionAnalysis; readonly model: string }
  | { readonly source: 'rules'; readonly result: VisionAnalysis; readonly reason: string; readonly model?: string };

/** 频率闸门限制。 */
export interface VisionLimits {
  readonly maxPerHour: number;
  readonly intervalMinutes: number;
}

/** 频率闸门：滚动 1 小时上限 + 周期分析最小间隔。 */
export interface VisionGate {
  /** 本次分析是否放行；kind=periodic 额外受 intervalMinutes 最小间隔约束。 */
  tryAcquire(limits: VisionLimits, kind: 'manual' | 'periodic'): boolean;
}

/**
 * 造频率闸门（测试可注入时钟）。
 *
 * @param opts.now - 时钟注入；缺省 Date.now。
 * @returns 闸门实例。
 */
export function createVisionGate(opts: { now?: () => number } = {}): VisionGate {
  const now = opts.now ?? Date.now;
  const hits: number[] = [];
  let lastPeriodic = -Infinity;
  return {
    tryAcquire(limits, kind): boolean {
      const t = now();
      while (hits.length > 0 && t - hits[0]! >= 3_600_000) hits.shift();
      if (hits.length >= limits.maxPerHour) return false;
      if (kind === 'periodic' && t - lastPeriodic < limits.intervalMinutes * 60_000) return false;
      hits.push(t);
      if (kind === 'periodic') lastPeriodic = t;
      return true;
    },
  };
}

/** 系统提示：只让模型输出固定结构的 JSON。 */
const VISION_SYSTEM = [
  '你是桌面宠物观察助手。看一张当前屏幕截图，只输出一个 JSON 对象，不要解释、不要 Markdown 代码块。',
  'JSON 字段：',
  '- scene：只能是 coding / meeting / gaming / reading / idle / other 之一',
  '- activity：不超过 40 字的中文，描述屏幕上的活动',
  '- suggest：布尔值，是否值得提醒用户休息或注意',
  '- message：不超过 60 字的中文，一句适合桌宠气泡说的话',
  '看不清或无法判断时返回 scene="other"、activity=""、suggest=false、message="看不太清楚呢"。',
].join('\n');

/** 从模型输出里提取 JSON 对象并校验结构；非法返回 null。 */
export function parseVisionAnalysis(text: string): VisionAnalysis | null {
  const trimmed = text.trim();
  if (trimmed === '') return null;
  // 去掉可能的 ```json 围栏：只在首尾有围栏时剥
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  let raw: unknown;
  try {
    raw = JSON.parse(unfenced);
  } catch {
    // 兜底从第一个 { 到最后一个 } 截一段再试一次
    const start = unfenced.indexOf('{');
    const end = unfenced.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    try {
      raw = JSON.parse(unfenced.slice(start, end + 1));
    } catch {
      return null;
    }
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.scene !== 'string' || !(VISION_SCENES as readonly string[]).includes(o.scene)) return null;
  if (typeof o.suggest !== 'boolean') return null;
  const activity = typeof o.activity === 'string' ? [...o.activity.trim()].slice(0, 200).join('') : '';
  const message = typeof o.message === 'string' ? [...o.message.trim()].slice(0, 200).join('') : '';
  if (message === '') return null;
  return { scene: o.scene, activity, suggest: o.suggest, message };
}

/** 规则回落时的气泡文案（按观察规则场景）。 */
export function fallbackVisionAnalysis(ruleScene: string): VisionAnalysis {
  const message =
    ruleScene === 'focus'
      ? '看起来在专注工作呢'
      : ruleScene === 'meeting'
        ? '看起来在开会呢'
        : ruleScene === 'distraction'
          ? '看起来在摸鱼哦'
          : ruleScene === 'away'
            ? '好像没人在电脑前呢'
            : '看起来在忙别的呢';
  const scene = ruleScene === '' ? 'idle' : ruleScene;
  return { scene, activity: '', suggest: false, message };
}

/** 视觉理解所需的宿主上下文。 */
export interface VisionHost {
  readonly agentDefaultModel?: { currentSelection(): { provider: string; model: string } };
  readonly llm?: { stream(options: Record<string, unknown>): AsyncIterable<unknown> };
}

/**
 * 调一次视觉模型分析截图。
 *
 * @param input.ctx - 宿主上下文（llm / agentDefaultModel）。
 * @param input.image - 已落盘的附件引用。
 * @param input.timeoutMs - 单次超时（ms）。
 * @param input.ruleScene - 超时 / 失败时用于回落文案的规则场景。
 * @returns 视觉结论或规则回落结论（永不抛出）。
 */
export async function analyzeScreenshot(input: {
  ctx: VisionHost;
  image: PetImageRef;
  timeoutMs: number;
  ruleScene: string;
}): Promise<ScreenAnalysis> {
  const { ctx, image, timeoutMs, ruleScene } = input;
  const fallback = (reason: string, model?: string): ScreenAnalysis => ({
    source: 'rules',
    result: fallbackVisionAnalysis(ruleScene),
    reason,
    ...(model === undefined ? {} : { model }),
  });
  const sel = currentModel(ctx as { agentDefaultModel?: { currentSelection(): { provider: string; model: string } } });
  if (sel === undefined) return fallback('no-model');
  const model = modelLabel(sel);
  const llm = ctx.llm;
  if (!llm || typeof llm.stream !== 'function') return fallback('no-llm', model);

  const options = {
    provider: sel.provider,
    model: sel.model,
    sessionId: PET_CALL_IDENTITY,
    purpose: PET_OBSERVE_PURPOSE,
    system: VISION_SYSTEM,
    messages: [
      createUserMessage({
        content: [
          { type: 'text', text: '看一下当前屏幕，按约定返回 JSON。' },
          { type: 'image', attachment: image },
        ] as unknown as Parameters<typeof createUserMessage>[0]['content'],
        source: { kind: 'user' },
      }),
    ],
    temperature: 0.2,
    signal: AbortSignal.timeout(timeoutMs),
  };
  const assembler = new BlockAssembler();
  try {
    for await (const chunk of llm.stream(options)) {
      assembler.push(chunk as Parameters<BlockAssembler['push']>[0]);
    }
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    const reason = /abort|timeout/i.test(message) ? 'timeout' : 'error';
    return fallback(reason, model);
  }
  const text = assembler
    .blocks()
    .filter((b) => b.type === 'text')
    .map((b) => ('text' in b ? (b as { text: string }).text : ''))
    .join('');
  const parsed = parseVisionAnalysis(text);
  if (parsed === null) return fallback('invalid', model);
  return { source: 'vision', result: parsed, model };
}

/** 观察视觉理解的调用入口（路由层使用）。 */
export interface ObserveVision {
  /** 校验屏幕信号开关与频率闸门；通过才允许截屏保存并调用模型。 */
  claim(kind: 'manual' | 'periodic'): { ok: true; cfg: ObserveConfig } | { ok: false; reason: string; message: string };
  /** 分析已落盘的截图；失败回落规则结果。 */
  analyze(ref: PetImageRef, cfg: ObserveConfig, ruleScene: string): Promise<ScreenAnalysis>;
}

/**
 * 造观察视觉服务。
 *
 * @param deps - 配置读取、宿主上下文与时钟注入。
 * @returns 视觉服务实例。
 */
export function createObserveVision(deps: {
  ctx: VisionHost;
  observeConfig: () => ObserveConfig;
  now?: () => number;
}): ObserveVision {
  const gate = createVisionGate(deps.now === undefined ? {} : { now: deps.now });
  return {
    claim(kind): { ok: true; cfg: ObserveConfig } | { ok: false; reason: string; message: string } {
      const cfg = deps.observeConfig();
      if (!cfg.signals.screen) {
        return { ok: false, reason: 'unsupported', message: '未开启视觉理解（observe.signals.screen=false）' };
      }
      if (!gate.tryAcquire(cfg.vision, kind)) {
        return { ok: false, reason: 'bad-request', message: '视觉理解频率已达上限，稍后再试' };
      }
      return { ok: true, cfg };
    },
    analyze(ref, cfg, ruleScene): Promise<ScreenAnalysis> {
      return analyzeScreenshot({ ctx: deps.ctx, image: ref, timeoutMs: cfg.vision.timeoutMs, ruleScene });
    },
  };
}
