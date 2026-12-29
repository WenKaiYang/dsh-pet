/**
 * helper 侧观察采集（runtime/electron-helper/main/observe.js）的契约测试。
 *
 * 钉住：默认关闭不拉起进程；协议行形状与标题脱敏；锁屏 / 解锁翻转 locked；
 * Windows 常驻 PowerShell 读取前台进程；进程不可用时降级为空 app 采样且不抛错。
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { OBSERVE_PREFIX, parsePollMs, createObserveProbe } =
  require('../../../runtime/electron-helper/main/observe.js') as {
    OBSERVE_PREFIX: string;
    parsePollMs: (raw: unknown) => number;
    createObserveProbe: (options: Record<string, unknown>) => { start: () => void; stop: () => void };
  };

class FakePs extends EventEmitter {
  readonly stdout = new EventEmitter();
  killed = false;
  kill(): void {
    this.killed = true;
  }
}

async function waitUntil(check: () => boolean, timeoutMs = 1000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.ok(check(), `条件应在 ${timeoutMs}ms 内成立`);
}

function decode(writes: string[]): Record<string, unknown> {
  assert.ok(writes.length > 0, '应写出一行协议');
  const last = writes[writes.length - 1];
  assert.ok(last.startsWith(OBSERVE_PREFIX));
  return JSON.parse(last.slice(OBSERVE_PREFIX.length).trim()) as Record<string, unknown>;
}

describe('helper observe —— 轮询间隔', () => {
  test('非法值回默认，越界夹到 [500, 60000]', () => {
    assert.equal(parsePollMs(undefined), 1500);
    assert.equal(parsePollMs('abc'), 1500);
    assert.equal(parsePollMs(0), 1500);
    assert.equal(parsePollMs(100), 500);
    assert.equal(parsePollMs(999999), 60000);
    assert.equal(parsePollMs('2000'), 2000);
  });
});

describe('helper observe —— 采集与降级', () => {
  test('未启用时不拉起任何进程、不写协议行', () => {
    let spawned = 0;
    const probe = createObserveProbe({
      enabled: false,
      pollMs: 1000,
      platform: 'win32',
      powerMonitor: {},
      write: () => {},
      spawn: () => {
        spawned += 1;
        return new FakePs();
      },
      execFile: () => {},
      readFile: () => {},
    });
    probe.start();
    probe.stop();
    assert.equal(spawned, 0);
  });

  test('Windows：PowerShell stdout 行 → 协议行；锁屏 / 解锁翻转 locked', () => {
    const writes: string[] = [];
    const ps = new FakePs();
    const handlers: Record<string, () => void> = {};
    let spawnedCmd = '';
    const probe = createObserveProbe({
      enabled: true,
      pollMs: 1000,
      platform: 'win32',
      powerMonitor: {
        getSystemIdleTime: () => 42,
        on: (event: string, fn: () => void) => {
          handlers[event] = fn;
        },
        removeListener: () => {},
      },
      write: (line: string) => writes.push(line),
      spawn: (cmd: string) => {
        spawnedCmd = cmd;
        return ps;
      },
      execFile: () => {},
      readFile: () => {},
    });
    probe.start();
    assert.equal(spawnedCmd, 'powershell.exe');
    ps.stdout.emit('data', 'Code\r\n');
    const first = decode(writes);
    assert.equal(first.app, 'Code');
    assert.equal(first.idleSeconds, 42);
    assert.equal(first.locked, false);
    assert.equal('title' in first, false, '不采集窗口标题');

    handlers['lock-screen']();
    ps.stdout.emit('data', 'Teams\n');
    assert.equal(decode(writes).locked, true);
    handlers['unlock-screen']();
    ps.stdout.emit('data', 'Teams\n');
    assert.equal(decode(writes).locked, false);

    probe.stop();
    assert.equal(ps.killed, true);
  });

  test('Windows 前台探测不可用：降级为空 app + 空闲秒数，不抛错', async () => {
    const writes: string[] = [];
    const warnings: string[] = [];
    const probe = createObserveProbe({
      enabled: true,
      pollMs: 10,
      platform: 'win32',
      powerMonitor: { getSystemIdleTime: () => 7 },
      write: (line: string) => writes.push(line),
      spawn: () => {
        throw new Error('powershell blocked');
      },
      execFile: () => {},
      readFile: () => {},
      logger: { warn: (msg: string) => warnings.push(msg) },
    });
    probe.start();
    await waitUntil(() => writes.length > 0);
    const sample = decode(writes);
    assert.equal(sample.app, '');
    assert.equal(sample.idleSeconds, 7);
    assert.equal(sample.locked, false);
    assert.equal(warnings.length > 0, true);
    probe.stop();
  });
});
