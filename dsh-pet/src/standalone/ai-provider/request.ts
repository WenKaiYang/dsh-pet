/**
 * 请求解析与取消：把外部输入收成已校验的对象，并让模型调用可中止。
 *
 * 不发起网络请求；只负责解析与把 AbortSignal 接到 Promise 上。
 * 必须始终成立：解析失败必须有明确错误，不返回半成品。
 * @module dsh-pet/src/standalone/ai-provider/request
 */
import { type AiContentPart, type AiRequest, type AiTextMessage } from '../ai-transport.ts';
import { MAX_IMAGE_BASE64_CHARS, MAX_IMAGES_PER_REQUEST, MAX_INPUT_CHARS, inputSchema, textBlock } from './limits.ts';

/** 允许的图片媒体类型（与输入解析白名单一致，剔除 gif：多数对话模型不认）。 */
const IMAGE_MEDIA_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;

/** 解析单个消息内容：纯文本仍收敛为字符串；出现图片时保留有序内容块数组。 */
function parseMessageContent(raw: unknown): { content: string | AiContentPart[]; imageCount: number } {
  if (typeof raw === 'string') return { content: raw, imageCount: 0 };
  if (!Array.isArray(raw)) return { content: '', imageCount: 0 };
  const parts: AiContentPart[] = [];
  let text = '';
  let imageCount = 0;
  let hasImage = false;
  for (const block of raw) {
    if (typeof block !== 'object' || block === null || !('type' in block)) continue;
    const b = block as Record<string, unknown>;
    if (b.type === 'text') {
      const result = textBlock.safeParse(b);
      if (!result.success) throw new Error('Invalid standalone AI text input.');
      text += result.data.text;
      if (hasImage) parts.push({ type: 'text', text: result.data.text });
      continue;
    }
    if (b.type === 'image') {
      // 旧行为：只有 type 与来源元数据的块直接忽略；带媒体类型的图片块才按图片校验。
      if (b.mediaType === undefined) continue;
      if (
        typeof b.mediaType !== 'string' ||
        !(IMAGE_MEDIA_TYPES as readonly string[]).includes(b.mediaType) ||
        typeof b.data !== 'string' ||
        b.data === '' ||
        b.data.length > MAX_IMAGE_BASE64_CHARS
      ) {
        throw new Error('Invalid standalone AI image input.');
      }
      imageCount += 1;
      if (imageCount > MAX_IMAGES_PER_REQUEST) throw new Error('Too many standalone AI images.');
      if (!hasImage) {
        // 第一张图片出现时把此前累积的文本按原顺序落成块
        if (text !== '') parts.push({ type: 'text', text });
        hasImage = true;
      }
      parts.push({ type: 'image', mediaType: b.mediaType as 'image/jpeg' | 'image/png' | 'image/webp', data: b.data });
      continue;
    }
    // 其余块与 DSH 来源元数据不进入请求：服务商只该看到文本与图片。
  }
  return hasImage ? { content: parts, imageCount } : { content: text, imageCount: 0 };
}

/** 取出消息里的纯文本长度（用于输入上限校核）。 */
function textLengthOf(content: string | AiContentPart[]): number {
  if (typeof content === 'string') return content.length;
  return content.reduce((sum, part) => sum + (part.type === 'text' ? part.text.length : 0), 0);
}

/** 消息是否为空（纯空白文本 / 没有任何内容块）。 */
function isEmptyMessage(content: string | AiContentPart[]): boolean {
  if (typeof content === 'string') return content.trim().length === 0;
  return content.length === 0 || (textLengthOf(content) === 0 && content.every((part) => part.type === 'text'));
}

/**
 * 把调用方输入收敛为已校验的消息（纯文本，或带图片块的多模态消息）。
 * @param options - 调用方请求。
 * @param model - 当前选中的模型。
 * @returns 规范化请求与可选的取消信号。
 * @throws 输入越界、角色顺序不合法或模型不匹配时抛出。
 */
export function parseRequest(options: unknown, model: string): { request: AiRequest; signal?: AbortSignal } {
  const parsed = inputSchema.safeParse(options);
  if (!parsed.success || parsed.data.model !== model)
    throw new Error('Invalid standalone AI model selection or input.');
  const { data } = parsed;
  let totalImages = 0;
  const messages: AiTextMessage[] = data.messages
    .map((message) => {
      const parsedContent = parseMessageContent(message.content);
      totalImages += parsedContent.imageCount;
      if (totalImages > MAX_IMAGES_PER_REQUEST) throw new Error('Too many standalone AI images.');
      return { role: message.role, content: parsedContent.content };
    })
    .filter((message) => !isEmptyMessage(message.content));
  const system = data.system ?? '';
  const size = system.length + messages.reduce((sum, message) => sum + textLengthOf(message.content), 0);
  if (
    size > MAX_INPUT_CHARS ||
    messages.length === 0 ||
    messages[0].role !== 'user' ||
    messages[messages.length - 1]?.role !== 'user'
  ) {
    throw new Error('Standalone AI input is empty or exceeds limits.');
  }
  return { request: { system, messages }, signal: data.signal };
}

/** 让等待中的读取也能响应取消。 */
export function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('Standalone AI request cancelled.'));
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new Error('Standalone AI request cancelled.'));
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}
