/**
 * 代操作安全策略：密码管理器 / 银行 / 支付类应用与任务文本默认拒绝。
 *
 * 复用 CUA 叙事的敏感名单并补充中文银行 / 支付关键词；匹配前统一小写去空白。
 * 不读配置、不做 IO：拒绝判断是纯函数，便于单测与在 CUA 事件回调里同步执行。
 * @module dsh-pet/src/host/agent/policy
 */
import { isSensitiveApp as isCuaSensitiveApp } from '../cua/narrate.ts';

/** 额外敏感关键词（中文系统 / 银行 / 支付类应用名与任务文本用词）。 */
const EXTRA_SENSITIVE_KEYWORDS: readonly string[] = [
  '网银',
  '银行',
  '支付宝',
  '微信支付',
  'pay',
  '银行管家',
  '凭证',
  'keychain',
  'credential',
  '密码管理器',
  '密码管理',
  // Windows 提权 / 锁屏 / 安全中心等系统安全界面：前台命中直接中止，不尝试操作。
  'consent',
  'logonui',
  'lockapp',
  'securityhealth',
  'credentialui',
];

/** 应用名归一化。 */
function norm(value: string): string {
  return value.trim().toLowerCase();
}

/**
 * 应用名是否属于默认拒绝委托的敏感应用。
 *
 * @param app - 前台 / CUA 目标应用名。
 * @returns 命中返回 true。
 */
export function isSensitiveDelegationApp(app: unknown): boolean {
  if (typeof app !== 'string') return false;
  const a = norm(app);
  if (a === '') return false;
  if (isCuaSensitiveApp(a)) return true;
  return EXTRA_SENSITIVE_KEYWORDS.some((entry) => a.includes(entry));
}

/**
 * 任务文本是否显式提到敏感应用 / 银行 / 支付（提前拒绝，不把任务发给 Agent）。
 *
 * @param text - 用户输入的任务原文。
 * @returns 命中返回 true。
 */
export function isSensitiveTaskText(text: string): boolean {
  const t = norm(text);
  if (t === '') return false;
  if (isCuaSensitiveApp(t)) return true;
  return EXTRA_SENSITIVE_KEYWORDS.some((entry) => t.includes(entry));
}
