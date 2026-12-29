import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { OBSERVE_DEFAULTS } from './config.ts';
import { classifyScene, isExcludedApp, isLateNight, isQuietHours, matchApp, parseHhMm } from './rules.ts';

describe('observe/rules —— 应用匹配、时段与场景分类', () => {
  test('matchApp：大小写、.exe 后缀与包含匹配', () => {
    assert.equal(matchApp('Code.exe', ['code']), true);
    assert.equal(matchApp('ms-teams.exe', ['teams']), true);
    assert.equal(matchApp('notepad.exe', ['code']), false);
    assert.equal(matchApp('', ['code']), false);
    assert.equal(isExcludedApp('KeePassXC.exe', ['KeePassXC']), true);
  });

  test('parseHhMm 与静音时段（可跨午夜，起止相同视为不静音）', () => {
    assert.equal(parseHhMm('23:30'), 23 * 60 + 30);
    assert.equal(parseHhMm('bad'), null);
    const at = (h: number, m = 0) => new Date(2026, 11, 29, h, m);
    assert.equal(isQuietHours(at(23, 30), ['23:00', '08:00']), true);
    assert.equal(isQuietHours(at(2), ['23:00', '08:00']), true);
    assert.equal(isQuietHours(at(12), ['23:00', '08:00']), false);
    assert.equal(isQuietHours(at(12), ['08:00', '12:00']), false);
    assert.equal(isQuietHours(at(9), ['08:00', '12:00']), true);
    assert.equal(isQuietHours(at(23), ['08:00', '08:00']), false);
  });

  test('isLateNight：after 之后或次日 06:00 之前', () => {
    assert.equal(isLateNight(new Date(2026, 11, 29, 23, 45), '23:30'), true);
    assert.equal(isLateNight(new Date(2026, 11, 29, 23, 0), '23:30'), false);
    assert.equal(isLateNight(new Date(2026, 11, 29, 2, 0), '23:30'), true);
    assert.equal(isLateNight(new Date(2026, 11, 29, 12, 0), '23:30'), false);
  });

  test('classifyScene 优先级：away > meeting > distraction > focus > idle', () => {
    const cfg = {
      ...OBSERVE_DEFAULTS,
      rules: {
        ...OBSERVE_DEFAULTS.rules,
        distraction: { ...OBSERVE_DEFAULTS.rules.distraction, enabled: true, apps: ['steam'] },
      },
    };
    const cls = (app: string, idleSeconds = 0, locked = false) => classifyScene({ app, idleSeconds, locked }, cfg);
    assert.equal(cls('Code.exe', 0, true), 'away');
    assert.equal(cls('Code.exe', 600), 'away');
    assert.equal(cls('ms-teams.exe'), 'meeting');
    assert.equal(cls('steam.exe'), 'distraction');
    assert.equal(cls('Code.exe'), 'focus');
    assert.equal(cls('notepad.exe'), 'idle');
    // 关掉会议静音后不再判成 meeting
    const off = { ...cfg, rules: { ...cfg.rules, meetingSilent: { ...cfg.rules.meetingSilent, enabled: false } } };
    assert.equal(classifyScene({ app: 'Zoom.exe', idleSeconds: 0, locked: false }, off), 'idle');
  });
});
