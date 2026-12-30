import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ConfigPaths } from '../config/constants.ts';
import type { FileLogger } from '../log-file.ts';
import type { LockStore } from '../lock.ts';
import type { SleepStore } from '../sleep.ts';
import { PollStateStore } from '../state.ts';
import { OBSERVE_DEFAULTS } from './config.ts';
import { createObserveService } from './service.ts';

const defaultFile = fileURLToPath(new URL('../../../assets/config.jsonc', import.meta.url));

const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as FileLogger;
const lock = { locked: () => false } as unknown as LockStore;
const sleep = { sleeping: () => false } as unknown as SleepStore;

function makeEnv(): { dir: string; paths: ConfigPaths; state: PollStateStore; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-observe-'));
  const petDir = join(dir, 'pet');
  mkdirSync(petDir, { recursive: true });
  const paths: ConfigPaths = { defaultFile, userFile: join(dir, 'main-config.jsonc'), petDir };
  const state = new PollStateStore();
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return { dir, paths, state, cleanup };
}

function writeObserve(paths: ConfigPaths, observe: Record<string, unknown>): void {
  writeFileSync(paths.userFile, JSON.stringify({ observe }), 'utf8');
}

function sectionData(state: PollStateStore, name: 'observe' | 'capabilities'): Record<string, unknown> | null {
  const leaf = (state.read().sections as Record<string, { data: unknown }>)[name];
  return (leaf?.data as Record<string, unknown> | null) ?? null;
}

describe('observe/service —— 信号 → 状态与宠物动作', () => {
  test('关闭时不写状态；开启后写 enabled/active/scene，且不含窗口标题与进程名', () => {
    const env = makeEnv();
    try {
      const svc = createObserveService({ configPaths: env.paths, state: env.state, lock, sleep, log: logger });
      svc.onSignal({ app: 'Code.exe', title: 'secret-project', idleSeconds: 1, locked: false });
      assert.equal(sectionData(env.state, 'observe'), null, '关闭时不应写 observe 段');

      writeObserve(env.paths, { ...OBSERVE_DEFAULTS, enabled: true });
      svc.onSignal({ app: 'Code.exe', title: 'secret-project', idleSeconds: 1, locked: false });
      const data = sectionData(env.state, 'observe');
      assert.ok(data);
      assert.equal(data.enabled, true);
      assert.equal(data.active, true);
      assert.equal(data.scene, 'focus');
      assert.deepEqual(data.signals, { window: true, idle: true, screen: false });
      assert.deepEqual(data.vision, { intervalMinutes: 5 }, '视觉理解周期随观察状态下发');
      const raw = JSON.stringify(env.state.read());
      assert.equal(raw.includes('secret-project'), false, '窗口标题不得进 /state');
      assert.equal(raw.includes('Code'), false, '进程名不得进 /state');
      // 专注场景只切动画，不弹气泡
      assert.equal((env.state.read().pets.main?.anim?.data as { name?: string } | undefined)?.name, '写代码');
      assert.equal(env.state.read().pets.main?.say?.data, null);
    } finally {
      env.cleanup();
    }
  });

  test('排除名单命中时按中性处理（不判专注）', () => {
    const env = makeEnv();
    try {
      const svc = createObserveService({ configPaths: env.paths, state: env.state, lock, sleep, log: logger });
      writeObserve(env.paths, { ...OBSERVE_DEFAULTS, enabled: true, excludeApps: ['KeePassXC'] });
      svc.onSignal({ app: 'KeePassXC.exe', idleSeconds: 1, locked: false });
      assert.equal(sectionData(env.state, 'observe')?.scene, 'idle');
    } finally {
      env.cleanup();
    }
  });

  test('Agent 操作期间场景切换不写动画（不覆盖 CUA 叙事），解除后恢复', () => {
    const env = makeEnv();
    try {
      let agentActive = true;
      const svc = createObserveService({
        configPaths: env.paths,
        state: env.state,
        lock,
        sleep,
        log: logger,
        isAgentActive: () => agentActive,
      });
      writeObserve(env.paths, { ...OBSERVE_DEFAULTS, enabled: true });
      svc.onSignal({ app: 'Code.exe', idleSeconds: 1, locked: false });
      assert.equal(sectionData(env.state, 'observe')?.scene, 'focus');
      const animName = (): string | undefined =>
        (env.state.read().pets.main?.anim?.data as { name?: string } | undefined)?.name;
      assert.equal(animName(), undefined, 'Agent 操作期间观察层不应写动画');

      agentActive = false;
      svc.onSignal({ app: 'notepad.exe', idleSeconds: 1, locked: false });
      assert.equal(animName(), undefined);
      svc.onSignal({ app: 'Code.exe', idleSeconds: 1, locked: false });
      assert.equal(animName(), '写代码', '解除让路后专注场景切换应恢复动画');
    } finally {
      env.cleanup();
    }
  });

  test('视觉理解周期改配置后随 refresh 反映到 observe 状态', () => {
    const env = makeEnv();
    try {
      const svc = createObserveService({ configPaths: env.paths, state: env.state, lock, sleep, log: logger });
      writeObserve(env.paths, {
        ...OBSERVE_DEFAULTS,
        enabled: true,
        vision: { ...OBSERVE_DEFAULTS.vision, intervalMinutes: 12 },
      });
      svc.refresh();
      assert.deepEqual(sectionData(env.state, 'observe')?.vision, { intervalMinutes: 12 });
    } finally {
      env.cleanup();
    }
  });

  test('关闭后 refresh 把状态改回 enabled:false；能力位按次写入去重', () => {
    const env = makeEnv();
    try {
      const svc = createObserveService({ configPaths: env.paths, state: env.state, lock, sleep, log: logger });
      writeObserve(env.paths, { ...OBSERVE_DEFAULTS, enabled: true });
      svc.onSignal({ app: 'Code.exe', idleSeconds: 1, locked: false });
      assert.equal(sectionData(env.state, 'observe')?.enabled, true);
      writeObserve(env.paths, { ...OBSERVE_DEFAULTS, enabled: false });
      svc.refresh();
      assert.equal(sectionData(env.state, 'observe')?.enabled, false);
      assert.equal(sectionData(env.state, 'observe')?.active, false);

      svc.setCapabilities({ desktopHelper: true, observeSignals: true, cua: false });
      const counter1 = env.state.read().sections.capabilities.counter;
      svc.setCapabilities({ desktopHelper: true, observeSignals: true, cua: false });
      assert.equal(env.state.read().sections.capabilities.counter, counter1, '相同能力位不重复写');
      assert.deepEqual(sectionData(env.state, 'capabilities'), {
        desktopHelper: true,
        observeSignals: true,
        cua: false,
      });
    } finally {
      env.cleanup();
    }
  });
});
