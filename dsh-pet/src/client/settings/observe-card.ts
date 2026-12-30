/**
 * 桌面观察卡（main 条目顶层 `observe` 段）：总开关、朗读开关、视觉理解开关、静音时段、排除名单与各规则开关。
 * 只改本地状态，随「保存」整包写入；默认关闭、默认不截屏；视觉理解的周期与上限在配置里调。
 * @module dsh-pet/src/client/settings/observe-card
 */
import type { FunctionComponent } from 'react';
import type { ObserveConfig, ObserveRuleConfigs } from '../../shared/types.ts';
import type { SettingsRuntime } from './runtime.ts';
import { INPUT_CLASS, makeUiKit } from './ui.ts';

/** 可开关的规则键（与 ObserveRuleConfigs 的键一致）。 */
type RuleKey = keyof ObserveRuleConfigs;

/** 规则开关的展示顺序与文案键。 */
const RULES: readonly { key: RuleKey; label: string; hint: string }[] = [
  { key: 'breakReminder', label: 'observeRuleBreak', hint: 'observeRuleBreakHint' },
  { key: 'lateNight', label: 'observeRuleLateNight', hint: 'observeRuleLateNightHint' },
  { key: 'distraction', label: 'observeRuleDistraction', hint: 'observeRuleDistractionHint' },
  { key: 'meetingSilent', label: 'observeRuleMeeting', hint: 'observeRuleMeetingHint' },
  { key: 'backFromAway', label: 'observeRuleBack', hint: 'observeRuleBackHint' },
];

/** 桌面观察卡的输入。 */
export interface ObserveCardProps {
  /** 保存中或配置未就绪时禁用全部输入。 */
  readonly busy: boolean;
  /** 当前观察配置（缺字段已由 mergeObserveDefaults 补齐）。 */
  readonly value: ObserveConfig;
  /** 整体替换观察配置（纯函数，调用方构造新对象）。 */
  readonly onChange: (next: ObserveConfig) => void;
  /** 内置默认值；读不到时「恢复默认」按钮禁用。 */
  readonly defaults: ObserveConfig | null;
  /** 恢复默认：外壳先弹确认，确认后填表并立即保存。 */
  readonly onReset: (next: ObserveConfig) => void;
}

/** 把逗号分隔文本拆成去空白的名单。 */
function splitList(text: string): string[] {
  return text
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter((item) => item !== '');
}

/**
 * 造桌面观察卡。
 *
 * @param rt - 注入的 react 能力与翻译函数。
 * @returns 卡片组件。
 */
export function makeObserveCard(rt: SettingsRuntime): FunctionComponent<ObserveCardProps> {
  const { h, t } = rt;
  const { cardHead, field, resetButton, toggleCell } = makeUiKit({ h, t });

  return function ObserveCard(props: ObserveCardProps) {
    const { busy, value } = props;
    const set = (patch: Partial<ObserveConfig>): void => props.onChange({ ...value, ...patch });
    const setRule = (key: RuleKey, enabled: boolean): void =>
      props.onChange({ ...value, rules: { ...value.rules, [key]: { ...value.rules[key], enabled } } });
    const setQuiet = (index: 0 | 1, text: string): void => {
      const next: [string, string] = [value.quietHours[0], value.quietHours[1]];
      next[index] = text.trim();
      set({ quietHours: next });
    };

    return h('div', {
      className: 'dsh-pet-cfg__card',
      children: [
        cardHead(
          t('observeTitle'),
          t('observeHint'),
          resetButton(
            () => {
              if (props.defaults !== null) props.onReset({ ...props.defaults });
            },
            busy || props.defaults === null,
          ),
        ),
        h('div', {
          className: 'dsh-pet-cfg__globalGroup',
          children: [
            h('div', {
              key: 'items',
              className: 'dsh-pet-cfg__globalItems',
              children: [
                h('div', {
                  key: 'enabled',
                  className: 'dsh-pet-cfg__globalItem',
                  children: toggleCell(t('observeEnabled'), value.enabled, busy, (v) => set({ enabled: v })),
                }),
                h('div', {
                  key: 'speak',
                  className: 'dsh-pet-cfg__globalItem',
                  children: toggleCell(t('observeSpeak'), value.speak, busy, (v) => set({ speak: v })),
                }),
                h('div', {
                  key: 'vision',
                  className: 'dsh-pet-cfg__globalItem',
                  children: toggleCell(t('observeVision'), value.signals.screen, busy, (v) =>
                    set({ signals: { ...value.signals, screen: v } }),
                  ),
                }),
              ],
            }),
          ],
        }),
        field(
          t('observeQuietLabel'),
          h('div', {
            className: 'dsh-pet-cfg__row',
            children: [
              h('input', {
                key: 'from',
                type: 'text',
                className: INPUT_CLASS,
                value: value.quietHours[0],
                maxLength: 5,
                placeholder: '23:00',
                disabled: busy,
                'aria-label': t('observeQuietLabel') + ' start',
                onChange: (e: { target: { value: string } }) => setQuiet(0, e.target.value),
              }),
              h('input', {
                key: 'to',
                type: 'text',
                className: INPUT_CLASS,
                value: value.quietHours[1],
                maxLength: 5,
                placeholder: '08:00',
                disabled: busy,
                'aria-label': t('observeQuietLabel') + ' end',
                onChange: (e: { target: { value: string } }) => setQuiet(1, e.target.value),
              }),
            ],
          }),
          t('observeQuietHint'),
        ),
        field(
          t('observeExcludeLabel'),
          h('input', {
            type: 'text',
            className: INPUT_CLASS,
            value: value.excludeApps.join(', '),
            disabled: busy,
            onChange: (e: { target: { value: string } }) => set({ excludeApps: splitList(e.target.value) }),
          }),
          t('observeExcludeHint'),
        ),
        h('div', {
          className: 'dsh-pet-cfg__globalGroup',
          children: [
            h('div', { key: 'title', className: 'dsh-pet-cfg__globalGroupTitle', children: t('observeRulesTitle') }),
            h('div', {
              key: 'items',
              className: 'dsh-pet-cfg__globalItems',
              children: RULES.map((rule) =>
                h('div', {
                  key: rule.key,
                  className: 'dsh-pet-cfg__globalItem',
                  children: toggleCell(t(rule.label), value.rules[rule.key].enabled, busy, (v) => setRule(rule.key, v)),
                }),
              ),
            }),
          ],
        }),
      ],
    });
  };
}
