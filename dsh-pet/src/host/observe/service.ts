/**
 * 桌面观察服务：接收 helper 信号、驱动规则反应器，并写成 /state 与宠物动画 / 气泡 / 语音。
 *
 * 不负责信号采集与截屏（归桌面 helper 与 M4 视觉理解），不认领设置页与菜单。
 * 隐私约定：窗口标题与进程名只用于当场规则判定，不进状态、不进日志。
 * @module dsh-pet/src/host/observe/service
 */
import { findPetInstance, flattenPetList, readAllConfig } from '../config.ts';
import type { ConfigPaths } from '../config.ts';
import type { LockStore } from '../lock.ts';
import type { FileLogger } from '../log-file.ts';
import type { SleepStore } from '../sleep.ts';
import type { PollStateStore } from '../state.ts';
import { pickVoiceSurface } from '../surface.ts';
import { observeConfigOf } from './config.ts';
import { createObserveReactor, OBSERVE_TIER, OBSERVE_TIER_ORDER, type ObserveRule } from './reactor.ts';
import { isExcludedApp, isQuietHours, type ObserveSample } from './rules.ts';

/** 宿主能力位（写进 /state 的 capabilities 段）。 */
export interface ObserveCapabilities {
  /** 当前宿主形态带桌面 helper。 */
  readonly desktopHelper: boolean;
  /** helper 能回报观察信号（前台窗口 / 空闲）。 */
  readonly observeSignals: boolean;
  /** DSH 内置 Computer Use 可用（cuaEnabled 已提供）。 */
  readonly cua: boolean;
}

/** 观察服务依赖。 */
export interface ObserveServiceDeps {
  readonly configPaths: ConfigPaths;
  readonly state: PollStateStore;
  readonly lock: Pick<LockStore, 'locked'>;
  readonly sleep: Pick<SleepStore, 'sleeping'>;
  readonly log: FileLogger;
  /** Agent 是否正在用 CUA 操作（为真时观察提醒静默让路）。 */
  readonly isAgentActive?: () => boolean;
}

/** 观察服务对外面。 */
export interface ObserveService {
  /** 喂一条 helper 上报的原始信号（形状不对静默忽略）。 */
  onSignal(raw: unknown): void;
  /** 写入能力位（启动时调用一次）。 */
  setCapabilities(caps: ObserveCapabilities): void;
  /** 配置保存后重新读配置并刷新状态（关掉时清空场景与冷却）。 */
  refresh(): void;
}

/** 规则提醒文案（与 OBSERVE_TIER_ORDER 中的规则档位对应）。 */
const RULE_TEXT: Readonly<Record<ObserveRule, string>> = {
  break: '坐好久啦，起来伸个懒腰嘛',
  lateNight: '都这个点啦，早点睡嘛',
  distraction: '又在摸鱼啦？',
  back: '欢迎回来～',
};

/** 缺素材时的回落动画（顺序 = OBSERVE_TIER_ORDER）。 */
export const OBSERVE_FALLBACK_ANIMS: readonly string[] = [
  '写代码',
  '超大伸懒腰',
  '打瞌睡被惊醒',
  '女仆屈膝礼仪',
  '玩游戏气急败坏',
  '原地小憩沉眠',
  '点击回应-元气挥手',
];

/** 提醒气泡显示时长（毫秒）。 */
const OBSERVE_BUBBLE_MS = 15_000;

/** 从条目 animations.events.observe 取档位动画；缺省 / 非法回落内置名单。 */
function pickObserveAnim(conf: Record<string, unknown>, tier: number): string {
  const animations = conf.animations;
  const events =
    animations && typeof animations === 'object' ? (animations as Record<string, unknown>).events : undefined;
  const pool = events && typeof events === 'object' ? (events as Record<string, unknown>).observe : undefined;
  if (Array.isArray(pool)) {
    const slot = pool[tier];
    if (typeof slot === 'string' && slot !== '') return slot;
    if (Array.isArray(slot)) {
      const names = slot.filter((n): n is string => typeof n === 'string' && n !== '');
      if (names.length > 0) return names[Math.floor(Math.random() * names.length)];
    }
  }
  return OBSERVE_FALLBACK_ANIMS[tier] ?? OBSERVE_FALLBACK_ANIMS[0];
}

/** 挑一只可以开口的宠物：醒着、没被锁、不是隐藏；网页端优先（与待办提醒同一口径）。 */
function pickSpeaker(
  pets: readonly Record<string, unknown>[],
  locked: (petId: string) => boolean,
  sleeping: (petId: string) => boolean,
): { id: string; display: string } | null {
  let desktopOnly: { id: string; display: string } | null = null;
  for (const pet of pets) {
    const id = String(pet.id ?? '');
    if (id === '') continue;
    const display = String(pet.display ?? '');
    if (display === 'none' || display === '') continue;
    if (locked(id) || sleeping(id)) continue;
    if (display === 'web' || display === 'both') return { id, display };
    desktopOnly ??= { id, display };
  }
  return desktopOnly;
}

/** 收窄 helper 信号：只接受 app / idleSeconds / locked（title 等字段一律丢弃）。 */
function readSignal(raw: unknown): { sample: ObserveSample } | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const app = typeof r.app === 'string' ? r.app : '';
  const idleSeconds =
    typeof r.idleSeconds === 'number' && Number.isFinite(r.idleSeconds) && r.idleSeconds >= 0 ? r.idleSeconds : 0;
  const locked = r.locked === true;
  return { sample: { app, idleSeconds, locked } };
}

/**
 * 造桌面观察服务。
 *
 * @param deps - 配置路径、轮询快照、锁 / 睡觉状态与日志。
 * @returns 观察服务实例。
 */
export function createObserveService(deps: ObserveServiceDeps): ObserveService {
  const { configPaths, state, lock, sleep, log } = deps;
  const reactor = createObserveReactor({
    config: () => observeConfigOf(readAllConfig(configPaths).main),
  });
  let lastEnabled = false;
  let lastSince = 0;
  let lastSampleAt = 0;
  let publishedObserve = '';
  let publishedCaps = '';

  function publishObserve(): void {
    const cfg = observeConfigOf(readAllConfig(configPaths).main);
    const active = cfg.enabled && lastSampleAt > 0 && Date.now() - lastSampleAt <= Math.max(10_000, cfg.pollMs * 4);
    const data = {
      enabled: cfg.enabled,
      active,
      scene: reactor.scene(),
      since: lastSince,
      signals: { window: cfg.signals.window, idle: cfg.signals.idle, screen: cfg.signals.screen },
      // 桌面端周期视觉理解只读这一项作为节拍；上限仍由宿主 /observe/analyze 的闸门把守。
      vision: { intervalMinutes: cfg.vision.intervalMinutes },
    };
    const key = JSON.stringify(data);
    if (key === publishedObserve) return;
    publishedObserve = key;
    state.writeSection('observe', data);
  }

  function publishCaps(caps: ObserveCapabilities): void {
    const key = JSON.stringify(caps);
    if (key === publishedCaps) return;
    publishedCaps = key;
    state.writeSection('capabilities', caps);
  }

  function perform(
    speaker: { id: string; display: string },
    conf: Record<string, unknown>,
    cfg: ReturnType<typeof observeConfigOf>,
    main: Record<string, unknown> | undefined,
    rule: ObserveRule | null,
    tier: number,
    now: number,
  ): void {
    const anim = pickObserveAnim(conf, tier);
    state.writePet(speaker.id, 'anim', { name: anim });
    if (rule === null) return;
    const text = RULE_TEXT[rule];
    const voiceOn = cfg.speak && main?.voiceEnabled === true && !isQuietHours(new Date(now), cfg.quietHours);
    const voiceTo = voiceOn ? pickVoiceSurface(speaker.display) : null;
    state.writePet(speaker.id, 'say', {
      text,
      duration: OBSERVE_BUBBLE_MS,
      anim: false,
      ...(voiceTo ? { voiceTo } : {}),
    });
    log.info(`[dsh-pet] 观察提醒 rule=${rule} pet=${speaker.id} scene=${reactor.scene()}`);
  }

  return {
    onSignal(raw: unknown): void {
      const parsed = readSignal(raw);
      if (!parsed) return;
      const merged = readAllConfig(configPaths);
      const main = merged.main;
      const cfg = observeConfigOf(main);
      if (!cfg.enabled) {
        if (lastEnabled) {
          lastEnabled = false;
          lastSampleAt = 0;
          lastSince = 0;
          reactor.reset();
          publishObserve();
        }
        return;
      }
      lastEnabled = true;
      const now = Date.now();
      lastSampleAt = now;

      // 排除名单命中：既不参与场景判定也不留下记录。
      const app = cfg.signals.window && !isExcludedApp(parsed.sample.app, cfg.excludeApps) ? parsed.sample.app : '';
      const sample: ObserveSample = {
        app,
        idleSeconds: cfg.signals.idle ? parsed.sample.idleSeconds : 0,
        locked: parsed.sample.locked,
      };
      const pets = flattenPetList(merged);
      const speaker = pickSpeaker(
        pets,
        (id) => lock.locked(id),
        (id) => sleep.sleeping(id),
      );
      const muted = speaker === null || deps.isAgentActive?.() === true;
      const result = reactor.onSample({ sample, now, muted });
      lastSince = result.sceneSince;
      publishObserve();

      // 场景切换：专注 / 会议只切安静动画，不弹气泡；摸鱼由规则事件负责。
      // muted（Agent 操作中 / 无可用宠物）时连场景动画也一并让路，不覆盖 CUA 叙事动画。
      const conf = speaker ? (findPetInstance(merged, speaker.id)?.conf ?? {}) : {};
      if (!muted && result.sceneChanged && speaker && (result.scene === 'focus' || result.scene === 'meeting')) {
        const tier = result.scene === 'focus' ? OBSERVE_TIER.focus : OBSERVE_TIER.meeting;
        perform(speaker, conf, cfg, main, null, tier, now);
      }
      for (const event of result.events) {
        if (!speaker) break;
        perform(speaker, conf, cfg, main, event.rule, event.tier, now);
      }
    },
    setCapabilities(caps: ObserveCapabilities): void {
      publishCaps(caps);
    },
    refresh(): void {
      const cfg = observeConfigOf(readAllConfig(configPaths).main);
      if (!cfg.enabled) {
        lastEnabled = false;
        lastSampleAt = 0;
        lastSince = 0;
        reactor.reset();
      }
      publishObserve();
    },
  };
}

/** OBSERVE_TIER_ORDER 供文档与测试引用（档位顺序约定）。 */
export { OBSERVE_TIER_ORDER };
