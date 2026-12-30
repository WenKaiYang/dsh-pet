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
import { createCuaNarrator } from './service.ts';

const defaultFile = fileURLToPath(new URL('../../../assets/config.jsonc', import.meta.url));

function makeEnv(): { paths: ConfigPaths; state: PollStateStore; cleanup: () => void; logs: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-cua-'));
  const petDir = join(dir, 'pet');
  mkdirSync(petDir, { recursive: true });
  const paths: ConfigPaths = { defaultFile, userFile: join(dir, 'main-config.jsonc'), petDir };
  writeFileSync(paths.userFile, JSON.stringify({ voiceEnabled: false }), 'utf8');
  const state = new PollStateStore();
  const logs: string[] = [];
  return { paths, state, cleanup: () => rmSync(dir, { recursive: true, force: true }), logs };
}

const lock = { locked: () => false } as unknown as LockStore;
const sleep = { sleeping: () => false } as unknown as SleepStore;
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 假 ctx：按事件名收集监听器。 */
function makeCtx() {
  const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
  return {
    on(event: string, fn: (...args: unknown[]) => void) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
      return () => {
        const cur = handlers.get(event) ?? [];
        handlers.set(
          event,
          cur.filter((h) => h !== fn),
        );
      };
    },
    fire(event: string, payload?: unknown) {
      for (const fn of handlers.get(event) ?? []) fn(payload);
    },
    count(event: string) {
      return (handlers.get(event) ?? []).length;
    },
  };
}

describe('cua/service —— 事件订阅、叙事、隐私与退订', () => {
  test('submit 读取类 → think 动画 + 气泡；prepare 指针类 → act 动画', async () => {
    const env = makeEnv();
    try {
      const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as FileLogger;
      const narrator = createCuaNarrator({ configPaths: env.paths, state: env.state, lock, sleep, log: logger });
      const ctx = makeCtx();
      const detach = narrator.attach(ctx);

      ctx.fire('cua/operation-submit', {
        sessionId: 's1',
        method: 'getScreenshot',
        target: { appName: 'Notepad' },
      });
      await wait(20);
      assert.deepEqual(env.state.read().pets.main?.anim?.data, { name: '工作状态-思考冒泡' });
      assert.equal(
        (env.state.read().pets.main?.say?.data as { text?: string } | undefined)?.text,
        '在「Notepad」里截个图看看',
      );

      narrator.dispose();
      detach();
      assert.equal(ctx.count('cua/operation-submit'), 0, '退订后监听器应移除');
    } finally {
      env.cleanup();
    }
  });

  test('prepare 只做同步轻量工作，副作用延后；typeText 原文与敏感应用名不进状态和日志', async () => {
    const env = makeEnv();
    const logs: string[] = [];
    try {
      const logger = {
        info: (m: string) => logs.push(m),
        warn: (m: string) => logs.push(m),
        error: (m: string) => logs.push(m),
        debug: () => {},
      } as unknown as FileLogger;
      const narrator = createCuaNarrator({ configPaths: env.paths, state: env.state, lock, sleep, log: logger });
      const ctx = makeCtx();
      narrator.attach(ctx);

      ctx.fire('cua/operation-submit', {
        sessionId: 's1',
        method: 'typeText',
        target: { appName: '1Password' },
        finished: Promise.resolve(),
      });
      // 同步调用：prepare 回调立即返回，状态尚未写（副作用延后）
      ctx.fire('cua/operation-prepare', {
        sessionId: 's1',
        method: 'typeText',
        input: { type: 'text', text: 'hunter2-secret' },
      });
      assert.equal(env.state.read().pets.main?.say?.data ?? null, null, 'prepare 回调内不应同步写状态');
      await wait(20);
      const say = env.state.read().pets.main?.say?.data as { text?: string } | undefined;
      assert.equal(say?.text, '敲 14 个字');
      const raw = JSON.stringify(env.state.read()) + logs.join('\n');
      assert.equal(raw.includes('hunter2-secret'), false, '输入原文不得出现在任何出口');
      assert.equal(raw.includes('1Password'), false, '敏感应用名不得出现在任何出口');
      assert.equal((env.state.read().pets.main?.anim?.data as { name?: string } | undefined)?.name, '写代码');
    } finally {
      env.cleanup();
    }
  });

  test('agent/paused → wait 档位；resumed 清除等待；完成后空闲窗口 → done 档位', async () => {
    const env = makeEnv();
    try {
      const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as FileLogger;
      let finished!: () => void;
      const finishedPromise = new Promise<void>((resolve) => {
        finished = resolve;
      });
      const narrator = createCuaNarrator({
        configPaths: env.paths,
        state: env.state,
        lock,
        sleep,
        log: logger,
        doneIdleMs: 15,
      });
      const ctx = makeCtx();
      narrator.attach(ctx);

      ctx.fire('agent/paused');
      assert.equal(
        (env.state.read().pets.main?.anim?.data as { name?: string } | undefined)?.name,
        '工作状态-原地踱步张望',
      );
      assert.equal(narrator.isActive(), true);
      ctx.fire('agent/resumed');

      ctx.fire('cua/operation-submit', {
        sessionId: 's1',
        method: 'click',
        target: { appName: 'Excel' },
        finished: finishedPromise,
      });
      assert.equal(narrator.isActive(), true, '操作进行中应标记为活跃');
      ctx.fire('cua/operation-prepare', {
        sessionId: 's1',
        method: 'click',
        input: { type: 'pointer', x: 1, y: 2, gesture: 'click' },
      });
      await wait(20);
      assert.equal((env.state.read().pets.main?.anim?.data as { name?: string } | undefined)?.name, '原地敲击桌面互动');

      finished();
      await wait(40);
      assert.equal(
        (env.state.read().pets.main?.anim?.data as { name?: string } | undefined)?.name,
        '工作状态-雀跃庆祝',
      );
      assert.equal((env.state.read().pets.main?.say?.data as { text?: string } | undefined)?.text, '搞定啦～');
    } finally {
      env.cleanup();
    }
  });

  test('本地代操作 external 生命周期：活跃占位、逐步叙事、完成后补 done 尾巴', async () => {
    const env = makeEnv();
    try {
      const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as FileLogger;
      const narrator = createCuaNarrator({
        configPaths: env.paths,
        state: env.state,
        lock,
        sleep,
        log: logger,
        doneIdleMs: 15,
      });
      narrator.beginExternal();
      assert.equal(narrator.isActive(), true, '本地代操作进行中应让观察静默让路');
      narrator.narrateExternal('act', '在「Notepad」里点一下', 'click');
      assert.equal((env.state.read().pets.main?.anim?.data as { name?: string } | undefined)?.name, '原地敲击桌面互动');
      assert.equal(
        (env.state.read().pets.main?.say?.data as { text?: string } | undefined)?.text,
        '在「Notepad」里点一下',
      );
      narrator.endExternal(true);
      await wait(40);
      assert.equal(
        (env.state.read().pets.main?.anim?.data as { name?: string } | undefined)?.name,
        '工作状态-雀跃庆祝',
      );
      assert.equal((env.state.read().pets.main?.say?.data as { text?: string } | undefined)?.text, '搞定啦～');
      narrator.dispose();
    } finally {
      env.cleanup();
    }
  });

  test('本地代操作非 done 结束不补发完成气泡', async () => {
    const env = makeEnv();
    try {
      const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as FileLogger;
      const narrator = createCuaNarrator({
        configPaths: env.paths,
        state: env.state,
        lock,
        sleep,
        log: logger,
        doneIdleMs: 15,
      });
      narrator.beginExternal();
      narrator.endExternal(false);
      await wait(40);
      assert.equal(env.state.read().pets.main?.say?.data ?? null, null);
      narrator.dispose();
    } finally {
      env.cleanup();
    }
  });

  test('没有事件能力的 ctx 下 attach 安全返回空退订', () => {
    const env = makeEnv();
    try {
      const logger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} } as unknown as FileLogger;
      const narrator = createCuaNarrator({ configPaths: env.paths, state: env.state, lock, sleep, log: logger });
      const detach = narrator.attach({});
      assert.equal(typeof detach, 'function');
      assert.doesNotThrow(() => detach());
      assert.equal(narrator.isActive(), false);
    } finally {
      env.cleanup();
    }
  });
});
