/**
 * CUA 操作叙事：把 `cua/operation-*` 事件的方法名与输入翻译成中文短语 + 动画档位。
 *
 * 纯函数、无状态、无 IO；`typeText` / `paste` 只取文本长度，**绝不返回、记录或播报原文本**。
 * 敏感应用（密码管理器 / 银行 / 支付）不展示应用名，只给泛化说法。
 * @module dsh-pet/src/host/cua/narrate
 */

/** 动画档位顺序（索引与 animations.events.cua 数组一一对应，追加新档只能放到末尾）。 */
export const CUA_TIER_ORDER = ['think', 'act', 'type', 'window', 'wait', 'done', 'error'] as const;

/** 档位名。 */
export type CuaTierName = (typeof CUA_TIER_ORDER)[number];

/** 档位名 → 数组下标。 */
export const CUA_TIER: Readonly<Record<CuaTierName, number>> = Object.fromEntries(
  CUA_TIER_ORDER.map((name, index) => [name, index]),
) as Record<CuaTierName, number>;

/** 缺素材时的回落动画（顺序 = CUA_TIER_ORDER）。 */
export const CUA_FALLBACK_ANIMS: readonly string[] = [
  '工作状态-思考冒泡',
  '原地敲击桌面互动',
  '写代码',
  '女仆屈膝礼仪',
  '工作状态-原地踱步张望',
  '工作状态-雀跃庆祝',
  '工作状态-垂头叹气冒汗',
];

/** 敏感应用（小写包含匹配）：即使 CUA 事件里带了应用名也不展示。 */
export const SENSITIVE_APPS: readonly string[] = [
  '1password',
  'keepass',
  'bitwarden',
  'enpass',
  'dashlane',
  'lastpass',
  'windows security',
  'bitlocker',
  'bank',
  'alipay',
  'paypal',
  'wallet',
];

/** 一次操作的叙事结论。 */
export interface CuaNarration {
  /** 动画档位下标（对应 animations.events.cua）。 */
  readonly tier: number;
  /** 档位名。 */
  readonly tierName: CuaTierName;
  /** 气泡 / 语音文案（已脱敏，不含输入文本）。 */
  readonly text: string;
}

/** 只靠 submit 就能叙事的方法（读取类 + 窗口类，不需要等待 prepare 的输入细节）。 */
const SUBMIT_METHODS: Readonly<Record<string, string>> = {
  getAccessibilityTree: '读一下界面',
  getState: '看一眼界面',
  getScreenshot: '截个图看看',
  getCapabilities: '看看能做什么',
  listApps: '看看有哪些应用',
  findApps: '找一下应用',
  getWindows: '看看窗口',
  getActionSchema: '查一下动作',
  getApp: '选一下应用',
  activate: '切到目标窗口',
  show: '恢复窗口',
  launch: '打开应用',
  launchApp: '打开应用',
};

/** 需要 prepare 细节（输入类型）的指针 / 键鼠 / 文本方法。 */
const PREPARE_METHODS: Readonly<Record<string, string>> = {
  mouseMove: '挪一下鼠标',
  click: '点一下',
  drag: '拖一下',
  scroll: '滚一下',
  toggleMouse: '按住鼠标',
  typeText: '敲点字',
  paste: '粘贴点内容',
  pressKey: '按一下键',
  sendKeyEvent: '按一下键',
  setValue: '填一下内容',
  selectText: '选中一段文字',
  invoke: '点一下控件',
  performAction: '执行一个操作',
};

/** 该方法是否要等 prepare 事件带输入细节再叙事（指针 / 键鼠 / 文本类）。 */
export function isPrepareMethod(method: string): boolean {
  return PREPARE_METHODS[method] !== undefined;
}

/** 应用名是否命中敏感名单。 */
export function isSensitiveApp(app: string): boolean {
  const a = app.trim().toLowerCase();
  if (a === '') return false;
  return SENSITIVE_APPS.some((entry) => a.includes(entry));
}

/**
 * 可展示的应用名：去控制字符、限制长度、敏感应用返回 undefined。
 *
 * @param raw - 事件里的 appName。
 * @returns 可安全放进气泡与语音的名字；不可展示时 undefined。
 */
export function displayAppName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  // 去掉控制字符（防换行/终端转义混进气泡）；用码点过滤避开 no-control-regex
  const cleaned = [...raw]
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code >= 0x20 && code !== 0x7f;
    })
    .join('')
    .trim();
  if (cleaned === '') return undefined;
  if (isSensitiveApp(cleaned)) return undefined;
  return [...cleaned].slice(0, 32).join('');
}

/** 文本类输入只取长度（码点数）；非文本输入返回 null。 */
function textLengthOf(input: unknown): number | null {
  if (!input || typeof input !== 'object') return null;
  const i = input as { type?: unknown; text?: unknown };
  if (i.type !== 'text' || typeof i.text !== 'string') return null;
  return [...i.text].length;
}

/** 安全按键名：只放行短标识符（不含空格与控制字符），否则不展示具体键名。 */
function keyLabelOf(input: unknown): string | undefined {
  if (!input || typeof input !== 'object') return undefined;
  const i = input as { type?: unknown; key?: unknown; modifiers?: unknown };
  if (i.type !== 'key' || typeof i.key !== 'string') return undefined;
  const mods = Array.isArray(i.modifiers)
    ? i.modifiers.filter((m): m is string => typeof m === 'string' && /^[A-Za-z0-9]{1,12}$/.test(m))
    : [];
  const key = i.key;
  if (!/^[A-Za-z0-9+_-]{1,16}$/.test(key)) return undefined;
  const combo = [...mods, key].join('+');
  return combo.length <= 32 ? combo : undefined;
}

/**
 * 把一次 CUA 操作翻译成语义化的短语与档位。
 *
 * @param method - `cua/operation-*` 事件里的方法名。
 * @param input - prepare 事件里的输入描述（可选）；文本内容只取长度。
 * @param appName - 目标应用名（可选）；敏感应用自动忽略。
 * @returns 档位与已脱敏文案。
 */
export function narrateOperation(method: string, input?: unknown, appName?: unknown): CuaNarration {
  const app = displayAppName(appName);
  const appPart = app === undefined ? '' : app;
  const inApp = (action: string): string => (appPart === '' ? action : `在「${appPart}」里${action}`);

  const submitPhrase = SUBMIT_METHODS[method];
  if (submitPhrase !== undefined) {
    const isWindow = method === 'activate' || method === 'show' || method === 'launch' || method === 'launchApp';
    let text: string;
    if (isWindow && appPart !== '') {
      text =
        method === 'activate'
          ? `切到「${appPart}」`
          : method === 'show'
            ? `恢复「${appPart}」窗口`
            : `打开「${appPart}」`;
    } else if (isWindow) {
      text = submitPhrase;
    } else {
      text = inApp(submitPhrase);
    }
    return { tier: CUA_TIER.think, tierName: 'think', text };
  }

  if (PREPARE_METHODS[method] !== undefined) {
    const base = PREPARE_METHODS[method];
    let action = base;
    if (method === 'typeText') {
      const len = textLengthOf(input);
      if (len !== null) action = `敲 ${len} 个字`;
      return { tier: CUA_TIER.type, tierName: 'type', text: inApp(action) };
    }
    if (method === 'paste') {
      const len = textLengthOf(input);
      if (len !== null) action = `粘贴 ${len} 个字`;
      return { tier: CUA_TIER.type, tierName: 'type', text: inApp(action) };
    }
    if (method === 'pressKey' || method === 'sendKeyEvent') {
      const combo = keyLabelOf(input);
      if (combo !== undefined) action = `按 ${combo}`;
      return { tier: CUA_TIER.type, tierName: 'type', text: inApp(action) };
    }
    if (method === 'setValue' || method === 'selectText') {
      return { tier: CUA_TIER.type, tierName: 'type', text: inApp(action) };
    }
    return { tier: CUA_TIER.act, tierName: 'act', text: inApp(action) };
  }

  return { tier: CUA_TIER.act, tierName: 'act', text: inApp('操作电脑') };
}
