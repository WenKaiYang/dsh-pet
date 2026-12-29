/**
 * /observe 路由处理器的单元测试：开关翻转落盘、视觉理解占位与 405 协议语义。
 *
 * 重点钉住：toggle 走用户层白名单重建（不丢原有配置与宠物条目），并触发 requestRestart；
 * analyze 在 M4 之前只返回结构化 unsupported，不做任何外发。
 */
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

import { handleObserveRoutes } from './observe.ts';
import { PollStateStore } from '../state.ts';
import type { RouteResult } from '../http.ts';
import type { PetRouteDeps } from './types.ts';
import type { ConfigPaths } from '../config/constants.ts';

const defaultFile = fileURLToPath(new URL('../../../assets/config.jsonc', import.meta.url));

let dir = '';
let paths: ConfigPaths;
let restarts = 0;

const deps = (): PetRouteDeps =>
  ({
    configPaths: paths,
    state: new PollStateStore(),
    userConfigPath: paths.userFile,
    userRoot: dir,
    requestRestart: async () => {
      restarts += 1;
    },
  }) as unknown as PetRouteDeps;

function call(method: string, path: string, body?: string): Promise<RouteResult | undefined> {
  return handleObserveRoutes(deps(), { url: new URL('http://localhost/'), rest: path, method, body });
}

function asJson(result: RouteResult | undefined): { status: number; obj: Record<string, unknown> } {
  assert.ok(result !== undefined, '处理器应给出应答');
  assert.equal(result.kind, 'json');
  return { status: result.status, obj: result.obj as Record<string, unknown> };
}

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'dsh-pet-observe-route-'));
  paths = { defaultFile, userFile: join(dir, 'main-config.jsonc'), petDir: join(dir, 'pet') };
});

after(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('handleObserveRoutes —— 路径归属与协议', () => {
  test('非 observe 前缀 → undefined', async () => {
    assert.equal(await call('POST', 'state'), undefined);
    assert.equal(await call('POST', 'observesome'), undefined);
  });

  test('GET 方法 → 405', async () => {
    assert.equal(asJson(await call('GET', 'observe/toggle')).status, 405);
    assert.equal(asJson(await call('GET', 'observe/analyze')).status, 405);
  });

  test('POST /observe/analyze → 200 + unsupported 占位', async () => {
    const { status, obj } = asJson(await call('POST', 'observe/analyze'));
    assert.equal(status, 200);
    assert.equal(obj.ok, false);
    assert.equal(obj.reason, 'unsupported');
  });
});

describe('handleObserveRoutes —— toggle 翻转并落盘', () => {
  test('默认关闭 → 打开写回用户层，保留已有 observe 字段与宠物', async () => {
    // 用户层先放一份自定义 observe（未带 enabled）与默认宠物
    writeFileSync(paths.userFile, JSON.stringify({ observe: { pollMs: 2000 } }), 'utf8');
    restarts = 0;
    const on = asJson(await call('POST', 'observe/toggle'));
    assert.equal(on.status, 200);
    assert.equal(on.obj.ok, true);
    assert.equal(on.obj.enabled, true);
    const savedOn = JSON.parse(readFileSync(paths.userFile, 'utf8')) as {
      observe: { enabled: boolean; pollMs: number };
      pets: unknown[];
    };
    assert.equal(savedOn.observe.enabled, true);
    assert.equal(savedOn.observe.pollMs, 2000, '已有 observe 配置不应被抹掉');
    assert.ok(Array.isArray(savedOn.pets) && savedOn.pets.length > 0, '宠物条目应保留');
    assert.equal(restarts, 1, 'toggle 应请求重启 helper');

    const off = asJson(await call('POST', 'observe/toggle'));
    assert.equal(off.obj.enabled, false);
    const savedOff = JSON.parse(readFileSync(paths.userFile, 'utf8')) as { observe: { enabled: boolean } };
    assert.equal(savedOff.observe.enabled, false);
    assert.equal(restarts, 2);
  });
});

interface VisionHarness {
  deps: PetRouteDeps;
  saved: unknown[];
  says: unknown[];
  claims: string[];
}

function makeVisionHarness(opts: {
  analysis?: Record<string, unknown>;
  claim?: { ok: true } | { ok: false; reason: string; message: string };
  withPet?: boolean;
}): VisionHarness {
  const state = new PollStateStore();
  state.writeSection('observe', { scene: 'focus' });
  const saved: unknown[] = [];
  const says: unknown[] = [];
  const claims: string[] = [];
  const originalWritePet = state.writePet.bind(state);
  state.writePet = (petId, leaf, data) => {
    if (leaf === 'say') says.push({ petId, data });
    originalWritePet(petId, leaf, data);
  };
  const analysis = opts.analysis ?? {
    source: 'vision',
    result: { scene: 'coding', activity: '写代码', suggest: false, message: '在写代码呢' },
    model: 'p/m',
  };
  const deps = {
    configPaths: paths,
    state,
    optionalService: (name: string) =>
      name === 'attachments'
        ? {
            saveImages: async (inputs: unknown[]) => {
              saved.push(...inputs);
              return [
                {
                  attachmentId: 'sha256:' + 'b'.repeat(64),
                  mediaType: 'image/jpeg',
                  bytes: 10,
                  width: 4,
                  height: 4,
                },
              ];
            },
          }
        : undefined,
    observeVision: {
      claim: (kind: string) => {
        claims.push(kind);
        return opts.claim ?? { ok: true, cfg: { vision: { timeoutMs: 5000, intervalMinutes: 5, maxPerHour: 6 } } };
      },
      analyze: async () => analysis,
    },
    requirePet: () => ({
      ok: true,
      petId: 'main',
      entry: 'main',
      conf: {},
      pet: {},
    }),
    surfaceBlocked: () => null,
    lockBlocked: () => null,
    log: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
  } as unknown as PetRouteDeps;
  return { deps, saved, says, claims };
}

const PNG_B64 = Buffer.from('fake-image-bytes').toString('base64');

describe('handleObserveRoutes —— 视觉理解 /observe/analyze', () => {
  test('signals.screen=false（默认）：直接 unsupported，不解析附件、不保存、不调用模型', async () => {
    writeFileSync(paths.userFile, JSON.stringify({ observe: { enabled: false } }), 'utf8');
    const h = makeVisionHarness({});
    const { status, obj } = asJson(
      await handleObserveRoutes(h.deps, {
        url: new URL('http://localhost/observe/analyze'),
        rest: 'observe/analyze',
        method: 'POST',
        body: JSON.stringify({ attachment: { mediaType: 'image/jpeg', data: PNG_B64 } }),
      }),
    );
    assert.equal(status, 200);
    assert.equal(obj.ok, false);
    assert.equal(obj.reason, 'unsupported');
    assert.equal(h.saved.length, 0, '关闭时不落盘截图');
    assert.equal(h.claims.length, 0, '关闭时不触碰视觉服务');
  });

  test('开启后：截图走附件管线、返回结构化结果，且不落用户目录', async () => {
    writeFileSync(
      paths.userFile,
      JSON.stringify({ observe: { enabled: true, signals: { window: true, idle: true, screen: true } } }),
      'utf8',
    );
    const h = makeVisionHarness({});
    const { obj } = asJson(
      await handleObserveRoutes(h.deps, {
        url: new URL('http://localhost/observe/analyze?surface=web'),
        rest: 'observe/analyze',
        method: 'POST',
        body: JSON.stringify({ attachment: { mediaType: 'image/jpeg', data: PNG_B64 } }),
      }),
    );
    assert.equal(obj.ok, true);
    assert.equal(obj.source, 'vision');
    assert.equal((obj.result as { message: string }).message, '在写代码呢');
    assert.equal(obj.model, 'p/m');
    assert.deepEqual(h.claims, ['manual']);
    assert.equal(h.saved.length, 1, '截图只交给附件服务保存');
    assert.equal(h.says.length, 0, '不带 pet 时只查询、不弹气泡');
    assert.deepEqual(readdirSync(dir).sort(), ['main-config.jsonc'], '用户目录不新增截图文件');
  });

  test('模型失败回落规则结果：写气泡、不修改 observe 场景，响应带 reason', async () => {
    writeFileSync(
      paths.userFile,
      JSON.stringify({ observe: { enabled: true, signals: { window: true, idle: true, screen: true } } }),
      'utf8',
    );
    const h = makeVisionHarness({
      analysis: {
        source: 'rules',
        result: { scene: 'focus', activity: '', suggest: false, message: '看起来在专注工作呢' },
        reason: 'timeout',
        model: 'p/m',
      },
    });
    const { obj } = asJson(
      await handleObserveRoutes(h.deps, {
        url: new URL('http://localhost/observe/analyze?surface=web&pet=main'),
        rest: 'observe/analyze',
        method: 'POST',
        body: JSON.stringify({ attachment: { mediaType: 'image/jpeg', data: PNG_B64 } }),
      }),
    );
    assert.equal(obj.ok, true);
    assert.equal(obj.source, 'rules');
    assert.equal(obj.reason, 'timeout');
    assert.deepEqual(h.says, [{ petId: 'main', data: { text: '看起来在专注工作呢', duration: 15_000, anim: false } }]);
    const observe = h.deps.state.read().sections.observe.data as { scene: string };
    assert.equal(observe.scene, 'focus', '观测场景保持不变');
  });

  test('频率超限 / 格式非法 / 缺附件：业务失败且不保存图片', async () => {
    writeFileSync(
      paths.userFile,
      JSON.stringify({ observe: { enabled: true, signals: { window: true, idle: true, screen: true } } }),
      'utf8',
    );
    const limited = makeVisionHarness({
      claim: { ok: false, reason: 'bad-request', message: '视觉理解频率已达上限，稍后再试' },
    });
    const r1 = asJson(
      await handleObserveRoutes(limited.deps, {
        url: new URL('http://localhost/observe/analyze'),
        rest: 'observe/analyze',
        method: 'POST',
        body: JSON.stringify({ attachment: { mediaType: 'image/jpeg', data: PNG_B64 } }),
      }),
    );
    assert.equal(r1.obj.ok, false);
    assert.equal(r1.obj.reason, 'bad-request');
    assert.equal(limited.saved.length, 0);

    const h = makeVisionHarness({});
    const r2 = asJson(
      await handleObserveRoutes(h.deps, {
        url: new URL('http://localhost/observe/analyze'),
        rest: 'observe/analyze',
        method: 'POST',
        body: JSON.stringify({ attachment: { mediaType: 'image/jpeg', data: 'not-base64!!!' } }),
      }),
    );
    assert.equal(r2.obj.ok, false);
    assert.equal(r2.obj.reason, 'bad-request');
    assert.equal(h.saved.length, 0);

    const r3 = asJson(
      await handleObserveRoutes(h.deps, {
        url: new URL('http://localhost/observe/analyze'),
        rest: 'observe/analyze',
        method: 'POST',
        body: JSON.stringify({}),
      }),
    );
    assert.equal(r3.obj.reason, 'bad-request');
    assert.equal(h.saved.length, 0);
  });
});
