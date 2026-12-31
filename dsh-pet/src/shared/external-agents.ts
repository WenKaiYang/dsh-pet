/**
 * 外部开发工具来源清单与显示名（宿主监听侧与浏览器通知侧共用）。
 *
 * 只放常量与纯函数，不碰磁盘与 Node API，浏览器半侧可以安全 import。
 * @module dsh-pet/src/shared/external-agents
 */

/** 支持监听的外部开发工具（顺序即配置文档里的顺序）。 */
export const EXTERNAL_AGENT_SOURCES = [
  'claude',
  'codex',
  'gemini',
  'qwen',
  'kimi',
  'copilot',
  'codebuddy',
  'qoder',
  'workbuddy',
  'doubaowork',
] as const;

/** 外部工具来源 id。 */
export type ExternalAgentSource = (typeof EXTERNAL_AGENT_SOURCES)[number];

/** 来源在任务文案与系统通知标题里的显示名。 */
const EXTERNAL_AGENT_LABELS: Record<ExternalAgentSource, string> = {
  claude: 'Claude Code',
  codex: 'ChatGPT',
  gemini: 'Gemini CLI',
  qwen: 'Qwen Code',
  kimi: 'Kimi',
  copilot: 'GitHub Copilot',
  codebuddy: 'CodeBuddy',
  qoder: 'Qoder',
  workbuddy: 'WorkBuddy',
  doubaowork: '豆包工作',
};

/** 判断任意值是不是已知来源 id。 */
export function isExternalAgentSource(value: unknown): value is ExternalAgentSource {
  return typeof value === 'string' && (EXTERNAL_AGENT_SOURCES as readonly string[]).includes(value);
}

/** 来源显示名；未知来源原样返回（不让通知因为新旧版本不一致而报错）。 */
export function externalAgentLabel(source: ExternalAgentSource): string {
  return EXTERNAL_AGENT_LABELS[source] ?? source;
}
