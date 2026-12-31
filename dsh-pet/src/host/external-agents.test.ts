/**
 * 外部开发工具监听的纯逻辑单元测试：解析器、状态机与通知去重。
 *
 * 钉住：Claude Code / Codex 的记录 → 归一化信号；进行中无输出超时 → 等待且只提醒一次；
 * 恢复活动后能再次进入等待；终态保留窗口到期自动清理；seed 回放不产生历史通知。
 *
 * 跑法：node --experimental-strip-types --test src/host/external-agents.test.ts
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  EXTERNAL_AGENT_SOURCES,
  ExternalAgentTracker,
  clipTaskText,
  externalAgentLabel,
  parseClaudeRecord,
  parseCodeBuddyRecord,
  parseCodexRecord,
  parseCopilotRecord,
  parseDoubaoWorkRecord,
  parseGeminiRecord,
  parseKimiRecord,
  parseQwenRecord,
  projectNameFromCwd,
  type ExternalAgentAction,
  type ExternalAgentMeta,
  type ExternalAgentSource,
} from './external-agents.ts';

const MINUTE = 60_000;
const STALL = 3 * MINUTE;

const meta = (source: ExternalAgentSource, id = 's1', project = 'dsh-pet'): ExternalAgentMeta => ({
  source,
  key: `${source}:/tmp/${id}.jsonl`,
  id,
  project,
});

const statuses = (actions: ExternalAgentAction[]) =>
  actions.filter((a): a is Extract<ExternalAgentAction, { type: 'status' }> => a.type === 'status');
const notifies = (actions: ExternalAgentAction[]) =>
  actions.filter((a): a is Extract<ExternalAgentAction, { type: 'notify' }> => a.type === 'notify');

describe('projectNameFromCwd / clipTaskText', () => {
  test('Windows 与 WSL UNC 路径都取最后一段', () => {
    assert.equal(projectNameFromCwd('D:\\project\\dsh-pet'), 'dsh-pet');
    assert.equal(projectNameFromCwd('\\\\wsl.localhost\\Ubuntu\\home\\zmxy\\project\\kentfaiths'), 'kentfaiths');
    assert.equal(projectNameFromCwd('D:\\'), '');
  });

  test('任务文案按码点截断到 40 并加省略号', () => {
    const long = '鱼'.repeat(60);
    const clipped = clipTaskText(long);
    assert.equal(Array.from(clipped).length, 40);
    assert.ok(clipped.endsWith('…'));
    assert.equal(clipTaskText('短文案'), '短文案');
  });
});

describe('parseClaudeRecord —— Claude Code 会话记录', () => {
  test('用户文本 → start；工具结果 → activity', () => {
    const start = parseClaudeRecord({
      type: 'user',
      cwd: 'D:\\project\\dsh-pet',
      sessionId: 'abc',
      message: { role: 'user', content: '帮我修一下构建' },
    });
    assert.deepEqual(start?.signal, { kind: 'start' });
    assert.equal(start?.cwd, 'D:\\project\\dsh-pet');
    assert.equal(start?.sessionId, 'abc');

    const result = parseClaudeRecord({
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] },
    });
    assert.deepEqual(result?.signal, { kind: 'activity' });
  });

  test('assistant 工具调用 → activity；end_turn → complete 并带正文', () => {
    const tool = parseClaudeRecord({
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Bash', input: {} }], stop_reason: null },
    });
    assert.deepEqual(tool?.signal, { kind: 'activity' });

    const done = parseClaudeRecord({
      type: 'assistant',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '想一想' },
          { type: 'text', text: '修好了，测试通过。' },
        ],
        stop_reason: 'end_turn',
      },
    });
    assert.deepEqual(done?.signal, { kind: 'complete', text: '修好了，测试通过。' });
  });

  test('子代理 / 系统注入 / 本地命令条目不算回合', () => {
    assert.equal(
      parseClaudeRecord({
        type: 'user',
        isSidechain: true,
        message: { role: 'user', content: '子代理任务' },
      })?.signal,
      undefined,
    );
    assert.equal(
      parseClaudeRecord({
        type: 'user',
        isMeta: true,
        message: { role: 'user', content: '系统注入' },
      })?.signal,
      undefined,
    );
    assert.equal(
      parseClaudeRecord({
        type: 'user',
        message: { role: 'user', content: '<local-command-stdout>ok</local-command-stdout>' },
      })?.signal,
      undefined,
    );
  });

  test('用户中断 → aborted；API 错误 → error', () => {
    assert.deepEqual(
      parseClaudeRecord({
        type: 'user',
        message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] },
      })?.signal,
      { kind: 'aborted', message: '任务被中断' },
    );
    const err = parseClaudeRecord({
      type: 'assistant',
      isApiErrorMessage: true,
      message: { role: 'assistant', content: [{ type: 'text', text: 'API Error: 529' }] },
    });
    assert.deepEqual(err?.signal, { kind: 'error', message: 'API Error: 529' });
  });
});

describe('parseCodexRecord —— Codex / ChatGPT 会话记录', () => {
  test('session_meta / turn_context 提供会话 id 与 cwd', () => {
    const session = parseCodexRecord({
      type: 'session_meta',
      payload: { session_id: 'th-1', cwd: 'D:\\project\\dsh-pet' },
    });
    assert.equal(session?.sessionId, 'th-1');
    assert.equal(session?.cwd, 'D:\\project\\dsh-pet');
    const ctx = parseCodexRecord({ type: 'turn_context', payload: { cwd: '/home/z/proj' } });
    assert.equal(ctx?.cwd, '/home/z/proj');
    assert.equal(ctx?.signal, undefined);
  });

  test('task_started → start；task_complete → complete；turn_aborted → aborted', () => {
    assert.deepEqual(parseCodexRecord({ type: 'event_msg', payload: { type: 'task_started' } })?.signal, {
      kind: 'start',
    });
    assert.deepEqual(
      parseCodexRecord({
        type: 'event_msg',
        payload: { type: 'task_complete', last_agent_message: ' 搞定了 ' },
      })?.signal,
      { kind: 'complete', text: '搞定了' },
    );
    assert.deepEqual(
      parseCodexRecord({ type: 'event_msg', payload: { type: 'turn_aborted', reason: 'interrupted' } })?.signal,
      { kind: 'aborted' },
    );
  });

  test('工具活动 → activity；AgentMessage / token_count 不算', () => {
    assert.deepEqual(
      parseCodexRecord({
        type: 'event_msg',
        payload: { type: 'item_completed', item: { type: 'CommandExecution' } },
      })?.signal,
      { kind: 'activity' },
    );
    assert.deepEqual(parseCodexRecord({ type: 'response_item', payload: { type: 'function_call' } })?.signal, {
      kind: 'activity',
    });
    assert.equal(
      parseCodexRecord({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'AgentMessage' } } })
        ?.signal,
      undefined,
    );
    assert.equal(parseCodexRecord({ type: 'event_msg', payload: { type: 'token_count' } })?.signal, undefined);
  });
});

describe('新增来源解析器 —— Gemini / Qwen / Kimi / Copilot / CodeBuddy / 豆包工作', () => {
  test('所有来源都有唯一显示名', () => {
    const labels = EXTERNAL_AGENT_SOURCES.map((source) => externalAgentLabel(source));
    assert.ok(labels.every((label) => label.trim() !== ''));
    assert.equal(new Set(labels).size, labels.length);
    assert.equal(externalAgentLabel('gemini'), 'Gemini CLI');
    assert.equal(externalAgentLabel('doubaowork'), '豆包工作');
  });

  test('Gemini：用户提问 → start（忽略注入），工具调用 → activity，回复 → complete，error → error', () => {
    assert.deepEqual(parseGeminiRecord({ type: 'user', content: '修构建' })?.signal, { kind: 'start' });
    assert.deepEqual(parseGeminiRecord({ type: 'user', content: [{ text: '修构建' }] })?.signal, { kind: 'start' });
    assert.equal(
      parseGeminiRecord({ type: 'user', content: '<session_context>ctx</session_context>' })?.signal,
      undefined,
    );
    assert.equal(parseGeminiRecord({ type: 'user', content: '/help' })?.signal, undefined);
    assert.deepEqual(parseGeminiRecord({ type: 'gemini', content: '', toolCalls: [{ name: 'run' }] })?.signal, {
      kind: 'activity',
    });
    assert.deepEqual(parseGeminiRecord({ type: 'gemini', content: '完成了' })?.signal, {
      kind: 'complete',
      text: '完成了',
    });
    assert.deepEqual(parseGeminiRecord({ type: 'error', content: 'MCP ERROR' })?.signal, {
      kind: 'error',
      message: 'MCP ERROR',
    });
  });

  test('Qwen：Claude 风格（无 stop_reason 也能按纯文本收尾）与 Gemini 风格都认', () => {
    assert.deepEqual(
      parseQwenRecord({
        type: 'user',
        cwd: '/work/qwen',
        sessionId: 'q1',
        message: { role: 'user', content: [{ type: 'text', text: '加个测试' }] },
      })?.signal,
      { kind: 'start' },
    );
    assert.deepEqual(
      parseQwenRecord({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'tool_use', name: 'Edit', input: {} }] },
      })?.signal,
      { kind: 'activity' },
    );
    assert.deepEqual(
      parseQwenRecord({
        type: 'assistant',
        message: { role: 'assistant', content: [{ type: 'text', text: '测试加好了' }] },
      })?.signal,
      { kind: 'complete', text: '测试加好了' },
    );
    assert.deepEqual(parseQwenRecord({ type: 'user', content: '旧格式提问' })?.signal, { kind: 'start' });
  });

  test('Kimi：human/agent 追加消息与旧 context 流都认；注入消息忽略', () => {
    assert.deepEqual(
      parseKimiRecord({
        type: 'human.agent.message.appended',
        message: { message: { role: 'user', content: [{ type: 'text', text: '跑一下' }] } },
      })?.signal,
      { kind: 'start' },
    );
    assert.deepEqual(
      parseKimiRecord({
        type: 'agent.message.appended',
        message: { message: { role: 'assistant', content: [], toolCalls: [{ id: 'c1' }] } },
      })?.signal,
      { kind: 'activity' },
    );
    assert.deepEqual(
      parseKimiRecord({
        type: 'agent.message.appended',
        message: { message: { role: 'assistant', content: [{ type: 'text', text: '好' }], toolCalls: [] } },
      })?.signal,
      { kind: 'complete', text: '好' },
    );
    assert.equal(
      parseKimiRecord({
        type: 'agent.message.appended',
        message: {
          message: { role: 'user', content: [{ type: 'text', text: '注入' }] },
          meta: { origin: { kind: 'injection' } },
        },
      })?.signal,
      undefined,
    );
    assert.deepEqual(
      parseKimiRecord({ type: 'context.append_message', message: { role: 'tool', content: 'ok' } })?.signal,
      { kind: 'activity' },
    );
  });

  test('Copilot：session.start 提供 cwd，user/assistant/tool 事件折叠，子代理事件忽略', () => {
    const start = parseCopilotRecord({
      type: 'session.start',
      data: { sessionId: 'cop-1', context: { cwd: 'D:\\work\\cpproj' } },
    });
    assert.equal(start?.sessionId, 'cop-1');
    assert.equal(start?.cwd, 'D:\\work\\cpproj');
    assert.deepEqual(parseCopilotRecord({ type: 'user.message', data: { content: '查 CI' } })?.signal, {
      kind: 'start',
    });
    assert.deepEqual(
      parseCopilotRecord({
        type: 'assistant.message',
        data: { content: '', toolRequests: [{ toolCallId: 't1', name: 'shell' }] },
      })?.signal,
      { kind: 'activity' },
    );
    assert.deepEqual(parseCopilotRecord({ type: 'assistant.message', data: { content: 'CI 绿了' } })?.signal, {
      kind: 'complete',
      text: 'CI 绿了',
    });
    assert.deepEqual(parseCopilotRecord({ type: 'tool.execution_complete', data: { toolCallId: 't1' } })?.signal, {
      kind: 'activity',
    });
    assert.deepEqual(parseCopilotRecord({ type: 'session.error', data: { message: 'boom' } })?.signal, {
      kind: 'error',
      message: 'boom',
    });
    assert.equal(
      parseCopilotRecord({ type: 'assistant.message', data: { parentToolCallId: 'p1', content: '子代理' } }),
      null,
    );
  });

  test('CodeBuddy / WorkBuddy：提取 <user_query>，元消息忽略，工具/推理算活动', () => {
    assert.deepEqual(
      parseCodeBuddyRecord({
        type: 'message',
        role: 'user',
        cwd: '/work/wb',
        sessionId: 'wb-1',
        content: [{ type: 'input_text', text: '注入上下文<user_query>帮我改样式</user_query>' }],
      }),
      { sessionId: 'wb-1', cwd: '/work/wb', signal: { kind: 'start' } },
    );
    assert.equal(
      parseCodeBuddyRecord({
        type: 'message',
        role: 'user',
        content: [{ type: 'text', text: '提醒' }],
        providerData: { isMeta: true },
      })?.signal,
      undefined,
    );
    assert.deepEqual(
      parseCodeBuddyRecord({
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: '改好了' }],
      })?.signal,
      { kind: 'complete', text: '改好了' },
    );
    assert.deepEqual(parseCodeBuddyRecord({ type: 'function_call', name: 'Edit' })?.signal, { kind: 'activity' });
    assert.deepEqual(parseCodeBuddyRecord({ type: 'reasoning', rawContent: [] })?.signal, { kind: 'activity' });
    assert.equal(parseCodeBuddyRecord({ type: 'ai-title', aiTitle: '标题' })?.signal, undefined);
  });

  test('豆包工作 trajectory：用户 → start，工具 / tool_calls → activity，纯文本回复 → complete', () => {
    assert.deepEqual(parseDoubaoWorkRecord({ role: 'user', content: '查网络' })?.signal, { kind: 'start' });
    assert.deepEqual(
      parseDoubaoWorkRecord({ role: 'assistant', tool_calls: [{ function: { name: 'PowerShell' } }] })?.signal,
      { kind: 'activity' },
    );
    assert.deepEqual(parseDoubaoWorkRecord({ role: 'tool', content: 'ok' })?.signal, { kind: 'activity' });
    assert.deepEqual(parseDoubaoWorkRecord({ role: 'assistant', content: '查完了' })?.signal, {
      kind: 'complete',
      text: '查完了',
    });
  });
});

describe('ExternalAgentTracker —— 状态机', () => {
  const fresh = () => new ExternalAgentTracker({ stallMs: STALL, now: () => 0 });

  test('start → thinking，activity → working，complete → success + 一次完成通知', () => {
    const tracker = fresh();
    const m = meta('claude');
    const a1 = tracker.ingest(m, { kind: 'start' }, 1000);
    assert.equal(statuses(a1)[0].state, 'thinking');
    assert.equal(statuses(a1)[0].task, 'Claude Code · dsh-pet');
    assert.equal(a1[0].type === 'status' && a1[0].sessionId, 'ext:claude:s1');

    const a2 = tracker.ingest(m, { kind: 'activity' }, 2000);
    assert.equal(statuses(a2)[0].state, 'working');

    const a3 = tracker.ingest(m, { kind: 'complete', text: '改完了' }, 3000);
    assert.equal(statuses(a3)[0].state, 'success');
    const n3 = notifies(a3);
    assert.equal(n3.length, 1);
    assert.deepEqual(n3[0].frame, {
      type: 'external/agent',
      source: 'claude',
      kind: 'completed',
      project: 'dsh-pet',
      text: '改完了',
    });

    // 重复的 complete 不重复通知
    const a4 = tracker.ingest(m, { kind: 'complete', text: '改完了' }, 3500);
    assert.equal(notifies(a4).length, 0);
  });

  test('error / aborted → error 状态 + 出错通知，不重复', () => {
    const tracker = fresh();
    const m = meta('codex', 't1', 'proj');
    tracker.ingest(m, { kind: 'start' }, 1000);
    const err = tracker.ingest(m, { kind: 'aborted' }, 2000);
    assert.equal(statuses(err)[0].state, 'error');
    assert.equal(notifies(err)[0].frame.kind, 'error');
    assert.equal(notifies(err)[0].frame.project, 'proj');
    assert.equal(notifies(tracker.ingest(m, { kind: 'aborted' }, 2500)).length, 0);
  });

  test('进行中超过阈值 → 等待并提醒一次；恢复活动后回到 working，可再次超时', () => {
    const tracker = fresh();
    const m = meta('codex');
    tracker.ingest(m, { kind: 'start' }, 0);
    tracker.ingest(m, { kind: 'activity' }, 1 * MINUTE);

    // 未到阈值：无动作
    assert.equal(tracker.tick(3 * MINUTE).length, 0);

    const stalled = tracker.tick(4 * MINUTE);
    const s = statuses(stalled);
    assert.equal(s.length, 1);
    assert.equal(s[0].state, 'waiting');
    assert.match(String(s[0].task), /（3分钟无动静）/);
    const n = notifies(stalled);
    assert.equal(n.length, 1);
    assert.equal(n[0].frame.kind, 'waiting');
    assert.equal(n[0].frame.source, 'codex');

    // 等待态重复 tick 不再提醒
    assert.equal(tracker.tick(5 * MINUTE).length, 0);

    // 恢复活动：无信号的新行 touch 也切回 working
    const resumed = tracker.touch(m, 6 * MINUTE);
    assert.equal(statuses(resumed)[0].state, 'working');
    assert.equal(notifies(resumed).length, 0);

    // 再次超时：重新提醒
    const again = tracker.tick(9 * MINUTE);
    assert.equal(statuses(again)[0].state, 'waiting');
    assert.equal(notifies(again).length, 1);
  });

  test('终态保留 5 秒后自动清理；等待态超时清理', () => {
    const tracker = fresh();
    const m = meta('claude');
    tracker.ingest(m, { kind: 'start' }, 0);
    tracker.ingest(m, { kind: 'complete', text: 'ok' }, 1000);
    assert.equal(tracker.tick(5000).length, 0);
    const cleared = tracker.tick(6000);
    const s = statuses(cleared);
    assert.equal(s.length, 1);
    assert.equal(s[0].state, null);
    assert.equal(s[0].sessionId, 'ext:claude:s1');

    const w = meta('claude', 's2');
    tracker.ingest(w, { kind: 'start' }, 10_000);
    tracker.tick(10_000 + STALL); // 进入等待
    const kept = tracker.tick(10_000 + STALL + 29 * MINUTE);
    assert.equal(kept.length, 0);
    const stale = tracker.tick(10_000 + STALL + 31 * MINUTE);
    assert.equal(statuses(stale)[0].state, null);
    assert.equal(tracker.has(w.key), false);
  });

  test('seed 回放重建当前状态且不发历史通知；已结束的会话不出状态', () => {
    const tracker = fresh();
    const done = meta('claude', 'old');
    const seededDone = tracker.seed(done, [{ kind: 'start' }, { kind: 'complete', text: 'old' }], 0, 1000);
    assert.deepEqual(seededDone, []);

    const running = meta('codex', 'now', 'proj');
    const seededRunning = tracker.seed(running, [{ kind: 'start' }, { kind: 'activity' }], 1000, 2000);
    assert.equal(notifies(seededRunning).length, 0);
    assert.equal(statuses(seededRunning)[0].state, 'working');
    assert.equal(statuses(seededRunning)[0].task, 'ChatGPT · proj');

    // 早已超过阈值的历史会话 → 直接显示 waiting，但不推通知
    const hung = meta('claude', 'hung', 'proj');
    const seededHung = tracker.seed(hung, [{ kind: 'start' }, { kind: 'activity' }], 0, 4 * MINUTE);
    assert.equal(notifies(seededHung).length, 0);
    assert.equal(statuses(seededHung)[0].state, 'waiting');
  });

  test('forget / reset 清掉展示条目', () => {
    const tracker = fresh();
    const m = meta('claude');
    tracker.ingest(m, { kind: 'start' }, 0);
    assert.equal(statuses(tracker.reset())[0].state, null);
    assert.equal(tracker.sessionIds().length, 0);

    tracker.ingest(m, { kind: 'start' }, 10);
    assert.equal(statuses(tracker.forget(m.key))[0].state, null);
    assert.deepEqual(tracker.forget(m.key), []);
  });
});
