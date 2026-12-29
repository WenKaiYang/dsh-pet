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
};

/** 复制一份默认值（嵌套对象全新副本，调用方随便改）。 */
export function cloneObserveDefaults(): ObserveConfig {
  return {
    ...OBSERVE_DEFAULTS,
    signals: { ...OBSERVE_DEFAULTS.signals },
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
  };
}
