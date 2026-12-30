/**
 * 独立模式多模态与附件替身的单元测试：图片保存 / 读取、DSH 图片块展开、请求解析。
 *
 * 钉住的不变式：
 *   - saveImages 按内容哈希寻址并返回可读的宽高与字节数，read 能取回同内容 base64；
 *   - prepareLlmRequest 只在出现图片块时改写消息，未知附件 id 明确失败；
 *   - parseRequest 接受文本 + 图片块并保留顺序，拒绝非法媒体类型与超限输入。
 *
 * 跑法：node --experimental-strip-types --test src/standalone/multimodal.test.ts
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createStandaloneAttachments } from './attachments.ts';
import { prepareLlmRequest } from './llm-facade.ts';
import { parseRequest } from './ai-provider/request.ts';
import { sdkTextStream } from './ai-transport.ts';
import { DEFAULT_AI_SETTINGS } from './ai-config.ts';

/** 1×1 透明 PNG。 */
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==';

describe('standalone/attachments —— 临时附件服务替身', () => {
  test('保存按 sha256 命名，宽高 / 字节数正确，read 可取回同内容', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-att-'));
    try {
      const attachments = createStandaloneAttachments({ dir });
      const bytes = Buffer.from(PNG_BASE64, 'base64');
      const refs = await attachments.saveImages([{ data: new Uint8Array(bytes), mediaType: 'image/png' }]);
      assert.equal(refs.length, 1);
      const ref = refs[0]!;
      assert.match(ref.attachmentId, /^sha256:[a-f0-9]{64}$/);
      assert.equal(ref.width, 1);
      assert.equal(ref.height, 1);
      assert.equal(ref.bytes, bytes.byteLength);
      assert.deepEqual(attachments.read(ref.attachmentId), { mediaType: 'image/png', data: PNG_BASE64 });
      const path = attachments.imageHostPath(ref);
      assert.ok(path !== undefined && path.startsWith(dir));
      // 非法 / 未知 id 取不到图
      assert.equal(attachments.imageHostPath({ attachmentId: '../escape' }), undefined);
      assert.equal(attachments.read('sha256:' + '0'.repeat(64)), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('standalone/llm-facade —— DSH 消息图片块展开', () => {
  test('图片块按附件 id 展开为 base64 图片块，解析请求保留顺序与内容', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-att-'));
    try {
      const attachments = createStandaloneAttachments({ dir });
      const [ref] = await attachments.saveImages([
        { data: new Uint8Array(Buffer.from(PNG_BASE64, 'base64')), mediaType: 'image/png' },
      ]);
      const request = {
        provider: 'standalone',
        model: 'test-model',
        system: 'sys',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '看一下屏幕' },
              { type: 'image', attachment: ref },
            ],
          },
        ],
      };
      const prepared = prepareLlmRequest(request, (id) => attachments.read(id));
      const parsed = parseRequest(prepared, 'test-model');
      const content = parsed.request.messages[0]?.content;
      assert.ok(Array.isArray(content));
      assert.deepEqual(content, [
        { type: 'text', text: '看一下屏幕' },
        { type: 'image', mediaType: 'image/png', data: PNG_BASE64 },
      ]);
      assert.equal(parsed.request.system, 'sys');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('未知附件 id 明确失败；纯文本请求保持原样', () => {
    const request = {
      provider: 'standalone',
      model: 'test-model',
      messages: [
        {
          role: 'user',
          content: [{ type: 'image', attachment: { attachmentId: 'sha256:' + 'f'.repeat(64) } }],
        },
      ],
    };
    assert.throws(() => prepareLlmRequest(request, () => undefined), /attachment not found/);
    const textOnly = {
      provider: 'standalone',
      model: 'test-model',
      messages: [{ role: 'user', content: [{ type: 'text', text: '你好' }] }],
    };
    assert.equal(
      prepareLlmRequest(textOnly, () => undefined),
      textOnly,
    );
  });

  test('OpenAI 兼容传输层把图片块编码为 image_url data URL', async () => {
    let body: Record<string, unknown> | undefined;
    const fetcher = (async (_url: unknown, init?: RequestInit) => {
      body = JSON.parse(String(init?.body));
      const chunks = [{ choices: [{ index: 0, delta: { content: 'ok' } }] }];
      return new Response(chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join('') + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    }) as typeof fetch;
    const settings = {
      ...DEFAULT_AI_SETTINGS,
      protocol: 'openai-compatible' as const,
      baseUrl: 'https://example.test/v1',
      model: 'vision-model',
      apiKey: 'fake-key',
    };
    const events: string[] = [];
    for await (const event of sdkTextStream(
      settings,
      {
        system: 'sys',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: '看图' },
              { type: 'image', mediaType: 'image/png', data: PNG_BASE64 },
            ],
          },
        ],
      },
      AbortSignal.timeout(5000),
      fetcher,
    )) {
      if (event.text) events.push(event.text);
    }
    assert.equal(events.join(''), 'ok');
    const messages = body?.messages as Array<{ role: string; content: unknown }>;
    assert.deepEqual(messages[1], {
      role: 'user',
      content: [
        { type: 'text', text: '看图' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_BASE64}` } },
      ],
    });
  });

  test('parseRequest 拒绝非法图片媒体类型与缺少图片数据', () => {
    const base = { provider: 'standalone', model: 'test-model' };
    assert.throws(
      () =>
        parseRequest(
          {
            ...base,
            messages: [{ role: 'user', content: [{ type: 'image', mediaType: 'image/gif', data: 'AAAA' }] }],
          },
          'test-model',
        ),
      /Invalid standalone AI image input/,
    );
    assert.throws(
      () =>
        parseRequest(
          { ...base, messages: [{ role: 'user', content: [{ type: 'image', mediaType: 'image/png', data: '' }] }] },
          'test-model',
        ),
      /Invalid standalone AI image input/,
    );
  });

  test('parseRequest 跨消息累计图片总数，超过上限拒绝', () => {
    const base = { provider: 'standalone', model: 'test-model' };
    const image = { type: 'image', mediaType: 'image/png', data: PNG_BASE64 };
    assert.throws(
      () =>
        parseRequest(
          {
            ...base,
            messages: [
              { role: 'user', content: [image, image, image] },
              { role: 'assistant', content: [image, image, image] },
              { role: 'user', content: [{ type: 'text', text: '继续' }] },
            ],
          },
          'test-model',
        ),
      /Too many standalone AI images/,
    );
  });

  test('attachments：内存淘汰 / 新实例仍可从磁盘按哈希回读，非法 id 不碰磁盘', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-att-disk-'));
    try {
      const first = createStandaloneAttachments({ dir });
      const [ref] = await first.saveImages([
        { data: new Uint8Array(Buffer.from(PNG_BASE64, 'base64')), mediaType: 'image/png' },
      ]);
      const second = createStandaloneAttachments({ dir });
      assert.deepEqual(second.read(ref!.attachmentId), { mediaType: 'image/png', data: PNG_BASE64 });
      assert.equal(second.read('sha256:' + '0'.repeat(64)), undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
