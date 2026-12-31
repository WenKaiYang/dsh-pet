/**
 * 外部开发工具监听（host 插件侧）：轮询本机常见 AI 编程工具的本地会话文件，
 * 把增量事件交给 ExternalAgentTracker 折叠，再写进工作状态 store 与通知帧。
 *
 * 只读：不修改、不锁任何外部文件，不依赖这些工具装 hook / 插件；会话目录不存在时静默跳过。
 * 配置项 `externalAgents` 每次巡检现读：开关、来源与卡住阈值改完下一拍生效，不必重启。
 * @module dsh-pet/src/host/plugin/external-agents
 */
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { readAllConfig, type ConfigPaths } from '../config.ts';
import {
  EXTERNAL_AGENT_SOURCES,
  ExternalAgentTracker,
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
  type ExternalAgentRecordInfo,
  type ExternalAgentSignal,
  type ExternalAgentSource,
} from '../external-agents.ts';
import type { HostNotifyFrame } from '../notify-events.ts';
import type { WorkStatusStore } from '../work-status.ts';
import type { HostContext } from './context.ts';
import type { HostSetup } from './setup.ts';

/** 巡检间隔（ms）：两个工具都是本地追加写文件，1.5s 足够及时又不费 CPU。 */
export const EXTERNAL_AGENTS_POLL_MS = 1500;

/** 首次发现文件时，只有这么久之内还在写的文件才回放尾部重建状态（ms）。 */
export const EXTERNAL_AGENTS_SEED_WINDOW_MS = 10 * 60_000;

/** 回放尾部最多读这么多字节（毫秒级完成，足够覆盖最近几轮）。 */
const SEED_TAIL_BYTES = 256 * 1024;

/** 读会话元信息（项目与会话 id）时最多读这么多字节。 */
const META_PREFIX_BYTES = 32 * 1024;

/** 单次追加超过这么多字节时放弃逐行解析，改为重建基线（防止异常大文件卡住事件循环）。 */
const MAX_APPEND_BYTES = 8 * 1024 * 1024;

/** 外部代理监听配置（成品配置 main.externalAgents）：每个来源一个开关。 */
export interface ExternalAgentsSettings extends Record<ExternalAgentSource, boolean> {
  /** 总开关。 */
  enabled: boolean;
  /** 「长时间无新输出」阈值（秒）。 */
  stallSec: number;
}

/** 配置缺省值（内置默认 config.jsonc 里的同一份数值）。 */
export const EXTERNAL_AGENTS_DEFAULTS: ExternalAgentsSettings = {
  enabled: true,
  claude: true,
  codex: true,
  gemini: true,
  qwen: true,
  kimi: true,
  copilot: true,
  codebuddy: true,
  qoder: true,
  workbuddy: true,
  doubaowork: true,
  stallSec: 180,
};

/**
 * 从成品配置 main 条目读出 externalAgents 段；缺失 / 类型不对的字段逐项回落默认值。
 *
 * @param main - readAllConfig(paths).main。
 * @returns 生效配置。
 */
export function readExternalAgentsSettings(main: Record<string, unknown> | undefined): ExternalAgentsSettings {
  const raw = main?.externalAgents;
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const boolOf = (value: unknown, fallback: boolean): boolean => (typeof value === 'boolean' ? value : fallback);
  const stallRaw = o.stallSec;
  const stallSec =
    typeof stallRaw === 'number' && Number.isFinite(stallRaw) && stallRaw >= 15 && stallRaw <= 7200
      ? stallRaw
      : EXTERNAL_AGENTS_DEFAULTS.stallSec;
  const settings = {
    enabled: boolOf(o.enabled, EXTERNAL_AGENTS_DEFAULTS.enabled),
    stallSec,
  } as ExternalAgentsSettings;
  for (const source of EXTERNAL_AGENT_SOURCES) {
    settings[source] = boolOf(o[source], EXTERNAL_AGENTS_DEFAULTS[source]);
  }
  return settings;
}

/** 监听器依赖：apply 显式传入；测试注入临时目录与假时钟。 */
export interface ExternalAgentWatcherDeps {
  /** 配置文件路径（默认配置 + 用户层）；settings 缺省时从这里现读。 */
  configPaths?: ConfigPaths;
  /** 直接提供配置读取函数（测试用）；优先于 configPaths。 */
  settings?: () => ExternalAgentsSettings;
  /** 工作状态 store。 */
  workStatus: Pick<WorkStatusStore, 'setState' | 'setTask' | 'clear'>;
  /** 工作状态快照发布回调（写 S）。 */
  publishWorkStatus: () => void;
  /** 通知帧出口（写 sections.notify）。 */
  pushNotifyFrame: (frame: HostNotifyFrame) => void;
  /** 日志出口。 */
  log?: Pick<HostSetup['log'], 'info' | 'warn'>;
  /** 用户主目录；缺省 os.homedir()（测试注入临时目录）。 */
  homeDir?: string;
  /** 时间源；测试注入固定时钟。 */
  now?: () => number;
}

/** 监听器句柄。 */
export interface ExternalAgentWatcher {
  /** 执行一拍巡检。 */
  tick(): void;
  /** 停用：清掉外部代理写的工作状态并停止响应后续 tick。 */
  dispose(): void;
}

/** 一个被跟踪的会话文件。 */
interface FileTrack {
  source: ExternalAgentSource;
  meta: ExternalAgentMeta;
  /** 已处理到最后一个换行的位置（字节）。 */
  offset: number;
  /** offset 之后已读出但还没遇到换行的半行字节。 */
  carry: Buffer;
  mtimeMs: number;
}

/** 从文件指定位置读至多 length 字节。 */
function readBytes(path: string, position: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.alloc(length);
    const read = readSync(fd, buf, 0, length, position);
    return buf.subarray(0, read);
  } finally {
    closeSync(fd);
  }
}

/** 把缓冲区切成「到最后一个换行为止的完整部分」与「之后的半行」。 */
function splitCompleteLines(buf: Buffer): { complete: Buffer; carry: Buffer } {
  const lastNl = buf.lastIndexOf(0x0a);
  if (lastNl < 0) return { complete: Buffer.alloc(0), carry: buf };
  return { complete: buf.subarray(0, lastNl + 1), carry: buf.subarray(lastNl + 1) };
}

/** 完整行缓冲 → 非空行文本数组（去掉 \r 与空行）。 */
function linesOf(complete: Buffer): string[] {
  if (complete.length === 0) return [];
  return complete
    .toString('utf8')
    .split('\n')
    .map((line) => line.replace(/\r$/u, ''))
    .filter((line) => line.trim() !== '');
}

/** 解析一行记录（按来源选解析器）；JSON 损坏返回 null。 */
function parseRecord(source: ExternalAgentSource, line: string): ExternalAgentRecordInfo | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  switch (source) {
    case 'claude':
      return parseClaudeRecord(parsed);
    case 'codex':
      return parseCodexRecord(parsed);
    case 'gemini':
      return parseGeminiRecord(parsed);
    case 'qwen':
      return parseQwenRecord(parsed);
    case 'kimi':
      return parseKimiRecord(parsed);
    case 'copilot':
      return parseCopilotRecord(parsed);
    case 'codebuddy':
    case 'workbuddy':
      return parseCodeBuddyRecord(parsed);
    case 'qoder':
      return parseClaudeRecord(parsed);
    case 'doubaowork':
      return parseDoubaoWorkRecord(parsed);
  }
}

/** 把解析出的元信息合并进会话身份（id / 项目名只增不改空值）。 */
function applyInfo(meta: ExternalAgentMeta, info: { cwd?: string; sessionId?: string }): ExternalAgentMeta {
  let next = meta;
  if (info.sessionId && info.sessionId !== next.id) next = { ...next, id: info.sessionId };
  if (info.cwd) {
    const project = projectNameFromCwd(info.cwd);
    if (project !== '' && project !== next.project) next = { ...next, project };
  }
  return next;
}

/** 从路径推导会话 id（文件名或标准目录布局里的会话目录名）。 */
function idOfPath(source: ExternalAgentSource, path: string): string {
  if (source === 'kimi') return basename(dirname(dirname(dirname(path))));
  if (source === 'copilot') return basename(dirname(path));
  if (source === 'doubaowork') {
    const sessionDir = dirname(dirname(dirname(dirname(path))));
    const agentDir = dirname(dirname(path));
    return `${basename(sessionDir)}-${basename(agentDir)}`;
  }
  return basename(path).replace(/\.(?:jsonl|json)$/u, '');
}

/** 读取工具写在同一目录旁的元信息文件（Gemini 的 .project_root、Kimi 的 state.json、Copilot 的 workspace.yaml）。 */
function sidecarMeta(source: ExternalAgentSource, path: string): { cwd?: string; sessionId?: string } {
  try {
    if (source === 'gemini') {
      const root = readFileSync(join(dirname(dirname(path)), '.project_root'), 'utf8').trim();
      return root !== '' ? { cwd: root } : {};
    }
    if (source === 'kimi') {
      const sessionDir = dirname(dirname(dirname(path)));
      let text = '';
      try {
        text = readFileSync(join(sessionDir, 'state.json'), 'utf8');
      } catch {
        text = readFileSync(join(sessionDir, 'session-meta', 'state.json'), 'utf8');
      }
      const doc = JSON.parse(text) as Record<string, unknown>;
      const custom = doc.custom && typeof doc.custom === 'object' ? (doc.custom as Record<string, unknown>) : undefined;
      const cwd =
        (typeof doc.cwd === 'string' && doc.cwd) ||
        (typeof doc.workDir === 'string' && doc.workDir) ||
        (typeof custom?.cwd === 'string' && custom.cwd) ||
        undefined;
      return { ...(cwd ? { cwd } : {}), sessionId: basename(sessionDir) };
    }
    if (source === 'copilot') {
      const yaml = readFileSync(join(dirname(path), 'workspace.yaml'), 'utf8');
      const match = /^cwd:\s*(.+)$/mu.exec(yaml);
      const cwd = match?.[1]?.trim().replace(/^['"]|['"]$/gu, '');
      return cwd ? { cwd } : {};
    }
  } catch {
    /* 元信息文件缺失或损坏时按路径与记录内容兜底 */
  }
  return {};
}

/** 读文件开头一段，拿会话 id 与 cwd → 项目名（老文件续聊时也要有项目名）。 */
function readMeta(source: ExternalAgentSource, path: string): ExternalAgentMeta {
  let meta: ExternalAgentMeta = { source, key: path, id: idOfPath(source, path), project: '' };
  const sidecar = sidecarMeta(source, path);
  if (sidecar.sessionId) meta = { ...meta, id: sidecar.sessionId };
  if (sidecar.cwd) meta = applyInfo(meta, { cwd: sidecar.cwd });
  try {
    const size = statSync(path).size;
    if (size === 0) return meta;
    const prefix = readBytes(path, 0, Math.min(size, META_PREFIX_BYTES)).toString('utf8');
    const lines = prefix.split('\n');
    // 最后一行可能被截断，跳过它
    for (const line of lines.slice(0, Math.max(0, lines.length - 1))) {
      if (line.trim() === '') continue;
      const info = parseRecord(source, line);
      if (info) meta = applyInfo(meta, info);
      if (meta.project !== '') break;
    }
  } catch {
    /* 读不到元信息就按文件名兜底，不影响后续追加监听 */
  }
  return meta;
}

/** 递归列出目录下的会话文件（限深度，跳过隐藏目录）。 */
function walkJsonl(root: string, maxDepth: number, accept?: (path: string) => boolean): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number): void => {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (entry.isFile() && entry.name.endsWith('.jsonl') && (!accept || accept(full))) out.push(full);
    }
  };
  walk(root, 0);
  return out;
}

/** 列出 <root>/<项目>/*.jsonl（Claude Code 同族工具的项目目录布局，不递归子目录里的子代理）。 */
function listProjectJsonl(root: string): string[] {
  const out: string[] = [];
  let projects;
  try {
    projects = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    let entries;
    try {
      entries = readdirSync(join(root, project.name), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(join(root, project.name, entry.name));
    }
  }
  return out;
}

/** Gemini CLI：~/.gemini/tmp/<项目>/chats/session-*.jsonl。 */
function listGeminiFiles(root: string): string[] {
  const out: string[] = [];
  let projects;
  try {
    projects = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const project of projects) {
    if (!project.isDirectory()) continue;
    const chats = join(root, project.name, 'chats');
    let entries;
    try {
      entries = readdirSync(chats, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(join(chats, entry.name));
    }
  }
  return out;
}

/** Kimi Code：~/.kimi/sessions/<工作区>/<会话>/agents/main/wire.jsonl。 */
function listKimiFiles(root: string): string[] {
  return walkJsonl(root, 5, (path) => /[\\/]agents[\\/]main[\\/]wire\.jsonl$/u.test(path));
}

/** GitHub Copilot CLI：~/.copilot/session-state/<会话>/events.jsonl。 */
function listCopilotFiles(root: string): string[] {
  const out: string[] = [];
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const path = join(root, entry.name, 'events.jsonl');
    try {
      if (statSync(path).isFile()) out.push(path);
    } catch {
      /* 该会话目录没有事件文件 */
    }
  }
  return out;
}

/** 豆包工作（agent 模式）：.sessions/<会话>/agents/<代理>/system/trajectory.jsonl。 */
function listDoubaoWorkFiles(root: string): string[] {
  const out: string[] = [];
  let sessions;
  try {
    sessions = readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const session of sessions) {
    if (!session.isDirectory()) continue;
    const agentsDir = join(root, session.name, 'agents');
    let agents;
    try {
      agents = readdirSync(agentsDir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const agent of agents) {
      if (!agent.isDirectory()) continue;
      const path = join(agentsDir, agent.name, 'system', 'trajectory.jsonl');
      try {
        if (statSync(path).isFile()) out.push(path);
      } catch {
        /* 该代理没有 trajectory 文件 */
      }
    }
  }
  return out;
}

/** 各来源的会话文件扫描器。 */
const SOURCE_SCANNERS: Record<ExternalAgentSource, (home: string) => string[]> = {
  claude: (home) => listProjectJsonl(join(home, '.claude', 'projects')),
  codex: (home) => walkJsonl(join(home, '.codex', 'sessions'), 6),
  gemini: (home) => listGeminiFiles(join(home, '.gemini', 'tmp')),
  qwen: (home) => walkJsonl(join(home, '.qwen', 'projects'), 4, (path) => !/[\\/]subagents[\\/]/u.test(path)),
  kimi: (home) => listKimiFiles(join(home, '.kimi', 'sessions')),
  copilot: (home) => listCopilotFiles(join(home, '.copilot', 'session-state')),
  codebuddy: (home) => listProjectJsonl(join(home, '.codebuddy', 'projects')),
  qoder: (home) => [
    ...listProjectJsonl(join(home, '.qoder', 'projects')),
    ...listProjectJsonl(join(home, '.qoder-cn', 'projects')),
  ],
  workbuddy: (home) => listProjectJsonl(join(home, '.workbuddy', 'projects')),
  doubaowork: (home) =>
    listDoubaoWorkFiles(
      join(
        home,
        'AppData',
        'Local',
        'DoubaoWork',
        'User Data',
        'Default',
        '.doubaowork',
        'agent_mode',
        'workspace',
        '.sessions',
      ),
    ),
};

/**
 * 创建外部代理监听器（不挂定时器；registerExternalAgents 负责按拍调用 tick）。
 *
 * @param deps - 状态存储、通知出口、配置与目录/时钟注入。
 * @returns 监听器句柄。
 */
export function createExternalAgentWatcher(deps: ExternalAgentWatcherDeps): ExternalAgentWatcher {
  const home = deps.homeDir ?? homedir();
  const now = deps.now ?? Date.now;
  const log = deps.log;
  const settingsOf =
    deps.settings ??
    (() => {
      if (!deps.configPaths) throw new Error('external agents: 缺少 configPaths 或 settings');
      return readExternalAgentsSettings(readAllConfig(deps.configPaths).main);
    });
  const files = new Map<string, FileTrack>();
  const tracker = new ExternalAgentTracker({ stallMs: EXTERNAL_AGENTS_DEFAULTS.stallSec * 1000, now });
  let activeSourcesKey = '';
  let disposed = false;

  const applyActions = (actions: ExternalAgentAction[]): void => {
    if (actions.length === 0) return;
    let dirty = false;
    for (const action of actions) {
      if (action.type === 'notify') {
        deps.pushNotifyFrame({ ...action.frame });
        continue;
      }
      if (action.state === null) {
        if (deps.workStatus.clear(action.sessionId)) dirty = true;
      } else {
        // setState 必须在 setTask 之前：setTask 要求会话条目已存在
        deps.workStatus.setState(action.sessionId, action.state, action.seq);
        deps.workStatus.setTask(action.sessionId, action.task);
        dirty = true;
      }
    }
    if (dirty) deps.publishWorkStatus();
  };

  /** 处理一个会话文件：首次发现建基线，之后只读追加的新字节。 */
  const processFile = (source: ExternalAgentSource, path: string, nowMs: number): ExternalAgentAction[] => {
    let st;
    try {
      st = statSync(path);
    } catch {
      return [];
    }
    const track = files.get(path);
    if (!track) {
      const meta = readMeta(source, path);
      if (st.size === 0) {
        files.set(path, { source, meta, offset: 0, carry: Buffer.alloc(0), mtimeMs: st.mtimeMs });
        return [];
      }
      if (nowMs - st.mtimeMs > EXTERNAL_AGENTS_SEED_WINDOW_MS) {
        // 旧文件：只记元信息并从末尾开始，之后若被续聊只处理追加的内容
        files.set(path, { source, meta, offset: st.size, carry: Buffer.alloc(0), mtimeMs: st.mtimeMs });
        return [];
      }
      // 最近活跃的文件：读尾部重建当前状态（不发历史通知）
      const tailLen = Math.min(st.size, SEED_TAIL_BYTES);
      const raw = readBytes(path, st.size - tailLen, tailLen);
      let start = 0;
      if (tailLen < st.size) {
        const nl = raw.indexOf(0x0a);
        start = nl < 0 ? raw.length : nl + 1;
      }
      const { complete, carry } = splitCompleteLines(raw.subarray(start));
      let nextMeta = meta;
      const signals: ExternalAgentSignal[] = [];
      for (const line of linesOf(complete)) {
        const info = parseRecord(source, line);
        if (!info) continue;
        nextMeta = applyInfo(nextMeta, info);
        if (info.signal) signals.push(info.signal);
      }
      files.set(path, {
        source,
        meta: nextMeta,
        offset: st.size - carry.length,
        carry: Buffer.from(carry),
        mtimeMs: st.mtimeMs,
      });
      return tracker.seed(nextMeta, signals, st.mtimeMs, nowMs);
    }

    if (st.size < track.offset) {
      // 文件被重写 / 截断：删掉记录后按新文件重建基线
      files.delete(path);
      return processFile(source, path, nowMs);
    }
    const readFrom = track.offset + track.carry.length;
    if (st.size <= readFrom) {
      track.mtimeMs = st.mtimeMs;
      return [];
    }
    if (st.size - readFrom > MAX_APPEND_BYTES) {
      // 增量异常大：放弃逐行解析，重建基线（避免阻塞事件循环）
      files.delete(path);
      return processFile(source, path, nowMs);
    }
    const chunk = readBytes(path, readFrom, st.size - readFrom);
    const combined = track.carry.length > 0 ? Buffer.concat([track.carry, chunk]) : chunk;
    const { complete, carry } = splitCompleteLines(combined);
    const lines = linesOf(complete);
    track.offset += complete.length;
    track.carry = Buffer.from(carry);
    track.mtimeMs = st.mtimeMs;
    if (lines.length === 0) return [];

    const actions: ExternalAgentAction[] = [];
    let meta = track.meta;
    let touched = false;
    for (const line of lines) {
      const info = parseRecord(source, line);
      if (!info) {
        touched = true;
        continue;
      }
      meta = applyInfo(meta, info);
      if (info.signal) {
        actions.push(...tracker.ingest(meta, info.signal, nowMs));
      } else {
        touched = true;
      }
    }
    track.meta = meta;
    // 有新行但没解析出信号（token_count / 元信息等）：仍算「有输出」，用于刷新卡住计时
    if (touched) actions.push(...tracker.touch(meta, nowMs));
    return actions;
  };

  const tick = (): void => {
    if (disposed) return;
    let settings: ExternalAgentsSettings;
    try {
      settings = settingsOf();
    } catch (error) {
      log?.warn(`[dsh-pet] 外部代理监听读取配置失败，本拍跳过：${String(error)}`);
      return;
    }
    const nowMs = now();

    if (!settings.enabled) {
      applyActions(tracker.reset());
      files.clear();
      activeSourcesKey = '';
      return;
    }

    const sourcesKey = EXTERNAL_AGENT_SOURCES.map((source) => (settings[source] ? '1' : '0')).join('');
    const toggleActions: ExternalAgentAction[] = [];
    if (sourcesKey !== activeSourcesKey) {
      // 来源开关变化：关掉的来源清状态与偏移，重新打开时按新文件重新建立基线
      for (const [path, file] of files) {
        if (!settings[file.source]) {
          toggleActions.push(...tracker.forget(path));
          files.delete(path);
        }
      }
      activeSourcesKey = sourcesKey;
    }
    tracker.setStallMs(settings.stallSec * 1000);

    const seen = new Set<string>();
    const actions: ExternalAgentAction[] = [...toggleActions];
    for (const source of EXTERNAL_AGENT_SOURCES) {
      if (!settings[source]) continue;
      for (const path of SOURCE_SCANNERS[source](home)) {
        seen.add(path);
        actions.push(...processFile(source, path, nowMs));
      }
    }
    // 已被删除的文件：清掉对应会话条目
    for (const [path, file] of files) {
      if (!settings[file.source] || seen.has(path)) continue;
      actions.push(...tracker.forget(path));
      files.delete(path);
    }
    actions.push(...tracker.tick(nowMs));
    applyActions(actions);
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    applyActions(tracker.reset());
    files.clear();
  };

  return { tick, dispose };
}

/** 注册外部代理监听（随插件生命周期起停）。 */
export interface ExternalAgentsInput {
  ctx: HostContext;
  configPaths: ConfigPaths;
  workStatus: Pick<WorkStatusStore, 'setState' | 'setTask' | 'clear'>;
  publishWorkStatus: () => void;
  pushNotifyFrame: (frame: HostNotifyFrame) => void;
  log?: Pick<HostSetup['log'], 'info' | 'warn'>;
}

/** 注册外部代理监听；返回的清理函数由 ctx.effect 收集。 */
export function registerExternalAgents(deps: ExternalAgentsInput): void {
  const { ctx, ...rest } = deps;
  const watcher = createExternalAgentWatcher(rest);
  ctx.effect(() => {
    const timer = setInterval(() => watcher.tick(), EXTERNAL_AGENTS_POLL_MS);
    (timer as { unref?: () => void }).unref?.();
    watcher.tick();
    return () => {
      clearInterval(timer);
      watcher.dispose();
    };
  }, 'dsh-pet: external agent watch');
}
