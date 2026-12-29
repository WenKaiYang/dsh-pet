import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { readJsonc } from '../config/jsonc.ts';
import {
  OBSERVE_DEFAULTS,
  isValidHhMm,
  normalizeObserveConfig,
  observeConfigOf,
  parseObserveConfig,
} from './config.ts';

describe('observe/config —— 默认值、读取与白名单校验', () => {
  test('内置默认值与 assets/config.jsonc 的 observe 段逐字段一致', () => {
    const path = fileURLToPath(new URL('../../../assets/config.jsonc', import.meta.url));
    const parsed = readJsonc(path);
    assert.ok(parsed, '默认配置应可解析');
    assert.deepEqual(parsed.observe, OBSERVE_DEFAULTS);
  });

  test('缺省字段补默认；非法字段回落并告警', () => {
    const warnings: string[] = [];
    const cfg = normalizeObserveConfig({ enabled: true, pollMs: -1, quietHours: ['25:00', '08:00'] }, (m) =>
      warnings.push(m),
    );
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.pollMs, OBSERVE_DEFAULTS.pollMs);
    assert.deepEqual(cfg.quietHours, OBSERVE_DEFAULTS.quietHours);
    assert.ok(warnings.length >= 2);
  });

  test('pollMs 低于 500 夹到 500；非对象整体回默认', () => {
    assert.equal(normalizeObserveConfig({ pollMs: 10 }).pollMs, 500);
    assert.deepEqual(normalizeObserveConfig('oops'), OBSERVE_DEFAULTS);
    assert.deepEqual(observeConfigOf(undefined), OBSERVE_DEFAULTS);
  });

  test('parseObserveConfig 接受合法局部配置并补全，拒绝类型错误', () => {
    const ok = parseObserveConfig({ enabled: true, rules: { breakReminder: { focusMinutes: 30 } } });
    assert.ok(ok !== null);
    assert.equal(ok.enabled, true);
    assert.equal(ok.rules.breakReminder.focusMinutes, 30);
    assert.equal(ok.rules.breakReminder.cooldownMinutes, OBSERVE_DEFAULTS.rules.breakReminder.cooldownMinutes);
    assert.equal(parseObserveConfig({ enabled: 'yes' }), null);
    assert.equal(parseObserveConfig({ signals: { window: 1 } }), null);
    assert.equal(parseObserveConfig({ quietHours: ['23:00'] }), null);
    assert.equal(parseObserveConfig({ rules: { lateNight: { after: '99:99' } } }), null);
    assert.equal(parseObserveConfig(null), null);
  });

  test('isValidHhMm 只认 00:00–23:59', () => {
    assert.equal(isValidHhMm('00:00'), true);
    assert.equal(isValidHhMm('23:59'), true);
    assert.equal(isValidHhMm('9:05'), true);
    assert.equal(isValidHhMm('24:00'), false);
    assert.equal(isValidHhMm('23:60'), false);
  });

  test('vision 分频与超时：越界夹取，非法回落默认并告警；parse 拒绝类型错误', () => {
    const warnings: string[] = [];
    const clamped = normalizeObserveConfig(
      { vision: { timeoutMs: 100, intervalMinutes: 99999, maxPerHour: 999 } },
      (m) => warnings.push(m),
    );
    assert.deepEqual(clamped.vision, { timeoutMs: 1000, intervalMinutes: 1440, maxPerHour: 60 });
    const fallback = normalizeObserveConfig({ vision: { timeoutMs: 'fast' } }, (m) => warnings.push(m));
    assert.deepEqual(fallback.vision, OBSERVE_DEFAULTS.vision);
    assert.ok(warnings.length > 0);
    const parsed = parseObserveConfig({ vision: { timeoutMs: 5000, maxPerHour: 3 } });
    assert.deepEqual(parsed?.vision, { timeoutMs: 5000, intervalMinutes: 5, maxPerHour: 3 });
    assert.equal(parseObserveConfig({ vision: { timeoutMs: 0 } }), null);
    assert.equal(parseObserveConfig({ vision: 'fast' }), null);
  });
});
