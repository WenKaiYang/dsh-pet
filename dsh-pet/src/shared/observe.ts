/**
 * 桌面观察配置的共享默认值与浅合并：宿主规范化、设置页初始值与回读都用这一份。
 *
 * 不校验合法性（严格校验在 host/observe/config.ts），只做「缺失字段补默认」的显示级合并。
 * 默认值必须与 assets/config.jsonc 的 observe 段一致（由宿主测试直接比对）。
 * @module dsh-pet/src/shared/observe
 */
import type { ObserveConfig } from './types.ts';

/** 内置默认值（与 assets/config.jsonc 的 observe 段同形同值）。 */
export const OBSERVE_DEFAULTS: ObserveConfig = {
  enabled: false,
  pollMs: 1500,
  signals: { window: true, idle: true, screen: false },
  quietHours: ['23:00', '08:00'],
  excludeApps: ['1Password', 'KeePassXC', 'Bitwarden', 'Windows Security', 'BitLocker'],
  rules: {
    breakReminder: { enabled: true, focusMinutes: 50, cooldownMinutes: 50 },
    lateNight: { enabled: true, after: '23:30', cooldownMinutes: 240 },
    distraction: { enabled: false, apps: [], cooldownMinutes: 30 },
    meetingSilent: { enabled: true, apps: ['teams', 'zoom', 'wemeetapp', 'feishu', 'lark', 'dingtalk'] },
    backFromAway: { enabled: true, awaySeconds: 600 },
  },
  speak: true,
  vision: { timeoutMs: 20_000, intervalMinutes: 5, maxPerHour: 6 },
};

/** 复制一份默认值（嵌套对象全新副本，调用方随便改）。 */
export function cloneObserveDefaults(): ObserveConfig {
  return {
    ...OBSERVE_DEFAULTS,
    signals: { ...OBSERVE_DEFAULTS.signals },
    vision: { ...OBSERVE_DEFAULTS.vision },
    quietHours: [...OBSERVE_DEFAULTS.quietHours] as [string, string],
    excludeApps: [...OBSERVE_DEFAULTS.excludeApps],
    rules: {
      breakReminder: { ...OBSERVE_DEFAULTS.rules.breakReminder },
      lateNight: { ...OBSERVE_DEFAULTS.rules.lateNight },
      distraction: { ...OBSERVE_DEFAULTS.rules.distraction, apps: [...OBSERVE_DEFAULTS.rules.distraction.apps] },
      meetingSilent: { ...OBSERVE_DEFAULTS.rules.meetingSilent, apps: [...OBSERVE_DEFAULTS.rules.meetingSilent.apps] },
      backFromAway: { ...OBSERVE_DEFAULTS.rules.backFromAway },
    },
  };
}

/**
 * 显示级浅合并：把可能缺字段的成品值补齐成完整 ObserveConfig（不校验类型）。
 *
 * @param raw - 成品配置里的 observe 值。
 * @returns 完整配置；raw 不是对象时返回默认值副本。
 */
export function mergeObserveDefaults(raw: unknown): ObserveConfig {
  const base = cloneObserveDefaults();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base;
  const r = raw as Partial<ObserveConfig>;
  const rules = (r.rules ?? {}) as Partial<ObserveConfig['rules']>;
  return {
    enabled: typeof r.enabled === 'boolean' ? r.enabled : base.enabled,
    pollMs: typeof r.pollMs === 'number' && Number.isFinite(r.pollMs) ? r.pollMs : base.pollMs,
    signals: { ...base.signals, ...(r.signals ?? {}) },
    quietHours:
      Array.isArray(r.quietHours) && r.quietHours.length === 2 ? [r.quietHours[0], r.quietHours[1]] : base.quietHours,
    excludeApps: Array.isArray(r.excludeApps)
      ? r.excludeApps.filter((x): x is string => typeof x === 'string')
      : base.excludeApps,
    rules: {
      breakReminder: { ...base.rules.breakReminder, ...(rules.breakReminder ?? {}) },
      lateNight: { ...base.rules.lateNight, ...(rules.lateNight ?? {}) },
      distraction: {
        ...base.rules.distraction,
        ...(rules.distraction ?? {}),
        apps: Array.isArray(rules.distraction?.apps)
          ? rules.distraction.apps.filter((x): x is string => typeof x === 'string')
          : base.rules.distraction.apps,
      },
      meetingSilent: {
        ...base.rules.meetingSilent,
        ...(rules.meetingSilent ?? {}),
        apps: Array.isArray(rules.meetingSilent?.apps)
          ? rules.meetingSilent.apps.filter((x): x is string => typeof x === 'string')
          : base.rules.meetingSilent.apps,
      },
      backFromAway: { ...base.rules.backFromAway, ...(rules.backFromAway ?? {}) },
    },
    speak: typeof r.speak === 'boolean' ? r.speak : base.speak,
    vision: {
      timeoutMs:
        typeof r.vision?.timeoutMs === 'number' && Number.isFinite(r.vision.timeoutMs) && r.vision.timeoutMs > 0
          ? r.vision.timeoutMs
          : base.vision.timeoutMs,
      intervalMinutes:
        typeof r.vision?.intervalMinutes === 'number' &&
        Number.isFinite(r.vision.intervalMinutes) &&
        r.vision.intervalMinutes > 0
          ? r.vision.intervalMinutes
          : base.vision.intervalMinutes,
      maxPerHour:
        typeof r.vision?.maxPerHour === 'number' && Number.isFinite(r.vision.maxPerHour) && r.vision.maxPerHour > 0
          ? r.vision.maxPerHour
          : base.vision.maxPerHour,
    },
  };
}

/** 宿主写入 `/state` 的 `sections.observe` 快照形状（客户端只读消费）。 */
export interface ObserveStateView {
  /** 总开关（来自配置）。 */
  readonly enabled: boolean;
  /** 已启用且最近有 helper 信号上报。 */
  readonly active: boolean;
  /** 当前场景。 */
  readonly scene: string;
  /** 当前场景开始时刻（ms）。 */
  readonly since: number;
  /** 采集信号开关。 */
  readonly signals: { readonly window: boolean; readonly idle: boolean; readonly screen: boolean };
  /** 视觉理解周期配置（仅 intervalMinutes；上限由宿主闸门把守）。 */
  readonly vision: { readonly intervalMinutes: number };
}

/**
 * 收窄 `sections.observe` 的 `data`：形状非法返回 null，客户端跳过这一拍。
 *
 * @param data - 叶子里的原始 data。
 * @returns 完整观察快照或 null。
 */
export function readObserveState(data: unknown): ObserveStateView | null {
  if (data === null || data === undefined) return null;
  if (typeof data !== 'object' || Array.isArray(data)) return null;
  const r = data as Record<string, unknown>;
  const sig = r.signals && typeof r.signals === 'object' ? (r.signals as Record<string, unknown>) : {};
  const vision = r.vision && typeof r.vision === 'object' ? (r.vision as Record<string, unknown>) : {};
  const interval =
    typeof vision.intervalMinutes === 'number' && Number.isFinite(vision.intervalMinutes) && vision.intervalMinutes > 0
      ? vision.intervalMinutes
      : 0;
  return {
    enabled: r.enabled === true,
    active: r.active === true,
    scene: typeof r.scene === 'string' ? r.scene : 'idle',
    since: typeof r.since === 'number' && Number.isFinite(r.since) ? r.since : 0,
    signals: { window: sig.window === true, idle: sig.idle === true, screen: sig.screen === true },
    vision: { intervalMinutes: interval },
  };
}

/** 视觉理解返回给前端的结论。 */
export interface ObserveAnalyzeReply {
  readonly ok: true;
  readonly source: 'vision' | 'rules';
  readonly result: { scene: string; activity: string; suggest: boolean; message: string };
  readonly reason?: string;
  readonly model?: string;
}

/**
 * 把一张截图交给宿主 `POST /observe/analyze`（「看看我在干嘛」与周期分析共用）。
 *
 * 截图由调用端采集（网页 getDisplayMedia / 桌面 helper capture-screen），宿主负责保存与
 * 视觉模型调用；`petId` 给了时宿主会把结果写进该宠物的气泡。
 *
 * @param baseUrl - 插件根地址。
 * @param petId - 宠物 id（可空串 = 纯查询不弹气泡）。
 * @param surface - 请求端（web / desktop）。
 * @param attachment - 已编码截图：媒体类型 + 规范 base64。
 * @param opts.periodic - 周期分析标记（宿主按 intervalMinutes 做最小间隔限制）。
 * @returns 结构化结果或可展示的失败文案。
 */
export async function postObserveAnalyze(
  baseUrl: string,
  petId: string,
  surface: 'web' | 'desktop',
  attachment: { mediaType: string; data: string },
  opts: { periodic?: boolean } = {},
): Promise<ObserveAnalyzeReply | { ok: false; message: string }> {
  try {
    const q = petId === '' ? '' : '&pet=' + encodeURIComponent(petId);
    const url = baseUrl + '/observe/analyze?surface=' + surface + q + (opts.periodic ? '&periodic=1' : '');
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ attachment }),
    });
    const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
    if (body?.ok === true && body.result && typeof body.result === 'object') {
      const r = body.result as Record<string, unknown>;
      return {
        ok: true,
        source: body.source === 'vision' ? 'vision' : 'rules',
        result: {
          scene: typeof r.scene === 'string' ? r.scene : 'other',
          activity: typeof r.activity === 'string' ? r.activity : '',
          suggest: r.suggest === true,
          message: typeof r.message === 'string' ? r.message : '',
        },
        ...(typeof body.reason === 'string' ? { reason: body.reason } : {}),
        ...(typeof body.model === 'string' ? { model: body.model } : {}),
      };
    }
    const message = typeof body?.message === 'string' ? body.message : '视觉理解失败（HTTP ' + res.status + '）';
    return { ok: false, message };
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e) };
  }
}
