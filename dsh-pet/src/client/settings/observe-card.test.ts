/**
 * 桌面观察卡的契约测试：展示项齐全、开关回传对应规则键、输入联动字段与恢复默认。
 *
 * 卡片只改本地 draft（onChange 返回新对象），不直接写盘；这里只钉住回传形状。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { jsx } from 'react/jsx-runtime';

import { makeObserveCard, type ObserveCardProps } from './observe-card.ts';
import { cloneObserveDefaults } from '../../shared/observe.ts';

interface Node {
  tag: string;
  props: Record<string, unknown>;
}

const h = ((tag: unknown, props: Record<string, unknown>) => ({ tag, props })) as unknown as typeof jsx;
const ObserveCard = makeObserveCard({ h, t: (key: string) => key } as never);

function flatten(node: unknown): Node[] {
  if (node === null || node === undefined || typeof node === 'string') return [];
  if (Array.isArray(node)) return node.flatMap(flatten);
  const element = node as Node;
  return [element, ...flatten(element.props?.children)];
}

function render(overrides: Partial<ObserveCardProps> = {}): { nodes: Node[]; changes: unknown[] } {
  const changes: unknown[] = [];
  const props: ObserveCardProps = {
    busy: false,
    value: cloneObserveDefaults(),
    onChange: (next) => changes.push(next),
    defaults: cloneObserveDefaults(),
    onReset: (next) => changes.push(next),
    ...overrides,
  };
  return { nodes: flatten(ObserveCard(props)), changes };
}

const boxes = (nodes: Node[]): Node[] => nodes.filter((n) => n.tag === 'input' && n.props.type === 'checkbox');
const texts = (nodes: Node[]): Node[] => nodes.filter((n) => n.tag === 'input' && n.props.type === 'text');

describe('ObserveCard —— 展示与回传', () => {
  test('三个开关 + 五条规则，勾选态来自 value', () => {
    const value = cloneObserveDefaults();
    value.enabled = true;
    value.signals.screen = true;
    value.rules.breakReminder.enabled = false;
    value.rules.distraction.enabled = true;
    const { nodes } = render({ value });
    const found = boxes(nodes);
    assert.equal(found.length, 8);
    assert.deepEqual(
      found.map((b) => b.props.checked),
      [true, true, true, false, true, true, true, true],
    );
  });

  test('切换规则只改对应规则的 enabled，且不共享嵌套对象', () => {
    const value = cloneObserveDefaults();
    const { nodes, changes } = render({ value });
    const ruleBoxes = boxes(nodes).slice(3);
    (ruleBoxes[2].props.onChange as (e: { target: { checked: boolean } }) => void)({ target: { checked: true } });
    const next = changes[0] as ReturnType<typeof cloneObserveDefaults>;
    assert.equal(next.rules.distraction.enabled, true);
    assert.equal(next.rules.breakReminder.enabled, true);
    assert.notEqual(next.rules, value.rules, 'reducer 应构造新对象');
    assert.notEqual(next.rules.distraction, value.rules.distraction, '被改的规则应构造新对象');
  });

  test('静音时段与排除名单输入回传归一化后的数组', () => {
    const { nodes, changes } = render();
    const [start, end, exclude] = texts(nodes);
    (start.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: ' 22:30 ' } });
    (end.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: '07:15' } });
    (exclude.props.onChange as (e: { target: { value: string } }) => void)({ target: { value: 'Foo, Bar，\nBaz' } });
    const quiet = changes[0] as ReturnType<typeof cloneObserveDefaults>;
    assert.deepEqual(quiet.quietHours, ['22:30', '08:00']);
    const quiet2 = changes[1] as ReturnType<typeof cloneObserveDefaults>;
    assert.deepEqual(quiet2.quietHours, ['23:00', '07:15']);
    const list = changes[2] as ReturnType<typeof cloneObserveDefaults>;
    assert.deepEqual(list.excludeApps, ['Foo', 'Bar', 'Baz']);
  });

  test('恢复默认：有 defaults 时回传其副本，无 defaults 时按钮禁用', () => {
    const defaults = cloneObserveDefaults();
    const { nodes, changes } = render({ defaults });
    const button = nodes.find((n) => n.tag === 'button');
    assert.ok(button);
    (button.props.onClick as () => void)();
    assert.deepEqual(changes[0], defaults);
    assert.notEqual(changes[0], defaults);

    const noDefaults = render({ defaults: null });
    const button2 = noDefaults.nodes.find((n) => n.tag === 'button');
    assert.equal(button2?.props.disabled, true);
  });
});
