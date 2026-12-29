import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import type { ObserveConfig } from '../../shared/types.ts';
import { OBSERVE_DEFAULTS } from './config.ts';
import { createObserveReactor, OBSERVE_TIER } from './reactor.ts';
import type { ObserveSample } from './rules.ts';

const FOCUS: ObserveSample = { app: 'Code.exe', idleSeconds: 1, locked: false };
const IDLE: ObserveSample = { app: 'notepad.exe', idleSeconds: 1, locked: false };
const AWAY: ObserveSample = { app: '', idleSeconds: 700, locked: false };

function cfgWith(overrides: Partial<ObserveConfig>): ObserveConfig {
  return {
    ...OBSERVE_DEFAULTS,
    ...overrides,
    signals: { ...OBSERVE_DEFAULTS.signals },
    quietHours: [...OBSERVE_DEFAULTS.quietHours] as [string, string],
    excludeApps: [...OBSERVE_DEFAULTS.excludeApps],
    rules: {
      breakReminder: { ...OBSERVE_DEFAULTS.rules.breakReminder },
      lateNight: { ...OBSERVE_DEFAULTS.rules.lateNight },
      distraction: { ...OBSERVE_DEFAULTS.rules.distraction, apps: [...OBSERVE_DEFAULTS.rules.distraction.apps] },
      meetingSilent: { ...OBSERVE_DEFAULTS.rules.meetingSilent, apps: [...OBSERVE_DEFAULTS.rules.meetingSilent.apps] },
      backFromAway: { ...OBSERVE_DEFAULTS.rules.backFromAway },
      ...overrides.rules,
    },
  };
}

// 白天正午起算，避免深夜规则干扰
const T0 = new Date(2026, 11, 29, 12, 0, 0).getTime();
const MIN = 60_000;

describe('observe/reactor —— 场景与规则冷却', () => {
  test('专注满 focusMinutes 触发一次 break，冷却内不重复', () => {
    const cfg = cfgWith({});
    const r = createObserveReactor({ config: () => cfg });
    const first = r.onSample({ sample: FOCUS, now: T0, muted: false });
    assert.equal(first.scene, 'focus');
    assert.equal(first.sceneChanged, true);
    assert.deepEqual(first.events, []);

    const before = r.onSample({ sample: FOCUS, now: T0 + 49 * MIN, muted: false });
    assert.deepEqual(before.events, []);

    const at50 = r.onSample({ sample: FOCUS, now: T0 + 50 * MIN, muted: false });
    assert.deepEqual(
      at50.events.map((e) => e.rule),
      ['break'],
    );
    assert.equal(at50.events[0].tier, OBSERVE_TIER.break);

    const at55 = r.onSample({ sample: FOCUS, now: T0 + 55 * MIN, muted: false });
    assert.deepEqual(at55.events, []);

    const at100 = r.onSample({ sample: FOCUS, now: T0 + 100 * MIN, muted: false });
    assert.deepEqual(
      at100.events.map((e) => e.rule),
      ['break'],
    );
  });

  test('muted（睡觉 / 锁占用）期间不触发，解除后补发', () => {
    const cfg = cfgWith({});
    const r = createObserveReactor({ config: () => cfg });
    r.onSample({ sample: FOCUS, now: T0, muted: false });
    const muted = r.onSample({ sample: FOCUS, now: T0 + 50 * MIN, muted: true });
    assert.deepEqual(muted.events, []);
    const resumed = r.onSample({ sample: FOCUS, now: T0 + 51 * MIN, muted: false });
    assert.deepEqual(
      resumed.events.map((e) => e.rule),
      ['break'],
    );
  });

  test('离开后回来触发一次 back', () => {
    const cfg = cfgWith({});
    const r = createObserveReactor({ config: () => cfg });
    r.onSample({ sample: FOCUS, now: T0, muted: false });
    const away = r.onSample({ sample: AWAY, now: T0 + MIN, muted: false });
    assert.equal(away.scene, 'away');
    const back = r.onSample({ sample: IDLE, now: T0 + 2 * MIN, muted: false });
    assert.equal(back.scene, 'idle');
    assert.deepEqual(
      back.events.map((e) => e.rule),
      ['back'],
    );
    assert.equal(back.events[0].tier, OBSERVE_TIER.back);
    const again = r.onSample({ sample: IDLE, now: T0 + 3 * MIN, muted: false });
    assert.deepEqual(again.events, []);
  });

  test('摸鱼只在切入 distraction 时触发，并受冷却约束', () => {
    const cfg = cfgWith({
      rules: {
        ...OBSERVE_DEFAULTS.rules,
        distraction: { enabled: true, apps: ['steam'], cooldownMinutes: 30 },
        lateNight: { ...OBSERVE_DEFAULTS.rules.lateNight, enabled: false },
      },
    });
    const r = createObserveReactor({ config: () => cfg });
    const STEAM: ObserveSample = { app: 'steam.exe', idleSeconds: 1, locked: false };
    const first = r.onSample({ sample: STEAM, now: T0, muted: false });
    assert.deepEqual(
      first.events.map((e) => e.rule),
      ['distraction'],
    );
    // 同一场景内再来不重复
    const second = r.onSample({ sample: STEAM, now: T0 + MIN, muted: false });
    assert.deepEqual(second.events, []);
    // 离开再回来：冷却内不触发
    r.onSample({ sample: IDLE, now: T0 + 2 * MIN, muted: false });
    const third = r.onSample({ sample: STEAM, now: T0 + 3 * MIN, muted: false });
    assert.deepEqual(third.events, []);
    // 冷却过后再切入触发
    r.onSample({ sample: IDLE, now: T0 + 40 * MIN, muted: false });
    const fourth = r.onSample({ sample: STEAM, now: T0 + 41 * MIN, muted: false });
    assert.deepEqual(
      fourth.events.map((e) => e.rule),
      ['distraction'],
    );
  });

  test('深夜提醒：after 之后触发一次，冷却 4 小时', () => {
    const cfg = cfgWith({});
    const r = createObserveReactor({ config: () => cfg });
    const night = new Date(2026, 11, 29, 23, 40, 0).getTime();
    const first = r.onSample({ sample: IDLE, now: night, muted: false });
    assert.deepEqual(
      first.events.map((e) => e.rule),
      ['lateNight'],
    );
    const second = r.onSample({ sample: IDLE, now: night + 10 * MIN, muted: false });
    assert.deepEqual(second.events, []);
  });

  test('会议场景强制静默：不触发任何规则，离开会议后补发', () => {
    const cfg = cfgWith({});
    const r = createObserveReactor({ config: () => cfg });
    const night = new Date(2026, 11, 29, 23, 40, 0).getTime();
    const meeting: ObserveSample = { app: 'Teams.exe', idleSeconds: 1, locked: false };
    const inMeeting = r.onSample({ sample: meeting, now: night, muted: false });
    assert.equal(inMeeting.scene, 'meeting');
    assert.deepEqual(inMeeting.events, []);
    // 离开会议后深夜提醒仍按冷却补发一次
    const after = r.onSample({ sample: IDLE, now: night + MIN, muted: false });
    assert.deepEqual(
      after.events.map((e) => e.rule),
      ['lateNight'],
    );
  });

  test('离开后直接进入会议场景不触发回来问候', () => {
    const cfg = cfgWith({});
    const r = createObserveReactor({ config: () => cfg });
    r.onSample({ sample: AWAY, now: T0, muted: false });
    const meeting = r.onSample({
      sample: { app: 'Teams.exe', idleSeconds: 1, locked: false },
      now: T0 + MIN,
      muted: false,
    });
    assert.equal(meeting.scene, 'meeting');
    assert.deepEqual(meeting.events, []);
  });
});
