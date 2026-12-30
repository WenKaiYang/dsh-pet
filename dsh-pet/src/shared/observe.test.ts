/**
 * 桌面观察共享读取的契约测试：客户端从 /state 收窄 observe 叶子，
 * 非法形状返回 null（跳过这一拍），缺字段回落安全默认。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { readObserveState } from './observe.ts';

describe('readObserveState —— /state 的 observe 叶子收窄', () => {
  test('非法形状返回 null（调用方跳过这一拍）', () => {
    assert.equal(readObserveState(null), null);
    assert.equal(readObserveState(undefined), null);
    assert.equal(readObserveState('x'), null);
    assert.equal(readObserveState([]), null);
    assert.equal(readObserveState(42), null);
  });

  test('完整形状原样收下，含 vision.intervalMinutes', () => {
    const view = readObserveState({
      enabled: true,
      active: true,
      scene: 'focus',
      since: 1234,
      signals: { window: true, idle: true, screen: true },
      vision: { intervalMinutes: 12 },
    });
    assert.deepEqual(view, {
      enabled: true,
      active: true,
      scene: 'focus',
      since: 1234,
      signals: { window: true, idle: true, screen: true },
      vision: { intervalMinutes: 12 },
    });
  });

  test('缺字段 / 错类型回落安全默认（不抛、不把非布尔当 true）', () => {
    const view = readObserveState({ enabled: 'yes', signals: { screen: 1 }, vision: { intervalMinutes: -5 } });
    assert.deepEqual(view, {
      enabled: false,
      active: false,
      scene: 'idle',
      since: 0,
      signals: { window: false, idle: false, screen: false },
      vision: { intervalMinutes: 0 },
    });
  });
});
