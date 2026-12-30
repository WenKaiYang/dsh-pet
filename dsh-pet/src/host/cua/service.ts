/**
 * CUA 叙事服务：订阅 DSH 内置 Computer Use 的宿主事件，把每步操作写成宠物动画 + 气泡 + 语音。
 *
 * 不实现执行器、不申请授权（执行与授权都归 DSH 内置 CUA）；不订阅会话事件。
 * 隐私约定：typeText / paste 只取长度；敏感应用不展示应用名；日志只记 method 与档位。
 * 必须始终成立：cua/operation-prepare 回调里只做同步轻量工作（纯计算 + 延后派发），
 * 绝不阻塞 helper 的 2 秒等待预算。
 * @module dsh-pet/src/host/cua/service
 */
import { findPetInstance, flattenPetList, readAllConfig } from '../config.ts';
import type { ConfigPaths } from '../config.ts';
import type { FileLogger } from '../log-file.ts';
import type { LockStore } from '../lock.ts';
import type { SleepStore } from '../sleep.ts';
import type { PollStateStore } from '../state.ts';
import { pickVoiceSurface } from '../surface.ts';
import {
  CUA_FALLBACK_ANIMS,
  CUA_TIER,
  isPrepareMethod,
  narrateOperation,
  type CuaNarration,
  type CuaTierName,
} from './narrate.ts';

/** CUA 叙事服务依赖。 */
export interface CuaNarratorDeps {
  readonly configPaths: ConfigPaths;
  readonly state: PollStateStore;
  readonly lock: Pick<LockStore, 'locked'>;
  readonly sleep: Pick<SleepStore, 'sleeping'>;
  readonly log: FileLogger;
  /** 操作结束后的空闲收尾窗口（毫秒）；测试可缩短，缺省 2000。 */
  readonly doneIdleMs?: number;
  /** 时钟注入（测试用）；缺省 Date.now。 */
  readonly now?: () => number;
}

/** CUA 叙事服务对外面。 */
export interface CuaNarrator {
  /** 订阅 CUA / Agent 事件；返回退订函数（也清理定时器）。ctx 无事件能力时为空操作。 */
  attach(ctx: unknown): () => void;
  /** 是否有 Agent 正在用 CUA 操作（观察提醒据此静默让路）。 */
  isActive(): boolean;
  /** 本地代操作开始：进入活跃状态，观察提醒静默让路；每次开始需配对一次 endExternal。 */
  beginExternal(): void;
  /** 本地代操作的一步：按档位写宠物动画 + 气泡 + 语音（文案由调用方脱敏）。 */
  narrateExternal(tierName: CuaTierName, text: string, method: string): void;
  /** 本地代操作结束：done 时安排完成尾巴，其余只退出活跃占位。 */
  endExternal(done: boolean): void;
  /** 代操作被取消 / 异常结束：清掉进行中的活跃计时与完成尾巴，不再补发「搞定啦～」。 */
  reset(): void;
  /** 清理挂起的定时器。 */
  dispose(): void;
}

/** 同一档位连续叙事的最小间隔（毫秒）：快速连点的鼠标动作不刷屏。 */
export const CUA_NARRATE_MIN_GAP_MS = 250;

/** 操作气泡时长（毫秒）。 */
const CUA_BUBBLE_MS = 5000;

/** 操作结束后的活跃尾巴（毫秒）：之后才让观察提醒恢复。 */
const ACTIVE_TAIL_MS = 3000;

/** 等待确认 / 完成时的固定文案。 */
const WAIT_TEXT = '需要你点一下确认哦';
const DONE_TEXT = '搞定啦～';

/** 从条目 animations.events.cua 取档位动画；缺省 / 非法回落内置名单。 */
function pickCuaAnim(conf: Record<string, unknown>, tier: number): string {
  const animations = conf.animations;
  const events =
    animations && typeof animations === 'object' ? (animations as Record<string, unknown>).events : undefined;
  const pool = events && typeof events === 'object' ? (events as Record<string, unknown>).cua : undefined;
  if (Array.isArray(pool)) {
    const slot = pool[tier];
    if (typeof slot === 'string' && slot !== '') return slot;
    if (Array.isArray(slot)) {
      const names = slot.filter((n): n is string => typeof n === 'string' && n !== '');
      if (names.length > 0) return names[Math.floor(Math.random() * names.length)];
    }
  }
  return CUA_FALLBACK_ANIMS[tier] ?? CUA_FALLBACK_ANIMS[0];
}

/** 挑一只可以开口的宠物：醒着、没被锁、不是隐藏；网页端优先。 */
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

/**
 * 造 CUA 叙事服务。
 *
 * @param deps - 配置路径、轮询快照、锁 / 睡觉状态、日志与可选的时钟。
 * @returns 叙事服务实例。
 */
export function createCuaNarrator(deps: CuaNarratorDeps): CuaNarrator {
  const { configPaths, state, lock, sleep, log } = deps;
  const now = deps.now ?? Date.now;
  const doneIdleMs = deps.doneIdleMs ?? 2000;

  let activeOps = 0;
  /** 进行中的本地代操作（独立模式执行器）数量：与 CUA 共用活跃 / 静默语义。 */
  let externalRuns = 0;
  let waiting = false;
  let lastActivityAt = -Infinity;
  let lastNarratedAt = -Infinity;
  let doneTimer: ReturnType<typeof setTimeout> | null = null;
  /** 最近一次 submit 的目标应用名（按会话），供 prepare 补全应用名；只存名字，不进日志。 */
  const lastAppBySession = new Map<string, unknown>();

  /** 延后到下一个宏任务再派发副作用（不占用 prepare 的并行等待预算）。 */
  const defer = (fn: () => void): void => {
    setTimeout(fn, 0);
  };

  const clearDoneTimer = (): void => {
    if (doneTimer !== null) {
      clearTimeout(doneTimer);
      doneTimer = null;
    }
  };

  const markActive = (): void => {
    lastActivityAt = now();
    clearDoneTimer();
  };

  const emit = (tierName: CuaTierName, text: string, method: string | null, force: boolean): void => {
    const at = now();
    if (!force && at - lastNarratedAt < CUA_NARRATE_MIN_GAP_MS) return;
    const merged = readAllConfig(configPaths);
    const main = merged.main;
    const speaker = pickSpeaker(
      flattenPetList(merged),
      (id) => lock.locked(id),
      (id) => sleep.sleeping(id),
    );
    if (!speaker) return;
    const conf = findPetInstance(merged, speaker.id)?.conf ?? {};
    const anim = pickCuaAnim(conf, CUA_TIER[tierName]);
    state.writePet(speaker.id, 'anim', { name: anim });
    const voiceOn = main?.voiceEnabled === true;
    const voiceTo = voiceOn ? pickVoiceSurface(speaker.display) : null;
    state.writePet(speaker.id, 'say', {
      text,
      duration: CUA_BUBBLE_MS,
      anim: false,
      ...(voiceTo ? { voiceTo } : {}),
    });
    // 只有普通操作叙事进入节流计时；等待 / 完成这类强制提示不占额度，也不压掉紧随其后的操作叙事。
    if (!force) lastNarratedAt = at;
    lastActivityAt = at;
    log.info(`[dsh-pet] CUA 叙事 tier=${tierName} method=${method ?? '-'} pet=${speaker.id}`);
  };

  const speakNarration = (method: string, narration: CuaNarration): void => {
    emit(narration.tierName, narration.text, method, false);
  };

  const scheduleDone = (): void => {
    clearDoneTimer();
    doneTimer = setTimeout(() => {
      doneTimer = null;
      if (activeOps > 0 || waiting) return;
      emit('done', DONE_TEXT, null, true);
    }, doneIdleMs);
    doneTimer.unref?.();
  };

  const rememberApp = (sessionId: string, appName: unknown): void => {
    if (sessionId === '' || typeof appName !== 'string') return;
    lastAppBySession.set(sessionId, appName);
    // 防止长会话泄漏：只留最近 64 条（Map 按插入顺序淘汰最早的）。
    if (lastAppBySession.size > 64) {
      const oldest = lastAppBySession.keys().next().value;
      if (oldest !== undefined) lastAppBySession.delete(oldest);
    }
  };

  const handleSubmit = (raw: unknown): void => {
    if (!raw || typeof raw !== 'object') return;
    const e = raw as {
      sessionId?: unknown;
      method?: unknown;
      target?: { appName?: unknown } | null;
      finished?: unknown;
    };
    const method = typeof e.method === 'string' ? e.method : '';
    if (method === '') return;
    const sessionId = typeof e.sessionId === 'string' ? e.sessionId : '';
    const appName = e.target && typeof e.target === 'object' ? e.target.appName : undefined;
    rememberApp(sessionId, appName);
    markActive();
    if (e.finished && typeof (e.finished as Promise<unknown>).then === 'function') {
      activeOps += 1;
      const settle = (): void => {
        activeOps = Math.max(0, activeOps - 1);
        scheduleDone();
      };
      (e.finished as Promise<unknown>).then(settle, settle);
    } else {
      scheduleDone();
    }
    // 读取 / 窗口类方法没有指针细节，submit 时就能叙事；指针 / 键鼠 / 文本类等 prepare。
    if (!isPrepareMethod(method)) {
      const narration = narrateOperation(method, undefined, appName);
      defer(() => speakNarration(method, narration));
    }
  };

  const handlePrepare = (raw: unknown): void => {
    if (!raw || typeof raw !== 'object') return;
    const e = raw as { sessionId?: unknown; method?: unknown; input?: unknown };
    const method = typeof e.method === 'string' ? e.method : '';
    if (method === '') return;
    const sessionId = typeof e.sessionId === 'string' ? e.sessionId : '';
    const appName = lastAppBySession.get(sessionId);
    markActive();
    // 只做纯计算（narrateOperation 只读文本长度 / 按键名），副作用延后到下一个宏任务。
    const narration = narrateOperation(method, e.input, appName);
    defer(() => speakNarration(method, narration));
  };

  const handlePaused = (): void => {
    waiting = true;
    markActive();
    emit('wait', WAIT_TEXT, null, true);
  };

  const handleResumed = (): void => {
    waiting = false;
    markActive();
  };

  const dispose = (): void => {
    clearDoneTimer();
  };

  const reset = (): void => {
    clearDoneTimer();
    activeOps = 0;
    externalRuns = 0;
    waiting = false;
    lastActivityAt = -Infinity;
    lastNarratedAt = -Infinity;
  };

  const beginExternal = (): void => {
    externalRuns += 1;
    markActive();
  };

  const endExternal = (done: boolean): void => {
    externalRuns = Math.max(0, externalRuns - 1);
    markActive();
    if (done) scheduleDone();
    else clearDoneTimer();
  };

  return {
    attach(ctx: unknown): () => void {
      const c = ctx as { on?: (event: string, handler: (...args: unknown[]) => void) => (() => void) | void } | null;
      if (!c || typeof c.on !== 'function') return dispose;
      const disposers: Array<() => void> = [];
      const sub = (event: string, handler: (...args: unknown[]) => void): void => {
        try {
          const d = c.on!(event, handler);
          if (typeof d === 'function') disposers.push(d);
        } catch {
          /* 旧版宿主没有该事件：少一类反应，不报错 */
        }
      };
      sub('cua/operation-submit', (event) => handleSubmit(event));
      // prepare 是 parallel 事件：回调本身只做同步轻量工作，返回 undefined 即放行。
      sub('cua/operation-prepare', (event) => handlePrepare(event));
      sub('agent/paused', () => handlePaused());
      sub('agent/resumed', () => handleResumed());
      return () => {
        for (const d of disposers) {
          try {
            d();
          } catch {
            /* 退订失败不影响卸载 */
          }
        }
        dispose();
      };
    },
    isActive(): boolean {
      return (
        waiting || activeOps > 0 || externalRuns > 0 || doneTimer !== null || now() - lastActivityAt < ACTIVE_TAIL_MS
      );
    },
    beginExternal,
    narrateExternal(tierName, text, method): void {
      emit(tierName, text, method, false);
    },
    endExternal,
    reset,
    dispose,
  };
}
