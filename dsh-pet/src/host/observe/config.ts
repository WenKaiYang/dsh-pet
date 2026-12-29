/**
 * 桌面观察配置：顶层 `observe` 段的校验、默认值填充与成品读取。
 *
 * 不读写文件（调用方传成品配置的 main 条目）；缺字段补默认，非法字段回落默认并可选告警。
 * 默认值与 `assets/config.jsonc` 的 observe 段必须一致（由测试直接比对，改一边要改另一边）。
 * @module dsh-pet/src/host/observe/config
 */
import type { ObserveConfig, ObserveRuleConfigs } from '../../shared/types.ts';
import { OBSERVE_DEFAULTS } from '../../shared/observe.ts';

export { OBSERVE_DEFAULTS } from '../../shared/observe.ts';

const HHMM = /^(?:[01]?\d|2[0-3]):[0-5]\d$/;

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);

/** HH:MM 形态（00:00–23:59，允许一位小时）。 */
export function isValidHhMm(v: unknown): v is string {
  return typeof v === 'string' && HHMM.test(v);
}

/** 非空字符串数组（每项 trim 后非空）。 */
function stringList(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  for (const item of v) {
    if (typeof item !== 'string' || item.trim() === '') return null;
    out.push(item.trim());
  }
  return out;
}

const positive = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v > 0;
const nonNegative = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;

type Warn = (message: string) => void;

function ruleBool(v: unknown, fallback: boolean, name: string, warn?: Warn): boolean {
  if (v === undefined) return fallback;
  if (typeof v === 'boolean') return v;
  warn?.(`observe.rules.${name} 应为布尔，已回落默认`);
  return fallback;
}

/**
 * 宽松规范化：逐字段校验，非法字段回落默认并调用 warn；raw 不是对象时整段回默认。
 *
 * @param raw - 合并后 main 条目的 `observe` 字段（可能缺失或由用户层整段替换）。
 * @param warn - 可选告警出口。
 * @returns 填满的成品配置。
 */
export function normalizeObserveConfig(raw: unknown, warn?: Warn): ObserveConfig {
  const d = OBSERVE_DEFAULTS;
  if (raw === undefined) return cloneDefaults();
  if (!isRecord(raw)) {
    warn?.('observe 应为对象，已整体回落默认');
    return cloneDefaults();
  }
  const enabled =
    typeof raw.enabled === 'boolean' ? raw.enabled : boolOr(raw.enabled, d.enabled, 'observe.enabled', warn);
  const pollMs = positive(raw.pollMs) ? Math.max(500, raw.pollMs) : posOr(raw.pollMs, d.pollMs, 'observe.pollMs', warn);
  const signals = isRecord(raw.signals)
    ? {
        window: boolOr(raw.signals.window, d.signals.window, 'observe.signals.window', warn),
        idle: boolOr(raw.signals.idle, d.signals.idle, 'observe.signals.idle', warn),
        screen: boolOr(raw.signals.screen, d.signals.screen, 'observe.signals.screen', warn),
      }
    : signalsOr(raw.signals, d.signals, warn);
  const quietHours = quietOr(raw.quietHours, d.quietHours, warn);
  const excludeApps = Array.isArray(raw.excludeApps)
    ? (stringList(raw.excludeApps) ?? excludeFallback(raw.excludeApps, d.excludeApps, warn))
    : excludeFallback(raw.excludeApps, d.excludeApps, warn);
  const rules = rulesOf(raw.rules, d.rules, warn);
  const speak = boolOr(raw.speak, d.speak, 'observe.speak', warn);
  const vision = visionOf(raw.vision, d.vision, warn);
  return { enabled, pollMs, signals, quietHours, excludeApps, rules, speak, vision };
}

function visionOf(raw: unknown, fallback: ObserveConfig['vision'], warn?: Warn): ObserveConfig['vision'] {
  if (raw === undefined) return { ...fallback };
  if (!isRecord(raw)) {
    warn?.('observe.vision 应为对象，已回落默认');
    return { ...fallback };
  }
  const clampNum = (key: keyof ObserveConfig['vision'], min: number, max: number): number => {
    const value = raw[key];
    if (value === undefined) return fallback[key];
    if (!positive(value)) {
      warn?.(`observe.vision.${key} 应为正数，已回落默认`);
      return fallback[key];
    }
    return Math.min(max, Math.max(min, Math.round(value)));
  };
  return {
    timeoutMs: clampNum('timeoutMs', 1000, 120_000),
    intervalMinutes: clampNum('intervalMinutes', 1, 1440),
    maxPerHour: clampNum('maxPerHour', 1, 60),
  };
}

function cloneDefaults(): ObserveConfig {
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

function boolOr(v: unknown, fallback: boolean, name: string, warn?: Warn): boolean {
  if (v === undefined) return fallback;
  if (typeof v === 'boolean') return v;
  warn?.(`${name} 应为布尔，已回落默认`);
  return fallback;
}

function posOr(v: unknown, fallback: number, name: string, warn?: Warn): number {
  if (v === undefined) return fallback;
  warn?.(`${name} 应为正数，已回落默认`);
  return fallback;
}

function signalsOr(v: unknown, fallback: ObserveConfig['signals'], warn?: Warn): ObserveConfig['signals'] {
  if (v !== undefined) warn?.('observe.signals 应为对象，已回落默认');
  return { ...fallback };
}

function excludeFallback(v: unknown, fallback: string[], warn?: Warn): string[] {
  if (v !== undefined) warn?.('observe.excludeApps 应为非空字符串数组，已回落默认');
  return [...fallback];
}

function quietOr(v: unknown, fallback: [string, string], warn?: Warn): [string, string] {
  if (Array.isArray(v) && v.length === 2 && isValidHhMm(v[0]) && isValidHhMm(v[1])) return [v[0], v[1]];
  if (v !== undefined) warn?.('observe.quietHours 应为两个 HH:MM 字符串，已回落默认');
  return [...fallback] as [string, string];
}

function positiveOr(v: unknown, fallback: number, name: string, warn?: Warn): number {
  if (v === undefined) return fallback;
  if (positive(v)) return v;
  warn?.(`observe.rules.${name} 应为正数，已回落默认`);
  return fallback;
}

function cooldownOr(v: unknown, fallback: number, name: string, warn?: Warn): number {
  if (v === undefined) return fallback;
  if (nonNegative(v)) return v;
  warn?.(`observe.rules.${name} 应为非负数，已回落默认`);
  return fallback;
}

function rulesOf(raw: unknown, d: ObserveRuleConfigs, warn?: Warn): ObserveRuleConfigs {
  const r = isRecord(raw) ? raw : {};
  if (raw !== undefined && !isRecord(raw)) warn?.('observe.rules 应为对象，已回落默认');
  const br = isRecord(r.breakReminder) ? r.breakReminder : {};
  const ln = isRecord(r.lateNight) ? r.lateNight : {};
  const di = isRecord(r.distraction) ? r.distraction : {};
  const ms = isRecord(r.meetingSilent) ? r.meetingSilent : {};
  const ba = isRecord(r.backFromAway) ? r.backFromAway : {};
  return {
    breakReminder: {
      enabled: ruleBool(br.enabled, d.breakReminder.enabled, 'breakReminder.enabled', warn),
      focusMinutes: positiveOr(br.focusMinutes, d.breakReminder.focusMinutes, 'breakReminder.focusMinutes', warn),
      cooldownMinutes: cooldownOr(
        br.cooldownMinutes,
        d.breakReminder.cooldownMinutes,
        'breakReminder.cooldownMinutes',
        warn,
      ),
    },
    lateNight: {
      enabled: ruleBool(ln.enabled, d.lateNight.enabled, 'lateNight.enabled', warn),
      after:
        typeof ln.after === 'string' && isValidHhMm(ln.after) ? ln.after : lateAfter(ln.after, d.lateNight.after, warn),
      cooldownMinutes: cooldownOr(ln.cooldownMinutes, d.lateNight.cooldownMinutes, 'lateNight.cooldownMinutes', warn),
    },
    distraction: {
      enabled: ruleBool(di.enabled, d.distraction.enabled, 'distraction.enabled', warn),
      apps: listOr(di.apps, d.distraction.apps, 'distraction.apps', warn),
      cooldownMinutes: cooldownOr(
        di.cooldownMinutes,
        d.distraction.cooldownMinutes,
        'distraction.cooldownMinutes',
        warn,
      ),
    },
    meetingSilent: {
      enabled: ruleBool(ms.enabled, d.meetingSilent.enabled, 'meetingSilent.enabled', warn),
      apps: listOr(ms.apps, d.meetingSilent.apps, 'meetingSilent.apps', warn),
    },
    backFromAway: {
      enabled: ruleBool(ba.enabled, d.backFromAway.enabled, 'backFromAway.enabled', warn),
      awaySeconds: positiveOr(ba.awaySeconds, d.backFromAway.awaySeconds, 'backFromAway.awaySeconds', warn),
    },
  };
}

function lateAfter(v: unknown, fallback: string, warn?: Warn): string {
  if (v !== undefined) warn?.('observe.rules.lateNight.after 应为 HH:MM，已回落默认');
  return fallback;
}

function listOr(v: unknown, fallback: string[], name: string, warn?: Warn): string[] {
  if (v === undefined) return [...fallback];
  const list = stringList(v);
  if (list !== null) return list;
  warn?.(`observe.rules.${name} 应为字符串数组，已回落默认`);
  return [...fallback];
}

/**
 * 严格解析（用于 PUT /config 白名单）：缺字段合法（补默认），出现了的字段类型必须正确，否则返回 null。
 *
 * @param raw - 请求体里的 observe 值。
 * @returns 规范化后的完整配置；非法返回 null。
 */
export function parseObserveConfig(raw: unknown): ObserveConfig | null {
  if (!isRecord(raw)) return null;
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') return null;
  if (raw.pollMs !== undefined && !positive(raw.pollMs)) return null;
  if (raw.signals !== undefined) {
    if (!isRecord(raw.signals)) return null;
    for (const key of ['window', 'idle', 'screen'] as const) {
      if (raw.signals[key] !== undefined && typeof raw.signals[key] !== 'boolean') return null;
    }
  }
  if (raw.quietHours !== undefined) {
    const q = raw.quietHours;
    if (!Array.isArray(q) || q.length !== 2 || !isValidHhMm(q[0]) || !isValidHhMm(q[1])) return null;
  }
  if (raw.excludeApps !== undefined && stringList(raw.excludeApps) === null) return null;
  if (raw.rules !== undefined && !rulesValid(raw.rules)) return null;
  if (raw.speak !== undefined && typeof raw.speak !== 'boolean') return null;
  if (raw.vision !== undefined) {
    if (!isRecord(raw.vision)) return null;
    for (const key of ['timeoutMs', 'intervalMinutes', 'maxPerHour'] as const) {
      if (raw.vision[key] !== undefined && !positive(raw.vision[key])) return null;
    }
  }
  return normalizeObserveConfig(raw);
}

function rulesValid(rules: unknown): boolean {
  if (!isRecord(rules)) return false;
  const br = rules.breakReminder;
  if (br !== undefined) {
    if (!isRecord(br)) return false;
    if (br.enabled !== undefined && typeof br.enabled !== 'boolean') return false;
    if (br.focusMinutes !== undefined && !positive(br.focusMinutes)) return false;
    if (br.cooldownMinutes !== undefined && !nonNegative(br.cooldownMinutes)) return false;
  }
  const ln = rules.lateNight;
  if (ln !== undefined) {
    if (!isRecord(ln)) return false;
    if (ln.enabled !== undefined && typeof ln.enabled !== 'boolean') return false;
    if (ln.after !== undefined && !isValidHhMm(ln.after)) return false;
    if (ln.cooldownMinutes !== undefined && !nonNegative(ln.cooldownMinutes)) return false;
  }
  const di = rules.distraction;
  if (di !== undefined) {
    if (!isRecord(di)) return false;
    if (di.enabled !== undefined && typeof di.enabled !== 'boolean') return false;
    if (di.apps !== undefined && stringList(di.apps) === null) return false;
    if (di.cooldownMinutes !== undefined && !nonNegative(di.cooldownMinutes)) return false;
  }
  const ms = rules.meetingSilent;
  if (ms !== undefined) {
    if (!isRecord(ms)) return false;
    if (ms.enabled !== undefined && typeof ms.enabled !== 'boolean') return false;
    if (ms.apps !== undefined && stringList(ms.apps) === null) return false;
  }
  const ba = rules.backFromAway;
  if (ba !== undefined) {
    if (!isRecord(ba)) return false;
    if (ba.enabled !== undefined && typeof ba.enabled !== 'boolean') return false;
    if (ba.awaySeconds !== undefined && !positive(ba.awaySeconds)) return false;
  }
  return true;
}

/**
 * 从成品配置的 main 条目读取 observe 配置（每次现读，改配置即时生效）。
 *
 * @param main - `readAllConfig(...).main`。
 * @returns 规范化后的配置。
 */
export function observeConfigOf(main: Record<string, unknown> | undefined): ObserveConfig {
  return normalizeObserveConfig(main?.observe);
}
