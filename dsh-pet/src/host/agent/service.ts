/**
 * 代操作委托服务：请求 → 确认卡片（超时自动拒绝）→ 投递 DSH 会话 → 进度 / 取消 / 结果与审计。
 *
 * 状态写入 `/state` 的 `sections.agent`，由对话面板读取渲染；执行完全交给 DSH 内置 CUA，
 * 本模块不碰输入注入、不申请权限。所有确认超时与拒绝路径都保证「零操作发出」。
 * @module dsh-pet/src/host/agent/service
 */
import { randomUUID } from 'node:crypto';
import type { AgentDecision, AgentLast, AgentSnapshot } from '../../shared/agent.ts';
import { AGENT_CONFIRM_TIMEOUT_MS, AGENT_TASK_MAX, emptyAgentSnapshot } from '../../shared/agent.ts';
import type { PollStateStore } from '../state.ts';
import type { FileLogger } from '../log-file.ts';
import { displayAppName, narrateOperation } from '../cua/narrate.ts';
import { sessionIdOf, shouldNotifySession } from '../notify-events.ts';
import { isSensitiveDelegationApp, isSensitiveTaskText } from './policy.ts';
import type { AgentAuditLog } from './audit.ts';
import type { AgentDispatch } from './dsh-dispatch.ts';
import type { LocalAgentExecutor, LocalAgentProgress } from './local-operator.ts';

/** 本地代操作在 trustedSessions / 会话匹配里使用的伪会话 id（独立模式没有 DSH 会话）。 */
const LOCAL_SESSION_ID = 'standalone-local';

/** 委托服务依赖。 */
export interface AgentDelegatorDeps {
  readonly state: PollStateStore;
  readonly log: FileLogger;
  readonly audit: AgentAuditLog;
  readonly dispatch: AgentDispatch;
  /** 软取宿主服务（sessionController / agents）。 */
  readonly getService: (name: string) => unknown;
  /** DSH 内置 CUA 是否可用（与 capabilities.cua 同源）。 */
  readonly isCuaAvailable: () => boolean;
  /** 独立幕模式的本地代操作执行器；缺省 = 不支持本地代操作。 */
  readonly localExecutor?: LocalAgentExecutor;
  /** 确认超时（毫秒）；缺省 30s，测试可缩短。 */
  readonly confirmTimeoutMs?: number;
  readonly now?: () => number;
  /** 委托以非 done 结束（取消 / 出错 / 拒绝）时通知 CUA 叙事复位，避免补发「搞定啦～」。 */
  readonly onStopped?: () => void;
  /** 本地代操作接入宠物叙事 / 活跃状态：开始、每步进度、结束（done 决定是否补完成尾巴）。 */
  readonly onLocalStart?: () => void;
  readonly onLocalProgress?: (progress: LocalAgentProgress) => void;
  readonly onLocalEnd?: (done: boolean) => void;
}

/** 请求结果。 */
export type AgentRequestResult =
  | { readonly ok: true; readonly requestId: string; readonly phase: 'confirming' | 'running' }
  | { readonly ok: false; readonly reason: 'bad-request' | 'unsupported'; readonly message: string };

/** 确认 / 取消结果。 */
export type AgentActionResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'bad-request' | 'generate-error'; readonly message: string };

/** 代操作委托服务对外面。 */
export interface AgentDelegator {
  /** 订阅宿主事件；返回退订函数（也清定时器）。 */
  attach(ctx: unknown): () => void;
  /** 创建一次委托请求（进入待确认；可信会话直接执行）。 */
  request(text: string, opts?: { sessionId?: string }): Promise<AgentRequestResult>;
  /** 处理确认卡片选择。 */
  decide(requestId: string, decision: AgentDecision): Promise<AgentActionResult>;
  /** 取消待确认或执行中的委托。 */
  cancel(): Promise<AgentActionResult>;
  /** 当前快照（测试 / 诊断用）。 */
  snapshot(): AgentSnapshot;
  /** 重新探测能力位并写入状态。 */
  refresh(): void;
  /** 清定时器。 */
  dispose(): void;
}

/** 从 CUA 事件里读目标应用名（submit 的 target.appName；prepare 可能没有）。 */
function eventAppName(event: unknown): string {
  if (!event || typeof event !== 'object') return '';
  const e = event as { target?: { appName?: unknown } | null; appName?: unknown };
  const raw = e.target && typeof e.target === 'object' ? e.target.appName : e.appName;
  return typeof raw === 'string' ? raw : '';
}

/**
 * 造代操作委托服务。
 *
 * @param deps - 状态、审计、投递器与能力探测。
 * @returns 委托服务实例。
 */
export function createAgentDelegator(deps: AgentDelegatorDeps): AgentDelegator {
  const { state, log, audit, dispatch, getService } = deps;
  const now = deps.now ?? Date.now;
  const confirmTimeoutMs = deps.confirmTimeoutMs ?? AGENT_CONFIRM_TIMEOUT_MS;

  let snap: AgentSnapshot = emptyAgentSnapshot();
  /** 跟踪到的最近一个普通（非子代理）会话 id。 */
  let lastSessionId = '';
  /** 待确认 / 执行中绑定的目标会话。 */
  let activeSessionId = '';
  /** 允许本会话后续委托免确认（「允许本任务」）。 */
  const trustedSessions = new Set<string>();
  /** 最近一次 CUA 目标应用名（prepare 事件可能不带 target）。 */
  let lastCuaApp = '';
  let confirmTimer: ReturnType<typeof setTimeout> | null = null;
  let busy = false;
  /** 新委托的创建流程（含控制器预检 await）是否在途：防止并发请求互相覆盖确认卡。 */
  let requestInflight = false;
  /** 本次委托的执行路径：DSH 内置 CUA（方案 A）或独立模式本地执行器。 */
  let activeMode: 'dsh' | 'local' = 'dsh';
  /** 本地执行器取消控制器；仅 local 运行中非空。 */
  let activeLocal: AbortController | null = null;
  /** 每次 finish / 取消递增：让迟到的本地回调失效。 */
  let activeRunToken = 0;
  /** 本地代操作的叙事活跃占位是否已开启（与 onLocalStart / onLocalEnd 配对）。 */
  let localNarrating = false;

  const clearConfirmTimer = (): void => {
    if (confirmTimer !== null) {
      clearTimeout(confirmTimer);
      confirmTimer = null;
    }
  };

  /** DSH 方案 A 能力位：内置 CUA 可用 + 宿主提供会话投递接口。 */
  const dshAvailability = (): { available: boolean; unavailableReason: string } => {
    if (!deps.isCuaAvailable()) return { available: false, unavailableReason: 'cua-unavailable' };
    const controller = getService('sessionController') as { resolveAgent?: unknown; prompt?: unknown } | undefined;
    const agents = getService('agents') as { get?: unknown; list?: unknown } | undefined;
    const hasController =
      controller !== undefined &&
      (typeof controller.resolveAgent === 'function' || typeof controller.prompt === 'function');
    const hasAgents = agents !== undefined && typeof agents.get === 'function';
    if (!hasController && !hasAgents) return { available: false, unavailableReason: 'host-api-unavailable' };
    return { available: true, unavailableReason: '' };
  };

  /** 当前能力位：优先 DSH 内置 CUA；独立模式回落本地执行器（未就绪时给出具体原因）。 */
  const detectAvailability = (): { available: boolean; unavailableReason: string } => {
    const dsh = dshAvailability();
    if (dsh.available) return dsh;
    if (deps.localExecutor !== undefined) {
      if (deps.localExecutor.available()) return { available: true, unavailableReason: '' };
      const why = deps.localExecutor.unavailableReason();
      return {
        available: false,
        unavailableReason:
          why === 'model' ? 'local-model-unavailable' : why === 'controller' ? 'local-controller' : 'local-unavailable',
      };
    }
    return dsh;
  };

  const publish = (patch: Partial<AgentSnapshot> = {}): void => {
    snap = { ...snap, ...detectAvailability(), ...patch };
    state.writeSection('agent', snap);
  };

  /** 结束当前委托并回到空闲：保留终态结果，清掉任务原文与倒计时。 */
  const finish = (result: AgentLast['result'], reason: string, app = ''): void => {
    const at = now();
    const last: AgentLast = { result, reason, at };
    audit.append({ ts: at, action: 'result', app, result: reason || result });
    clearConfirmTimer();
    activeRunToken += 1;
    activeLocal?.abort();
    activeLocal = null;
    const endLocalNarration = localNarrating;
    localNarrating = false;
    activeMode = 'dsh';
    activeSessionId = '';
    lastCuaApp = '';
    busy = false;
    snap = { ...snap, phase: 'idle', requestId: null, task: '', deadlineAt: null, progress: null, last };
    publish(snap);
    if (endLocalNarration) deps.onLocalEnd?.(result === 'done');
    if (result !== 'done') deps.onStopped?.();
    log.info(`[dsh-pet] 代操作结束 result=${result} reason=${reason || '-'}`);
  };

  const rejectWithIdle = (reason: string, auditResult: string): void => {
    const at = now();
    audit.append({ ts: at, action: 'decide', app: '', result: auditResult });
    clearConfirmTimer();
    activeMode = 'dsh';
    activeSessionId = '';
    lastCuaApp = '';
    busy = false;
    snap = {
      ...snap,
      phase: 'idle',
      requestId: null,
      task: '',
      deadlineAt: null,
      progress: null,
      last: { result: 'rejected', reason, at },
    };
    publish(snap);
    log.info(`[dsh-pet] 代操作已拒绝 reason=${reason}`);
  };

  /** 选目标会话：请求显式给的优先，其次最近事件会话，最后取在线 Agent 列表最后一个。 */
  const pickSessionId = (explicit?: string): string => {
    if (typeof explicit === 'string' && explicit.trim() !== '') return explicit.trim();
    if (lastSessionId !== '') return lastSessionId;
    const agents = getService('agents') as { list?: () => unknown } | undefined;
    if (agents && typeof agents.list === 'function') {
      try {
        const list = agents.list();
        if (Array.isArray(list)) {
          for (let i = list.length - 1; i >= 0; i -= 1) {
            const item = list[i] as { id?: unknown; session?: { id?: unknown } } | null;
            const id = typeof item?.id === 'string' ? item.id : item?.session?.id;
            if (typeof id === 'string' && id !== '') return id;
          }
        }
      } catch {
        /* 列表不可用：按无会话处理 */
      }
    }
    return '';
  };

  /** 启动本地执行器：异步跑循环，回调更新状态；结束由调用方发起的取消或 run 的结果收口。 */
  const startLocalDispatch = (requestId: string, task: string): AgentActionResult => {
    const executor = deps.localExecutor;
    if (executor === undefined || !executor.available()) {
      finish('error', 'local-unavailable');
      return { ok: false, reason: 'generate-error', message: '独立模式本地代操作不可用' };
    }
    publish({ phase: 'running', requestId, task, deadlineAt: null, progress: null });
    const controller = new AbortController();
    activeLocal = controller;
    const token = activeRunToken;
    localNarrating = true;
    deps.onLocalStart?.();
    void executor
      .run(task, {
        signal: controller.signal,
        onProgress: (progress) => {
          if (activeRunToken !== token || snap.phase !== 'running') return;
          if (progress.app !== '') lastCuaApp = progress.app;
          const shown = displayAppName(progress.app) ?? '';
          publish({
            progress: { action: progress.action, app: shown, label: progress.label, at: now() },
          });
          if (progress.action !== '') {
            audit.append({ ts: now(), action: progress.action, app: shown, result: 'observed' });
          }
          deps.onLocalProgress?.(progress);
        },
        onSensitiveApp: (app) => {
          if (activeRunToken !== token || snap.phase !== 'running') return;
          lastCuaApp = app;
          denySensitive(app);
        },
      })
      .then((outcome) => {
        if (activeRunToken !== token || snap.phase !== 'running') return;
        const app = displayAppName(outcome.app ?? lastCuaApp) ?? '';
        if (outcome.result === 'done') finish('done', outcome.reason || 'completed', app);
        else if (outcome.result === 'cancelled') finish('cancelled', outcome.reason || 'user', app);
        else finish('error', outcome.reason || 'local-error', app);
      })
      .catch((e: unknown) => {
        if (activeRunToken !== token || snap.phase !== 'running') return;
        log.warn(`[dsh-pet] 本地代操作异常：${e instanceof Error ? e.message : String(e)}`);
        finish('error', 'local-error');
      });
    return { ok: true };
  };

  /** 启动投递：置 running 并异步送进会话；失败回到 idle + error。 */
  const startDispatch = async (requestId: string, task: string): Promise<AgentActionResult> => {
    if (activeMode === 'local') return startLocalDispatch(requestId, task);
    const sessionId = activeSessionId;
    publish({
      phase: 'running',
      requestId,
      task,
      deadlineAt: null,
      progress: null,
    });
    let result: Awaited<ReturnType<AgentDispatch['send']>>;
    try {
      result = await dispatch.send(sessionId, task);
    } catch (e) {
      result = { ok: false, message: e instanceof Error ? e.message : String(e) };
    }
    if (!result.ok) {
      log.warn(`[dsh-pet] 代操作投递失败：${result.message}`);
      audit.append({ ts: now(), action: 'dispatch', app: '', result: 'error' });
      finish('error', 'dispatch-failed');
      return { ok: false, reason: 'generate-error', message: result.message };
    }
    return { ok: true };
  };

  /** 敏感应用命中：立刻取消会话并标记错误。 */
  const denySensitive = (app: string): void => {
    const sessionId = activeSessionId;
    if (activeMode === 'dsh' && sessionId !== '') void dispatch.cancel(sessionId);
    const shown = displayAppName(app) ?? '';
    audit.append({ ts: now(), action: 'operation', app: shown, result: 'denied-sensitive-app' });
    finish('error', 'sensitive-app', shown);
  };

  /** CUA 事件 → 进度 / 敏感应用拦截。 */
  const onCuaEvent = (raw: unknown, isPrepare: boolean): void => {
    if (snap.phase !== 'running' || activeMode !== 'dsh') return;
    if (!raw || typeof raw !== 'object') return;
    const e = raw as { method?: unknown; input?: unknown };
    const method = typeof e.method === 'string' ? e.method : '';
    const rawApp = eventAppName(raw);
    if (rawApp !== '') lastCuaApp = rawApp;
    const app = rawApp !== '' ? rawApp : lastCuaApp;
    if (app !== '' && isSensitiveDelegationApp(app)) {
      denySensitive(app);
      return;
    }
    const shown = displayAppName(app) ?? '';
    const narration = narrateOperation(method, e.input, shown === '' ? undefined : shown);
    publish({
      progress: { action: method, app: shown, label: narration.text, at: now() },
    });
    // 只在 submit 记一条动作审计；prepare 只是同一动作的执行前通知，不重复记录。
    if (!isPrepare && method !== '') {
      audit.append({ ts: now(), action: method, app: shown, result: 'observed' });
    }
  };

  const onSessionEvent = (session: unknown, event: unknown): void => {
    if (!shouldNotifySession(session)) return;
    const sid = sessionIdOf(session);
    if (sid === '' || sid === 'unknown') return;
    lastSessionId = sid;
    if (snap.phase !== 'running' || activeSessionId === '' || sid !== activeSessionId) return;
    const e = event as { type?: unknown; data?: { reason?: { kind?: unknown } } } | null;
    if (e?.type !== 'turn/end') return;
    const kind = typeof e.data?.reason?.kind === 'string' ? e.data.reason.kind : '';
    if (kind === 'completed') finish('done', 'completed', displayAppName(lastCuaApp) ?? '');
    else if (kind === 'aborted') finish('cancelled', 'aborted', displayAppName(lastCuaApp) ?? '');
    else if (kind === 'error' || kind === 'max-tokens' || kind === 'blocked') {
      finish('error', kind === 'error' ? 'turn-error' : kind, displayAppName(lastCuaApp) ?? '');
    }
  };

  const onAgentError = (payload: unknown): void => {
    if (snap.phase !== 'running' || activeMode !== 'dsh') return;
    const p = payload as { agent?: { id?: unknown } } | null;
    const id = typeof p?.agent?.id === 'string' ? p.agent.id : '';
    if (id !== '' && activeSessionId !== '' && id !== activeSessionId) return;
    finish('error', 'turn-error');
  };

  return {
    attach(ctx: unknown): () => void {
      if (!ctx || (typeof ctx !== 'object' && typeof ctx !== 'function')) {
        publish();
        return () => disposeAll();
      }
      const c = ctx as {
        on?: (event: string, handler: (...args: unknown[]) => void) => (() => void) | void;
      };
      const disposers: Array<() => void> = [];
      if (typeof c.on === 'function') {
        const sub = (event: string, handler: (...args: unknown[]) => void): void => {
          try {
            const d = c.on!(event, handler);
            if (typeof d === 'function') disposers.push(d);
          } catch {
            /* 旧版宿主没有该事件：少一类反应，不报错 */
          }
        };
        sub('session/event', (session, event) => onSessionEvent(session, event));
        sub('session/created', (session) => onSessionEvent(session, null));
        sub('cua/operation-submit', (event) => onCuaEvent(event, false));
        sub('cua/operation-prepare', (event) => onCuaEvent(event, true));
        sub('agent/error', (payload) => onAgentError(payload));
      }
      publish();
      return () => {
        for (const d of disposers) {
          try {
            d();
          } catch {
            /* 退订失败不影响卸载 */
          }
        }
        disposeAll();
      };
    },
    async request(text, opts): Promise<AgentRequestResult> {
      if (busy || snap.phase !== 'idle' || requestInflight) {
        return { ok: false, reason: 'bad-request', message: '已有一个委托在确认或执行中' };
      }
      const task = text.trim();
      if (task === '') return { ok: false, reason: 'bad-request', message: '任务内容不能为空' };
      if ([...task].length > AGENT_TASK_MAX) {
        return { ok: false, reason: 'bad-request', message: `任务过长（最多 ${AGENT_TASK_MAX} 字）` };
      }
      requestInflight = true;
      try {
        let avail = detectAvailability();
        let localProbed = false;
        // 上次预检失败留下的不可用状态：请求时重试一次控制器预检，给用户恢复的机会。
        if (
          !avail.available &&
          avail.unavailableReason === 'local-controller' &&
          deps.localExecutor?.probe !== undefined &&
          !dshAvailability().available
        ) {
          localProbed = true;
          await deps.localExecutor.probe();
          avail = detectAvailability();
        }
        publish(avail);
        if (!avail.available) {
          const message =
            avail.unavailableReason === 'local-model-unavailable'
              ? '当前环境不支持代操作（独立模式尚未配置可用的视觉模型，请先在 AI 设置里配置）'
              : avail.unavailableReason === 'local-controller'
                ? '当前环境不支持代操作（本地控制组件启动失败，可能被安全软件拦截；详情见日志）'
                : avail.unavailableReason === 'local-unavailable'
                  ? '当前环境不支持代操作（独立模式本地控制暂仅支持 Windows）'
                  : '当前环境不支持代操作（需要 DSH 内置 CUA）';
          return { ok: false, reason: 'unsupported', message };
        }
        if (isSensitiveTaskText(task)) {
          audit.append({ ts: now(), action: 'delegate', app: '', result: 'denied-sensitive-app' });
          return { ok: false, reason: 'unsupported', message: '涉及密码管理器 / 银行 / 支付类操作，默认拒绝委托' };
        }
        const useLocal = !dshAvailability().available && deps.localExecutor !== undefined;
        // 独立模式进入确认卡片前先实测本地控制器：编不出来 / 起不来就当场如实拒绝，不让用户确认后才失败。
        if (useLocal && !localProbed && deps.localExecutor?.probe !== undefined) {
          const probed = await deps.localExecutor.probe();
          if (!probed.ok) {
            publish(detectAvailability());
            return {
              ok: false,
              reason: 'unsupported',
              message: `当前环境不支持代操作（${probed.message || '本地控制组件不可用'}）`,
            };
          }
        }
        const sessionId = useLocal ? LOCAL_SESSION_ID : pickSessionId(opts?.sessionId);
        if (sessionId === '') {
          return { ok: false, reason: 'unsupported', message: '当前没有可用的 DSH 会话' };
        }
        const requestId = randomUUID();
        activeMode = useLocal ? 'local' : 'dsh';
        activeSessionId = sessionId;
        busy = true;
        audit.append({ ts: now(), action: 'delegate', app: '', result: 'pending' });

        if (trustedSessions.has(sessionId)) {
          audit.append({ ts: now(), action: 'decide', app: '', result: 'allow-task-auto' });
          const started = await startDispatch(requestId, task);
          if (!started.ok) return { ok: false, reason: 'unsupported', message: started.message };
          return { ok: true, requestId, phase: 'running' };
        }

        publish({
          phase: 'confirming',
          requestId,
          task,
          deadlineAt: now() + confirmTimeoutMs,
          progress: null,
        });
        clearConfirmTimer();
        confirmTimer = setTimeout(() => {
          confirmTimer = null;
          if (snap.phase === 'confirming' && snap.requestId === requestId) {
            rejectWithIdle('timeout', 'timeout');
          }
        }, confirmTimeoutMs);
        confirmTimer.unref?.();
        return { ok: true, requestId, phase: 'confirming' };
      } finally {
        requestInflight = false;
      }
    },
    async decide(requestId, decision): Promise<AgentActionResult> {
      if (snap.phase !== 'confirming' || snap.requestId !== requestId) {
        return { ok: false, reason: 'bad-request', message: '确认请求已失效或不存在' };
      }
      if (decision === 'reject') {
        rejectWithIdle('user', 'rejected');
        return { ok: true };
      }
      const task = snap.task;
      const sessionId = activeSessionId;
      // 独立模式没有 DSH 会话边界：伪会话 id 固定，写入信任会让整进程后续任务自动执行；
      // 因此「允许本任务」在本地路径只对本次生效，与「允许这一次」一致。
      const persistTrust = decision === 'task' && sessionId !== '' && activeMode !== 'local';
      clearConfirmTimer();
      audit.append({
        ts: now(),
        action: 'decide',
        app: '',
        result: persistTrust ? 'allow-task' : 'allowed',
      });
      if (persistTrust) {
        trustedSessions.add(sessionId);
        if (trustedSessions.size > 32) {
          const first = trustedSessions.values().next().value;
          if (first !== undefined) trustedSessions.delete(first);
        }
      }
      const started = await startDispatch(requestId, task);
      if (!started.ok) return started;
      return { ok: true };
    },
    async cancel(): Promise<AgentActionResult> {
      if (snap.phase === 'idle') return { ok: true };
      if (snap.phase === 'confirming') {
        audit.append({ ts: now(), action: 'cancel', app: '', result: 'cancelled' });
        finish('cancelled', 'user');
        return { ok: true };
      }
      const sessionId = activeSessionId;
      if (activeMode === 'dsh' && sessionId !== '') {
        try {
          await dispatch.cancel(sessionId);
        } catch {
          /* 取消失败也要把本侧状态收回到空闲 */
        }
      }
      finish('cancelled', 'user');
      return { ok: true };
    },
    snapshot(): AgentSnapshot {
      return snap;
    },
    refresh(): void {
      publish();
    },
    dispose(): void {
      disposeAll();
    },
  };

  function disposeAll(): void {
    clearConfirmTimer();
    activeRunToken += 1;
    activeLocal?.abort();
    activeLocal = null;
    if (localNarrating) {
      localNarrating = false;
      deps.onLocalEnd?.(false);
    }
    activeMode = 'dsh';
    busy = false;
    activeSessionId = '';
  }
}
