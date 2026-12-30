/**
 * 本地代操作执行器与行动作解析的单元测试。
 *
 * 钉住的不变式：
 *   - 模型输出必须是合法 JSON 动作；越界坐标、未知类型、非法按键都拒绝并给出原因；
 *   - 循环按「截屏 → 模型 → 执行 → 再截屏」推进，进度标签不含输入文本；
 *   - 敏感应用命中时立刻回调并停止，不执行任何动作；
 *   - 取消信号能中止循环，模型失败 / 步数上限给出结构化错误。
 *
 * 跑法：node --experimental-strip-types --test src/host/agent/local-operator.test.ts
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { createLocalOperator, parseLocalAction, type LocalAgentProgress } from './local-operator.ts';
import type { LocalDesktop, LocalDesktopAction } from './local-desktop.ts';
import type { PetImageRef } from '../image-attachment.ts';

const log = { info: () => {}, warn: () => {} } as never;

const IMAGE_REF: PetImageRef = {
  attachmentId: 'sha256:' + 'a'.repeat(64),
  mediaType: 'image/jpeg',
  bytes: 10,
  width: 100,
  height: 100,
};

/** 依次返回给定模型输出的假 LLM。 */
function fakeLlm(outputs: string[], seen?: Array<Record<string, unknown>>) {
  return {
    async *stream(options: Record<string, unknown>) {
      seen?.push(options);
      const text = outputs.shift() ?? '{"action":{"type":"fail","reason":"no output"}}';
      yield { type: 'text-delta', index: 0, text };
    },
  };
}

function fakeDesktop(over: Partial<LocalDesktop> = {}): LocalDesktop & { actions: LocalDesktopAction[] } {
  const actions: LocalDesktopAction[] = [];
  return {
    actions,
    supported: true,
    capture: async () => ({
      mediaType: 'image/jpeg',
      base64: Buffer.from('fake-jpeg').toString('base64'),
      width: 100,
      height: 100,
    }),
    execute: async (action) => {
      actions.push(action);
    },
    foregroundApp: async () => 'Code',
    probe: async () => {},
    dispose: () => {},
    ...over,
  };
}

const attachments = {
  saveImages: async () => [IMAGE_REF],
};

const ctxOf = (llm: unknown) => ({
  agentDefaultModel: { currentSelection: () => ({ provider: 'p', model: 'm' }) },
  llm: llm as { stream(options: Record<string, unknown>): AsyncIterable<unknown> },
});

function hooksOf(signal = new AbortController().signal) {
  const progress: LocalAgentProgress[] = [];
  const sensitive: string[] = [];
  return {
    progress,
    sensitive,
    hooks: {
      signal,
      onProgress: (p: LocalAgentProgress) => progress.push(p),
      onSensitiveApp: (app: string) => sensitive.push(app),
    },
  };
}

describe('local-operator —— parseLocalAction', () => {
  const bounds = { width: 100, height: 80 };
  test('接受合法点击 / 双击 / 滚动 / 按键 / 输入 / 等待 / 完成 / 失败', () => {
    assert.deepEqual(parseLocalAction('{"action":{"type":"click","x":10,"y":20}}', bounds), {
      ok: true,
      thought: '',
      action: { type: 'click', x: 10, y: 20, button: 'left', count: 1 },
    });
    const double = parseLocalAction(
      '```json\n{"action":{"type":"click","x":1,"y":2,"count":2,"button":"right"}}\n```',
      bounds,
    );
    assert.ok(double.ok && double.action.type === 'click');
    assert.equal(double.action.count, 2);
    assert.equal(double.action.button, 'right');

    const type = parseLocalAction('{"action":{"type":"type","text":"你好\\n世界"}}', bounds);
    assert.ok(type.ok && type.action.type === 'type');
    assert.equal(type.action.text, '你好\n世界');

    const key = parseLocalAction('{"action":{"type":"key","key":"C","modifiers":["CTRL"]}}', bounds);
    assert.deepEqual(key, { ok: true, thought: '', action: { type: 'key', key: 'c', modifiers: ['ctrl'] } });

    const scroll = parseLocalAction('{"action":{"type":"scroll","x":5,"y":6,"deltaY":-3}}', bounds);
    assert.deepEqual(scroll, {
      ok: true,
      thought: '',
      action: { type: 'scroll', deltaY: -3, x: 5, y: 6 },
    });

    assert.deepEqual(parseLocalAction('{"action":{"type":"wait","ms":300}}', bounds), {
      ok: true,
      thought: '',
      action: { type: 'wait', ms: 300 },
    });
    assert.equal(parseLocalAction('{"action":{"type":"done","summary":"好了"}}', bounds).ok, true);
    assert.equal(parseLocalAction('{"action":{"type":"fail","reason":"做不了"}}', bounds).ok, true);
  });

  test('拒绝越界坐标、非法 JSON、未知类型与非法按键', () => {
    assert.equal(parseLocalAction('not json', bounds).ok, false);
    assert.equal(parseLocalAction('{"action":{"type":"click","x":100,"y":10}}', bounds).ok, false);
    assert.equal(parseLocalAction('{"action":{"type":"click","x":-1,"y":10}}', bounds).ok, false);
    assert.equal(parseLocalAction('{"action":{"type":"jump"}}', bounds).ok, false);
    assert.equal(parseLocalAction('{"action":{"type":"key","key":"ctrl+c"}}', bounds).ok, false);
    assert.equal(parseLocalAction('{"action":{"type":"scroll","deltaY":0}}', bounds).ok, false);
    assert.equal(parseLocalAction('{"action":{"type":"scroll","x":1,"deltaY":1}}', bounds).ok, false);
    assert.equal(parseLocalAction('{"action":{"type":"type","text":""}}', bounds).ok, false);
  });
});

describe('local-operator —— 执行循环', () => {
  test('点击 → 完成：执行动作并回报脱敏进度，不把输入文本写进标签', async () => {
    const llmSeen: Array<Record<string, unknown>> = [];
    const desktop = fakeDesktop();
    const llm = fakeLlm(
      [
        '{"thought":"先点输入框","action":{"type":"click","x":50,"y":40}}',
        '{"thought":"输入文字","action":{"type":"type","text":"秘密内容"}}',
        '{"thought":"完成了","action":{"type":"done","summary":"ok"}}',
      ],
      llmSeen,
    );
    const operator = createLocalOperator({
      ai: { isReady: () => true },
      desktop,
      attachments,
      ctx: ctxOf(llm),
      log,
      maxSteps: 5,
    });
    const { hooks, progress, sensitive } = hooksOf();
    const outcome = await operator.run('打开记事本写字', hooks);
    assert.equal(outcome.result, 'done');
    assert.equal(outcome.reason, 'completed');
    assert.equal(sensitive.length, 0);
    assert.deepEqual(desktop.actions, [
      { type: 'click', x: 50, y: 40, button: 'left', count: 1 },
      { type: 'type', text: '秘密内容' },
    ]);
    assert.equal(progress[0]?.label, '在「Code」里点一下');
    assert.ok(
      progress.every((p) => !JSON.stringify(p).includes('秘密内容')),
      '进度不得包含输入原文',
    );
    // 每步都把当前模型与图片块发给模型
    assert.equal(llmSeen.length, 3);
    assert.equal(llmSeen[0]?.purpose, 'pet-observe');
    const messages = llmSeen[0]?.messages as Array<{ content: Array<Record<string, unknown>> }>;
    assert.equal(
      messages[0]?.content.some((block) => block.type === 'image'),
      true,
    );
  });

  test('敏感应用命中：立刻回调并停止，不截屏也不执行动作', async () => {
    let captured = 0;
    const desktop = fakeDesktop({
      foregroundApp: async () => 'KeePassXC',
      capture: async () => {
        captured += 1;
        return { mediaType: 'image/jpeg', base64: 'AA==', width: 10, height: 10 };
      },
    });
    const operator = createLocalOperator({
      ai: { isReady: () => true },
      desktop,
      attachments,
      ctx: ctxOf(fakeLlm([])),
      log,
    });
    const { hooks, sensitive } = hooksOf();
    const outcome = await operator.run('帮我登录', hooks);
    assert.equal(outcome.result, 'error');
    assert.equal(outcome.reason, 'sensitive-app');
    assert.deepEqual(sensitive, ['KeePassXC']);
    assert.equal(captured, 0);
    assert.equal(desktop.actions.length, 0);
  });

  test('输出非法会回喂给模型并重试；连续 3 次非法判错', async () => {
    const llm = fakeLlm(['不是 JSON', '还是不是', '依然不是']);
    const operator = createLocalOperator({
      ai: { isReady: () => true },
      desktop: fakeDesktop(),
      attachments,
      ctx: ctxOf(llm),
      log,
      maxSteps: 5,
    });
    const outcome = await operator.run('任务', hooksOf().hooks);
    assert.equal(outcome.result, 'error');
    assert.equal(outcome.reason, 'model-invalid');
  });

  test('取消信号中止循环；模型无输出 / 未配置模型都给出结构化失败', async () => {
    const controller = new AbortController();
    let calls = 0;
    const desktop = fakeDesktop({
      foregroundApp: async () => {
        calls += 1;
        controller.abort();
        return 'Code';
      },
    });
    const operator = createLocalOperator({
      ai: { isReady: () => true },
      desktop,
      attachments,
      ctx: ctxOf(fakeLlm(['{"action":{"type":"done"}}'])),
      log,
    });
    const outcome = await operator.run('任务', hooksOf(controller.signal).hooks);
    assert.equal(outcome.result, 'cancelled');
    assert.equal(desktop.actions.length, 0);
    assert.ok(calls >= 1);

    const noModel = createLocalOperator({
      ai: { isReady: () => true },
      desktop: fakeDesktop(),
      attachments,
      ctx: ctxOf(fakeLlm([''])),
      log,
    });
    const empty = await noModel.run('任务', hooksOf().hooks);
    assert.deepEqual([empty.result, empty.reason], ['error', 'model-empty']);

    const notReady = createLocalOperator({
      ai: { isReady: () => false },
      desktop: fakeDesktop(),
      attachments,
      ctx: ctxOf(fakeLlm([])),
      log,
    });
    assert.equal(notReady.available(), false);
    assert.equal(notReady.unavailableReason(), 'model');
    const unsupported = createLocalOperator({
      ai: { isReady: () => true },
      desktop: fakeDesktop({ supported: false }),
      attachments,
      ctx: ctxOf(fakeLlm([])),
      log,
    });
    assert.equal(unsupported.unavailableReason(), 'platform');
  });

  test('观察后前台应用变化：放弃该步动作并回到新截图，不执行过期点击', async () => {
    const apps = ['Code', 'Chrome', 'Chrome'];
    const desktop = fakeDesktop({
      foregroundApp: async () => apps.shift() ?? 'Chrome',
    });
    const operator = createLocalOperator({
      ai: { isReady: () => true },
      desktop,
      attachments,
      ctx: ctxOf(fakeLlm(['{"action":{"type":"click","x":10,"y":10}}', '{"action":{"type":"done","summary":"ok"}}'])),
      log,
      maxSteps: 4,
    });
    const outcome = await operator.run('任务', hooksOf().hooks);
    assert.equal(outcome.result, 'done');
    assert.deepEqual(desktop.actions, [], '前台已切换时不能执行按旧截图决定的点击');
  });

  test('画面未变且原样重复同一动作：停止空转并报 no-progress', async () => {
    const desktop = fakeDesktop();
    const operator = createLocalOperator({
      ai: { isReady: () => true },
      desktop,
      attachments,
      ctx: ctxOf(
        fakeLlm([
          '{"action":{"type":"click","x":10,"y":10}}',
          '{"action":{"type":"click","x":10,"y":10}}',
          '{"action":{"type":"click","x":10,"y":10}}',
          '{"action":{"type":"done"}}',
        ]),
      ),
      log,
      maxSteps: 8,
    });
    const outcome = await operator.run('任务', hooksOf().hooks);
    assert.deepEqual([outcome.result, outcome.reason], ['error', 'no-progress']);
    assert.equal(desktop.actions.length, 2, '第三次重复前应停止，不再继续点击');
  });

  test('前台应用读不到：按不可验证中止，不截屏、不调模型、不执行动作', async () => {
    let captured = 0;
    let modelCalls = 0;
    const desktop = fakeDesktop({
      foregroundApp: async () => {
        throw new Error('foreground denied');
      },
      capture: async () => {
        captured += 1;
        return { mediaType: 'image/jpeg', base64: 'AA==', width: 10, height: 10 };
      },
    });
    const llm = {
      async *stream() {
        modelCalls += 1;
        yield { type: 'text-delta', index: 0, text: '{"action":{"type":"done"}}' };
      },
    };
    const operator = createLocalOperator({
      ai: { isReady: () => true },
      desktop,
      attachments,
      ctx: ctxOf(llm),
      log,
    });
    const { hooks, sensitive } = hooksOf();
    const outcome = await operator.run('任务', hooks);
    assert.deepEqual([outcome.result, outcome.reason], ['error', 'foreground-unavailable']);
    assert.equal(captured, 0);
    assert.equal(modelCalls, 0);
    assert.equal(desktop.actions.length, 0);
    assert.equal(sensitive.length, 0);
  });

  test('动作执行前前台读不到：放弃该动作并中止，不执行过期输入', async () => {
    const apps = ['Code', ''];
    const desktop = fakeDesktop({
      foregroundApp: async () => apps.shift() ?? '',
    });
    const operator = createLocalOperator({
      ai: { isReady: () => true },
      desktop,
      attachments,
      ctx: ctxOf(fakeLlm(['{"action":{"type":"click","x":10,"y":10}}'])),
      log,
      maxSteps: 3,
    });
    const outcome = await operator.run('任务', hooksOf().hooks);
    assert.deepEqual([outcome.result, outcome.reason], ['error', 'foreground-unavailable']);
    assert.deepEqual(desktop.actions, []);
  });

  test('输入被 UIPI / 提权窗口拦截：立刻中止并报 input-blocked', async () => {
    let executed = 0;
    const llmSeen: Array<Record<string, unknown>> = [];
    const desktop = fakeDesktop({
      execute: async () => {
        executed += 1;
        throw new Error('SendInput failed: Access is denied.');
      },
    });
    const operator = createLocalOperator({
      ai: { isReady: () => true },
      desktop,
      attachments,
      ctx: ctxOf(fakeLlm(['{"action":{"type":"click","x":10,"y":10}}', '{"action":{"type":"done"}}'], llmSeen)),
      log,
      maxSteps: 4,
    });
    const outcome = await operator.run('任务', hooksOf().hooks);
    assert.deepEqual([outcome.result, outcome.reason], ['error', 'input-blocked']);
    assert.equal(executed, 1, '命中权限拦截后不再重试后续动作');
    assert.equal(llmSeen.length, 1);
  });

  test('控制器预检失败：如实报 controller 不可用，run 不截屏也不执行动作', async () => {
    let captured = 0;
    const desktop = fakeDesktop({
      probe: async () => {
        throw new Error('csc 编译失败');
      },
      capture: async () => {
        captured += 1;
        return { mediaType: 'image/jpeg', base64: 'AA==', width: 10, height: 10 };
      },
    });
    const operator = createLocalOperator({
      ai: { isReady: () => true },
      desktop,
      attachments,
      ctx: ctxOf(fakeLlm(['{"action":{"type":"done"}}'])),
      log,
    });
    const probed = await operator.probe?.();
    assert.deepEqual(probed, { ok: false, reason: 'controller', message: 'csc 编译失败' });
    assert.equal(operator.available(), false);
    assert.equal(operator.unavailableReason(), 'controller');
    const outcome = await operator.run('任务', hooksOf().hooks);
    assert.deepEqual([outcome.result, outcome.reason], ['error', 'local-controller']);
    assert.equal(captured, 0);
    assert.deepEqual(desktop.actions, []);
  });
});
