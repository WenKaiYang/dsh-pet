/**
 * 观察反应器：按采样维护场景与各规则的冷却计时，产出要执行的提醒事件。
 *
 * 纯状态机：不写状态、不选宠物、不读文件（config 与现在是注入的）；副作用全交给调用方。
 * @module dsh-pet/src/host/observe/reactor
 */
import type { ObserveConfig } from '../../shared/types.ts';
import { classifyScene, isLateNight, type ObserveSample, type ObserveScene } from './rules.ts';

/** 由规则产出的提醒事件。 */
export type ObserveRule = 'break' | 'lateNight' | 'distraction' | 'back';

/** 事件动画档位：索引与 animations.events.observe 数组一一对应（重排会改变已配置档位含义）。 */
export const OBSERVE_TIER_ORDER = ['focus', 'break', 'lateNight', 'meeting', 'distraction', 'away', 'back'] as const;

/** 档位名 → 数组下标。 */
export const OBSERVE_TIER: Readonly<Record<(typeof OBSERVE_TIER_ORDER)[number], number>> = Object.fromEntries(
  OBSERVE_TIER_ORDER.map((name, index) => [name, index]),
) as Record<(typeof OBSERVE_TIER_ORDER)[number], number>;

/** 一次采样的反应结论。 */
export interface ReactorResult {
  readonly scene: ObserveScene;
  readonly sceneChanged: boolean;
  readonly sceneSince: number;
  readonly events: readonly { rule: ObserveRule; tier: number }[];
}

/** 观察反应器。 */
export interface ObserveReactor {
  /** 喂一次采样，返回场景与要触发的提醒。 */
  onSample(input: { sample: ObserveSample; now: number; muted: boolean }): ReactorResult;
  /** 清空场景与冷却状态（关闭观察或重新启用时调用）。 */
  reset(): void;
  /** 当前场景（尚未采样时为 idle）。 */
  scene(): ObserveScene;
}

/** 各规则冷却配置。 */
function cooldownMsOf(rule: ObserveRule, cfg: ObserveConfig): number {
  switch (rule) {
    case 'break':
      return cfg.rules.breakReminder.cooldownMinutes * 60_000;
    case 'lateNight':
      return cfg.rules.lateNight.cooldownMinutes * 60_000;
    case 'distraction':
      return cfg.rules.distraction.cooldownMinutes * 60_000;
    case 'back':
      return 0;
  }
}

/**
 * 造观察反应器。
 *
 * @param deps.config - 读取当前观察配置（每次采样现读，改配置即时生效）。
 * @returns 反应器实例。
 */
export function createObserveReactor(deps: { config: () => ObserveConfig }): ObserveReactor {
  let scene: ObserveScene = 'idle';
  let sceneSince = 0;
  let sampled = false;
  let focusSince = 0;
  const lastFired = new Map<ObserveRule, number>();

  const canFire = (rule: ObserveRule, now: number, cfg: ObserveConfig): boolean => {
    const last = lastFired.get(rule);
    if (last === undefined) return true;
    const cd = cooldownMsOf(rule, cfg);
    return cd <= 0 || now - last >= cd;
  };

  const fire = (rule: ObserveRule, now: number): { rule: ObserveRule; tier: number } => {
    lastFired.set(rule, now);
    const tierKey =
      rule === 'break' ? 'break' : rule === 'lateNight' ? 'lateNight' : rule === 'distraction' ? 'distraction' : 'back';
    return { rule, tier: OBSERVE_TIER[tierKey] };
  };

  return {
    onSample({ sample, now, muted }): ReactorResult {
      const cfg = deps.config();
      const prevScene = scene;
      const nextScene = classifyScene(sample, cfg);
      const sceneChanged = !sampled || nextScene !== scene;
      if (sceneChanged) {
        scene = nextScene;
        sceneSince = now;
        sampled = true;
        if (nextScene === 'focus' && prevScene !== 'focus') focusSince = now;
        if (nextScene !== 'focus') focusSince = 0;
      } else if (scene === 'focus' && focusSince === 0) {
        focusSince = now;
      }

      const events: { rule: ObserveRule; tier: number }[] = [];
      // 会议场景强制静默：不弹气泡、不出声（场景本身照常更新）。
      if (muted || scene === 'meeting') return { scene, sceneChanged, sceneSince, events };

      // 回来问候：从 away 回到任何非 away 场景时一次。
      if (prevScene === 'away' && scene !== 'away' && cfg.rules.backFromAway.enabled) {
        events.push(fire('back', now));
      }

      // 久坐提醒：持续专注满 focusMinutes。
      if (
        scene === 'focus' &&
        cfg.rules.breakReminder.enabled &&
        now - focusSince >= cfg.rules.breakReminder.focusMinutes * 60_000 &&
        canFire('break', now, cfg)
      ) {
        events.push(fire('break', now));
        focusSince = now;
      }

      // 摸鱼提醒：切入 distraction 场景时触发（场景内不重复刷屏）。
      if (
        scene === 'distraction' &&
        sceneChanged &&
        cfg.rules.distraction.enabled &&
        canFire('distraction', now, cfg)
      ) {
        events.push(fire('distraction', now));
      }

      // 深夜提醒：到达 after 之后（或次日清晨）且不在离开状态。
      if (
        cfg.rules.lateNight.enabled &&
        scene !== 'away' &&
        isLateNight(new Date(now), cfg.rules.lateNight.after) &&
        canFire('lateNight', now, cfg)
      ) {
        events.push(fire('lateNight', now));
      }

      return { scene, sceneChanged, sceneSince, events };
    },
    reset(): void {
      scene = 'idle';
      sceneSince = 0;
      sampled = false;
      focusSince = 0;
      lastFired.clear();
    },
    scene(): ObserveScene {
      return scene;
    },
  };
}
