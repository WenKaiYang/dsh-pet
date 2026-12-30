/**
 * ctx.llm 替身：有独立 AI 服务时转调，没有时显式不可用。
 *
 * 形状必须与 DSH 的 llm 服务一致（路由与设置页只认这几个方法）；不实现生成逻辑（归 ./ai-provider）。
 * 必须始终成立：未接入模型时每个调用都抛错或给空清单，绝不假装成功。
 * @module dsh-pet/src/standalone/llm-facade
 */

/** ctx.llm 替身的契约，形状必须与 DSH 一致。 */
export interface StandaloneModelService {
  currentSelection(): { provider: string; model: string };
  listProviders(): unknown[];
  listModels(provider: string): Promise<unknown[]>;
  resolveModelInfo(provider?: string, model?: string, signal?: AbortSignal): Promise<unknown>;
  stream(options: unknown): AsyncIterable<unknown>;
  isReady(): boolean;
  /**
   * 余额查询要用的服务商与密钥。
   *
   * 独立模式的余额不经过 DSH 的 credential store 与账号服务，只能由这里把自填的密钥交出去。
   * 单独开一个方法而不是塞进 currentSelection：余额服务商与聊天用的模型服务商是两件事，
   * 混在一起会让模型解析认不出自己的 provider。缺省给当前服务，传了就取该服务那一栏的密钥。
   */
  balanceAuth(provider?: string): { provider: string; apiKey: string };
  /**
   * 单独保存的 DeepSeek 语音密钥；空串表示没单独配。
   *
   * 对话密钥属于用户选的任意服务商，只有它恰好是 DeepSeek 时才能给语音用；
   * 这个字段让「对话走别家、语音仍用 DeepSeek」成立。
   */
  deepseekKey(): string;
  dispose(): void;
}

/** 宿主路由实际用到的 llm 面。 */
export interface LlmFacade {
  listProviders(): unknown[];
  listModels(provider: string): Promise<unknown[]>;
  resolveModelInfo(provider?: string, model?: string, signal?: AbortSignal): Promise<unknown>;
  stream(request: unknown): AsyncIterable<unknown>;
}

/** 把 DSH 图片附件引用还原成传输层可直接发送的 base64 数据。 */
export interface StandaloneImageResolver {
  (attachmentId: string): { mediaType: string; data: string } | undefined;
}

/** DSH 消息里的图片块 → 传输层图片块；没有图片块时原样返回，保持纯文本路径不变。 */
function prepareContent(content: unknown, resolveImage: StandaloneImageResolver): unknown {
  if (!Array.isArray(content)) return content;
  let hasImage = false;
  const parts: unknown[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'text' && typeof b.text === 'string') {
      parts.push({ type: 'text', text: b.text });
      continue;
    }
    if (b.type === 'image') {
      const attachment = b.attachment as Record<string, unknown> | undefined;
      const id = typeof attachment?.attachmentId === 'string' ? attachment.attachmentId : '';
      const resolved = id === '' ? undefined : resolveImage(id);
      if (resolved === undefined) throw new Error('Standalone AI image attachment not found.');
      if (
        resolved.mediaType !== 'image/jpeg' &&
        resolved.mediaType !== 'image/png' &&
        resolved.mediaType !== 'image/webp'
      ) {
        throw new Error(`Standalone AI does not support ${resolved.mediaType} images.`);
      }
      hasImage = true;
      parts.push({ type: 'image', mediaType: resolved.mediaType, data: resolved.data });
    }
  }
  return hasImage ? parts : content;
}

/**
 * 把宿主风格的请求转成独立传输层可识别的消息：图片附件引用展开成 base64 图片块。
 *
 * @param request - DSH llm.stream 的请求对象。
 * @param resolveImage - 按附件 id 取图；取不到时抛错，由上层按生成失败回落。
 * @returns 新请求对象；没有任何图片块时原样返回。
 */
export function prepareLlmRequest(request: unknown, resolveImage: StandaloneImageResolver): unknown {
  if (!request || typeof request !== 'object') return request;
  const r = request as Record<string, unknown>;
  if (!Array.isArray(r.messages)) return request;
  let changed = false;
  const messages = r.messages.map((message) => {
    if (!message || typeof message !== 'object') return message;
    const m = message as Record<string, unknown>;
    const content = prepareContent(m.content, resolveImage);
    if (content !== m.content) changed = true;
    return content === m.content ? m : { ...m, content };
  });
  if (!changed) return request;
  return { ...r, messages };
}

/** 有 AI 服务：直接转调；提供了图片解析器时把 DSH 图片附件引用展开成传输层图片块。 */
export function createLlmFacade(ai: StandaloneModelService, resolveImage?: StandaloneImageResolver): LlmFacade {
  return {
    listProviders: () => ai.listProviders(),
    listModels: (provider) => ai.listModels(provider),
    resolveModelInfo: (provider, model, signal) => ai.resolveModelInfo(provider, model, signal),
    stream: (request) => {
      if (resolveImage === undefined) return ai.stream(request);
      return (async function* () {
        yield* ai.stream(prepareLlmRequest(request, resolveImage));
      })();
    },
  };
}

/** 没有 AI 服务：模型能力明确不可用，让调用方拿到可读原因而不是空结果。 */
export function createOfflineLlm(): LlmFacade {
  return {
    listProviders: () => [],
    listModels: async () => [],
    // 契约是异步的，替身也必须返回 Promise：同步返回 undefined 时，任何 .then() 都会立刻炸。
    resolveModelInfo: async () => undefined,
    // 契约要求 AsyncIterable：写成 async 函数会让 for await 立刻抛 TypeError，且被拒的 Promise
    // 无人接管，可能直接终止进程。不用 async function*：只抛错不 yield 会被 require-yield 拦下。
    stream: () => ({
      [Symbol.asyncIterator](): AsyncIterator<never> {
        return {
          next: async (): Promise<IteratorResult<never>> => {
            throw new Error('dsh-pet standalone: 独立模式未接入模型（碎碎念/对话不可用）');
          },
        };
      },
    }),
  };
}
