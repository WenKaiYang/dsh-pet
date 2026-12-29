/**
 * 代操作审计日志：本地 `$DSH_HOME/dsh-pet/agent-audit.jsonl`，只追加、只记白名单字段。
 *
 * 必须始终成立：字段白名单只有 ts / action / app / result 四个；任务原文、输入文本、截图、
 * 模型输出一律不进日志（写端传多出来的字段会被 sanitizeAuditEntry 直接丢弃）。
 * @module dsh-pet/src/host/agent/audit
 */
import { appendFile } from 'node:fs/promises';
import type { FileLogger } from '../log-file.ts';

/** 审计文件在用户数据根下的文件名。 */
export const AGENT_AUDIT_FILE = 'agent-audit.jsonl';

/** 一条审计记录：字段白名单（不含任务文本与输入内容）。 */
export interface AgentAuditEntry {
  /** 写入时刻（ms）。 */
  readonly ts: number;
  /** 动作类型：delegate / decide / cancel / operation / result / policy … */
  readonly action: string;
  /** 目标应用名；无则空串。 */
  readonly app: string;
  /** 结果码：pending / allowed / allow-task / rejected / timeout / observed / done / cancelled / error … */
  readonly result: string;
}

const MAX_FIELD = 64;

/** 清理单个字符串字段：去控制字符、限长；非字符串回空串。 */
function cleanField(value: unknown): string {
  if (typeof value !== 'string') return '';
  const cleaned = [...value]
    .filter((ch) => {
      const code = ch.codePointAt(0) ?? 0;
      return code >= 0x20 && code !== 0x7f;
    })
    .join('')
    .trim();
  return [...cleaned].slice(0, MAX_FIELD).join('');
}

/**
 * 白名单收窄：只保留 ts / action / app / result，其余键（如 text / screenshot / content）一律丢弃。
 *
 * @param raw - 任意写入请求。
 * @returns 规范化后的记录；action 为空时返回 null（不写无意义记录）。
 */
export function sanitizeAuditEntry(raw: unknown): AgentAuditEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const action = cleanField(r.action);
  if (action === '') return null;
  const ts = typeof r.ts === 'number' && Number.isFinite(r.ts) && r.ts > 0 ? Math.floor(r.ts) : Date.now();
  return { ts, action, app: cleanField(r.app), result: cleanField(r.result) };
}

/** 审计写入器。 */
export interface AgentAuditLog {
  /** 文件路径（设置页展示用）。 */
  readonly file: string;
  /** 追加一条；串行排队，失败只写日志不打断委托流程。 */
  append(entry: Omit<AgentAuditEntry, 'ts'> & { ts?: number }): void;
  /** 等待已排队的写入落盘（测试与卸载收尾用）。 */
  flush(): Promise<void>;
}

/**
 * 造审计写入器。
 *
 * @param file - 审计文件绝对路径。
 * @param log - 插件日志出口。
 * @param now - 时钟注入（测试用）。
 * @returns 写入器实例。
 */
export function createAgentAudit(
  file: string,
  log: Pick<FileLogger, 'warn'>,
  now: () => number = Date.now,
): AgentAuditLog {
  let queue: Promise<void> = Promise.resolve();
  return {
    file,
    append(entry): void {
      const clean = sanitizeAuditEntry({ ...entry, ts: entry.ts ?? now() });
      if (!clean) return;
      const line = JSON.stringify(clean) + '\n';
      queue = queue
        .then(() => appendFile(file, line, 'utf8'))
        .catch((e: unknown) => {
          log.warn(`[dsh-pet] 审计日志写入失败：${e instanceof Error ? e.message : String(e)}`);
        });
    },
    async flush(): Promise<void> {
      await queue;
    },
  };
}
