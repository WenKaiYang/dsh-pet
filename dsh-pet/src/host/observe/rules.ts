/**
 * 桌面观察的纯规则层：采样 → 场景、时段判断、应用名单匹配。
 *
 * 不碰状态与 IO，不读配置（调用方传入规范化后的配置）；输入输出纯函数，可脱离宿主单测。
 * @module dsh-pet/src/host/observe/rules
 */
import type { ObserveConfig } from '../../shared/types.ts';

/** 观察场景（写入 /state 的 observe.scene）。 */
export type ObserveScene = 'idle' | 'focus' | 'meeting' | 'distraction' | 'away';

/** 全部场景值（固定顺序，供状态校验与测试引用）。 */
export const OBSERVE_SCENES: readonly ObserveScene[] = ['idle', 'focus', 'meeting', 'distraction', 'away'];

/** 一次信号采样：只有识别场景需要的字段（窗口标题不进规则、不进状态）。 */
export interface ObserveSample {
  /** 前台进程名（可带 .exe 后缀）。 */
  readonly app: string;
  /** 系统空闲秒数（无输入时长）。 */
  readonly idleSeconds: number;
  /** 桌面是否已锁屏。 */
  readonly locked: boolean;
}

/** 默认的专注应用名单（小写；包含匹配）。配置段里没有这一项，专注判定用这份内置名单。 */
export const FOCUS_APPS: readonly string[] = [
  'code',
  'cursor',
  'idea64',
  'idea',
  'pycharm64',
  'pycharm',
  'webstorm64',
  'webstorm',
  'devenv',
  'sublime_text',
  'windowsterminal',
  'wt',
  'powershell',
  'pwsh',
  'cmd',
  'mintty',
  'terminal',
  'iterm',
  'gnome-terminal',
];

/** 应用名归一化：小写、去首尾空白、去掉 .exe 后缀。 */
export function normalizeApp(app: string): string {
  return app
    .trim()
    .toLowerCase()
    .replace(/\.exe$/, '');
}

/** 应用是否命中名单（名单项与进程名归一化后相等或互相包含）。 */
export function matchApp(app: string, list: readonly string[]): boolean {
  const a = normalizeApp(app);
  if (a === '') return false;
  for (const entry of list) {
    const e = normalizeApp(entry);
    if (e === '') continue;
    if (a === e || a.includes(e) || e.includes(a)) return true;
  }
  return false;
}

/** 该应用是否在排除名单里（命中则既不提醒也不参与场景判定）。 */
export function isExcludedApp(app: string, excludeApps: readonly string[]): boolean {
  return matchApp(app, excludeApps);
}

/** HH:MM → 当日分钟数（0–1439）；非法返回 null。 */
export function parseHhMm(value: string): number | null {
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** 本地时刻 → 当日分钟数。 */
export function minutesOfDay(now: Date): number {
  return now.getHours() * 60 + now.getMinutes();
}

/**
 * 是否处于静音时段（[开始, 结束]，HH:MM，可跨午夜；开始 === 结束视为没有静音时段）。
 *
 * @param now - 本地时间。
 * @param quietHours - 配置的起止时刻。
 */
export function isQuietHours(now: Date, quietHours: readonly [string, string]): boolean {
  const start = parseHhMm(quietHours[0]);
  const end = parseHhMm(quietHours[1]);
  if (start === null || end === null || start === end) return false;
  const t = minutesOfDay(now);
  return start < end ? t >= start && t < end : t >= start || t < end;
}

/** 是否处于深夜：本地时间达到 after 之后，或次日 06:00 之前（延续同一晚）。 */
export function isLateNight(now: Date, after: string): boolean {
  const afterMin = parseHhMm(after);
  if (afterMin === null) return false;
  const t = minutesOfDay(now);
  return t >= afterMin || t < 6 * 60;
}

/**
 * 场景分类（优先级：away > meeting > distraction > focus > idle）。
 *
 * @param sample - 当前采样。
 * @param cfg - 规范化后的观察配置。
 * @returns 场景值。
 */
export function classifyScene(sample: ObserveSample, cfg: ObserveConfig): ObserveScene {
  if (sample.locked) return 'away';
  if (cfg.rules.backFromAway.enabled && sample.idleSeconds >= cfg.rules.backFromAway.awaySeconds) return 'away';
  if (cfg.rules.meetingSilent.enabled && matchApp(sample.app, cfg.rules.meetingSilent.apps)) return 'meeting';
  if (cfg.rules.distraction.enabled && matchApp(sample.app, cfg.rules.distraction.apps)) return 'distraction';
  if (cfg.signals.window && matchApp(sample.app, FOCUS_APPS)) return 'focus';
  return 'idle';
}
