/**
 * 外部开发工具监听（文件轮询侧）单元测试：临时目录 + 假时钟，不依赖真实 ~/.claude / ~/.codex。
 *
 * 钉住：首次发现只建基线不补历史通知；追加行增量解析；旧文件被续聊时仍能识别项目；
 * 完成 / 卡住 → 工作状态 + 通知帧；终态自动清理；总开关关闭时清空外部状态。
 *
 * 跑法：node --experimental-strip-types --test src/host/plugin/external-agents.test.ts
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import {
  createExternalAgentWatcher,
  readExternalAgentsSettings,
  type ExternalAgentsSettings,
} from './external-agents.ts';
import { topFieldValid } from '../config/validate.ts';
import { WorkStatusStore } from '../work-status.ts';
import type { HostNotifyFrame } from '../notify-events.ts';

const STALL_SEC = 180;

/** 建一个临时 home，返回路径与清理函数。 */
function tempHome(): { home: string; cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), 'dsh-pet-ext-'));
  return { home, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

/** 写一个会话文件并设置 mtime（假时钟与真实文件时间对齐）。 */
function writeSession(path: string, lines: string[], mtime: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.map((l) => l + '\n').join(''), 'utf8');
  utimesSync(path, new Date(mtime), new Date(mtime));
}

/** 追加行并刷新 mtime。 */
function appendSession(path: string, lines: string[], mtime: number): void {
  appendFileSync(path, lines.map((l) => l + '\n').join(''), 'utf8');
  utimesSync(path, new Date(mtime), new Date(mtime));
}

/** 一条 Claude Code 用户消息行。 */
const claudeUser = (text: string) =>
  JSON.stringify({ type: 'user', cwd: 'D:\\project\\proj', sessionId: 's1', message: { role: 'user', content: text } });

/** 一条 Claude Code assistant 行。 */
const claudeAssistant = (content: unknown[], stopReason: string | null) =>
  JSON.stringify({ type: 'assistant', message: { role: 'assistant', content, stop_reason: stopReason } });

/** 一条 Codex session_meta 行。 */
const codexMeta = (cwd: string, id = 'th-1') =>
  JSON.stringify({ type: 'session_meta', payload: { session_id: id, cwd } });

/** 一条 Codex event_msg 行。 */
const codexEvent = (payload: Record<string, unknown>) => JSON.stringify({ type: 'event_msg', payload });

function harness(home: string, clock: { t: number }, settings?: Partial<ExternalAgentsSettings>) {
  const workStatus = new WorkStatusStore();
  const frames: HostNotifyFrame[] = [];
  let publishes = 0;
  const watcher = createExternalAgentWatcher({
    settings: () => ({ enabled: true, claude: true, codex: true, stallSec: STALL_SEC, ...settings }),
    workStatus,
    publishWorkStatus: () => {
      publishes += 1;
    },
    pushNotifyFrame: (frame) => frames.push(frame),
    homeDir: home,
    now: () => clock.t,
  });
  return { watcher, workStatus, frames, publishes: () => publishes };
}

describe('外部代理监听 —— Claude Code', () => {
  test('建基线不回放历史；追加回合 → thinking / working / success + 通知；终态自动清理', (t) => {
    const { home, cleanup } = tempHome();
    t.after(cleanup);
    const clock = { t: 1_000_000_000 };
    const file = join(home, '.claude', 'projects', 'D--project-proj', 's1.jsonl');
    writeSession(
      file,
      [claudeUser('旧任务'), claudeAssistant([{ type: 'text', text: '旧回答' }], 'end_turn')],
      clock.t,
    );

    const { watcher, workStatus, frames, publishes } = harness(home, clock);
    watcher.tick();
    assert.equal(workStatus.snapshot().state, null);
    assert.equal(frames.length, 0);
    assert.equal(publishes(), 0);

    // 新回合：用户消息 → thinking
    appendSession(file, [claudeUser('修一下构建')], clock.t);
    watcher.tick();
    assert.equal(workStatus.snapshot().state, 'thinking');
    assert.equal(workStatus.snapshot().task, 'Claude Code · proj');

    // 工具调用 → working（同一拍追加两行）
    appendSession(
      file,
      [claudeAssistant([{ type: 'tool_use', name: 'Bash', input: {} }], 'tool_use'), '{"type":"mode","mode":"auto"}'],
      clock.t,
    );
    watcher.tick();
    assert.equal(workStatus.snapshot().state, 'working');
    assert.equal(frames.length, 0);

    // 回合结束 → success + 完成通知
    appendSession(file, [claudeAssistant([{ type: 'text', text: '修好了，测试通过。' }], 'end_turn')], clock.t);
    watcher.tick();
    assert.equal(workStatus.snapshot().state, 'success');
    assert.equal(frames.length, 1);
    assert.deepEqual(frames[0], {
      type: 'external/agent',
      source: 'claude',
      kind: 'completed',
      project: 'proj',
      text: '修好了，测试通过。',
    });

    // 终态保留窗口（5s）到期 → 自动清理
    clock.t += 6000;
    watcher.tick();
    assert.equal(workStatus.snapshot().state, null);
  });

  test('进行中长时间无新输出 → waiting + 一次提醒；新行到达后恢复 working', (t) => {
    const { home, cleanup } = tempHome();
    t.after(cleanup);
    const clock = { t: 2_000_000_000 };
    const file = join(home, '.claude', 'projects', 'p', 's1.jsonl');
    writeSession(
      file,
      [claudeUser('跑一下长任务'), claudeAssistant([{ type: 'tool_use', name: 'Bash' }], 'tool_use')],
      clock.t,
    );

    const { watcher, workStatus, frames } = harness(home, clock);
    watcher.tick();
    assert.equal(workStatus.snapshot().state, 'working');
    assert.equal(frames.length, 0);

    clock.t += STALL_SEC * 1000;
    watcher.tick();
    assert.equal(workStatus.snapshot().state, 'waiting');
    assert.match(String(workStatus.snapshot().task), /3分钟无动静/);
    assert.equal(frames.length, 1);
    assert.equal(frames[0].type, 'external/agent');
    assert.equal(frames[0].kind, 'waiting');

    // 等待期间不再重复提醒
    clock.t += 30_000;
    watcher.tick();
    assert.equal(frames.length, 1);

    // 新输出到达（未解析出信号的行也算恢复）→ working
    appendSession(file, ['{"type":"last-prompt","lastPrompt":"继续"}'], clock.t);
    watcher.tick();
    assert.equal(workStatus.snapshot().state, 'working');
    assert.equal(frames.length, 1);
  });

  test('旧文件启动时不建状态；之后被续聊仍能识别项目并正常处理', (t) => {
    const { home, cleanup } = tempHome();
    t.after(cleanup);
    const clock = { t: 3_000_000_000 };
    const file = join(home, '.claude', 'projects', 'D--project-proj', 's1.jsonl');
    // 1 小时前的老文件，里面停在一个未结束的回合
    writeSession(
      file,
      [claudeUser('很久以前'), claudeAssistant([{ type: 'tool_use', name: 'Bash' }], 'tool_use')],
      clock.t - 60 * 60_000,
    );

    const { watcher, workStatus, frames } = harness(home, clock);
    watcher.tick();
    assert.equal(workStatus.snapshot().state, null);

    // 用户回来续聊：只处理追加的新回合
    appendSession(file, [claudeUser('继续'), claudeAssistant([{ type: 'text', text: '好的' }], 'end_turn')], clock.t);
    watcher.tick();
    assert.equal(workStatus.snapshot().state, 'success');
    assert.equal(frames.length, 1);
    assert.equal(frames[0].project, 'proj');
    assert.equal(frames[0].text, '好的');
  });
});

describe('外部代理监听 —— Codex / ChatGPT', () => {
  test('session_meta 提供项目名；task_started / function_call / task_complete 走完一轮', (t) => {
    const { home, cleanup } = tempHome();
    t.after(cleanup);
    const clock = { t: 4_000_000_000 };
    const file = join(home, '.codex', 'sessions', '2026', '12', '31', 'rollout-x.jsonl');
    writeSession(
      file,
      [
        codexMeta('D:\\work\\codexproj'),
        codexEvent({ type: 'task_started' }),
        JSON.stringify({ type: 'response_item', payload: { type: 'function_call', name: 'exec_command' } }),
        codexEvent({ type: 'token_count' }),
      ],
      clock.t,
    );

    const { watcher, workStatus, frames } = harness(home, clock);
    watcher.tick();
    assert.equal(workStatus.snapshot().state, 'working');
    assert.equal(workStatus.snapshot().task, 'ChatGPT · codexproj');
    assert.equal(frames.length, 0);

    appendSession(
      file,
      [codexEvent({ type: 'task_complete', last_agent_message: '全部改完了。' }), codexEvent({ type: 'token_count' })],
      clock.t,
    );
    watcher.tick();
    assert.equal(workStatus.snapshot().state, 'success');
    assert.equal(frames.length, 1);
    assert.deepEqual(frames[0], {
      type: 'external/agent',
      source: 'codex',
      kind: 'completed',
      project: 'codexproj',
      text: '全部改完了。',
    });
  });

  test('turn_aborted → error 状态 + 出错通知', (t) => {
    const { home, cleanup } = tempHome();
    t.after(cleanup);
    const clock = { t: 5_000_000_000 };
    const file = join(home, '.codex', 'sessions', '2026', '12', '31', 'rollout-y.jsonl');
    writeSession(file, [codexMeta('D:\\work\\p'), codexEvent({ type: 'task_started' })], clock.t);
    const { watcher, workStatus, frames } = harness(home, clock);
    watcher.tick();
    assert.equal(workStatus.snapshot().state, 'thinking');

    appendSession(file, [codexEvent({ type: 'turn_aborted', reason: 'interrupted' })], clock.t);
    watcher.tick();
    assert.equal(workStatus.snapshot().state, 'error');
    assert.equal(frames.length, 1);
    assert.equal(frames[0].kind, 'error');
  });

  test('总开关关闭时清掉外部代理写入的状态，且不再扫描', (t) => {
    const { home, cleanup } = tempHome();
    t.after(cleanup);
    const clock = { t: 6_000_000_000 };
    const file = join(home, '.claude', 'projects', 'p', 's1.jsonl');
    writeSession(file, [claudeUser('干活')], clock.t);
    const workStatus = new WorkStatusStore();
    const frames: HostNotifyFrame[] = [];
    const settings = { enabled: true, claude: true, codex: true, stallSec: STALL_SEC };
    const watcher = createExternalAgentWatcher({
      settings: () => settings,
      workStatus,
      publishWorkStatus: () => {},
      pushNotifyFrame: (frame) => frames.push(frame),
      homeDir: home,
      now: () => clock.t,
    });
    watcher.tick();
    assert.equal(workStatus.snapshot().state, 'thinking');

    settings.enabled = false;
    watcher.tick();
    assert.equal(workStatus.snapshot().state, null);

    // 关闭期间追加的内容不处理
    appendSession(file, [claudeAssistant([{ type: 'text', text: '完成' }], 'end_turn')], clock.t);
    watcher.tick();
    assert.equal(workStatus.snapshot().state, null);
    assert.equal(frames.length, 0);
  });

  test('只关闭某一个来源时，另一个来源照常工作', (t) => {
    const { home, cleanup } = tempHome();
    t.after(cleanup);
    const clock = { t: 7_000_000_000 };
    const claudeFile = join(home, '.claude', 'projects', 'p', 's1.jsonl');
    const codexFile = join(home, '.codex', 'sessions', '2026', '12', '31', 'rollout-z.jsonl');
    writeSession(claudeFile, [claudeUser('claude 任务')], clock.t);
    writeSession(codexFile, [codexMeta('D:\\work\\cod'), codexEvent({ type: 'task_started' })], clock.t);
    const { watcher, workStatus } = harness(home, clock, { claude: false });
    watcher.tick();
    // 只有 codex 的来源，任务文案是 ChatGPT · cod
    assert.equal(workStatus.snapshot().state, 'thinking');
    assert.equal(workStatus.snapshot().task, 'ChatGPT · cod');
  });
});

describe('externalAgents 配置读取与校验', () => {
  test('缺失段 / 非法子字段逐项回落默认值', () => {
    assert.deepEqual(readExternalAgentsSettings({}), { enabled: true, claude: true, codex: true, stallSec: 180 });
    assert.deepEqual(readExternalAgentsSettings({ externalAgents: 'nope' }), {
      enabled: true,
      claude: true,
      codex: true,
      stallSec: 180,
    });
    assert.deepEqual(readExternalAgentsSettings({ externalAgents: { enabled: false, codex: false, stallSec: 60 } }), {
      enabled: false,
      claude: true,
      codex: false,
      stallSec: 60,
    });
    // 越界 / 非数字的 stallSec 回落默认
    assert.equal(readExternalAgentsSettings({ externalAgents: { stallSec: 5 } }).stallSec, 180);
    assert.equal(readExternalAgentsSettings({ externalAgents: { stallSec: '600' } }).stallSec, 180);
  });

  test('topFieldValid 只放行合法形状', () => {
    assert.equal(topFieldValid('externalAgents', { enabled: true, claude: false, codex: true, stallSec: 180 }), true);
    assert.equal(topFieldValid('externalAgents', {}), true);
    assert.equal(topFieldValid('externalAgents', { enabled: 'yes' }), false);
    assert.equal(topFieldValid('externalAgents', { stallSec: 14 }), false);
    assert.equal(topFieldValid('externalAgents', { stallSec: 7201 }), false);
    assert.equal(topFieldValid('externalAgents', { stallSec: Number.NaN }), false);
    assert.equal(topFieldValid('externalAgents', []), false);
    assert.equal(topFieldValid('externalAgents', null), false);
  });
});
