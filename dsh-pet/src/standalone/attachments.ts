/**
 * 独立模式的附件服务替身：把对话 / 观察 / 代操作送来的图片存进系统临时目录并按内容哈希寻址。
 *
 * 形状与宿主 `attachments` 服务的最小面一致（saveImages / imageHostPath / imageLimits）；
 * 额外提供 read() 给 standalone LLM 替身把附件引用还原成 base64。只在内存留最近若干张，
 * 过期文件按小时清理（位于系统临时目录）；不写用户数据目录。
 * @module dsh-pet/src/standalone/attachments
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PetImageLocator, PetImageMediaType, PetImageRef, PetImageSink } from '../host/image-attachment.ts';

/** 独立模式单图字节上限（与宿主常见部署保持同一量级）。 */
export const STANDALONE_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

/** 内存里最多保留的附件数量，超出后最旧的被移出缓存（临时文件保留，读取时回退磁盘）。 */
const MAX_KEPT_IMAGES = 32;

/** 临时文件保留时长：超过后在周期清理中删除（避免截图长期滞留临时目录）。 */
const FILE_TTL_MS = 24 * 60 * 60 * 1000;

/** 周期清理最小间隔（ms）：长时间运行也按小时回收过期截图。 */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/** 临时目录 / 文件权限：仅当前用户可读写（Windows 上由用户目录隔离）。 */
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

/** 附件 ID 形状：`sha256:` + 64 位小写 hex（与路由校验一致）。 */
const ATTACHMENT_ID = /^sha256:[a-f0-9]{64}$/;

/** 已保存图片的读取结果（base64，供模型传输层拼 data URL / base64 source）。 */
export interface StandaloneImageData {
  readonly mediaType: PetImageMediaType;
  readonly data: string;
}

/** 独立模式附件服务：宿主附件服务的替身 + 模型侧读取。 */
export interface StandaloneAttachments extends PetImageSink {
  /** 按附件 id 取回图片；未知 / 已淘汰返回 undefined。 */
  read(attachmentId: string): StandaloneImageData | undefined;
  /** 临时文件路径（始终提供；非法 id 返回 undefined）。 */
  imageHostPath(ref: PetImageLocator): string | undefined;
}

/** 从文件头读宽高（仅用于引用元数据，读不出返回 0×0）。 */
export function imageDimensionsOf(bytes: Uint8Array, mediaType: PetImageMediaType): { width: number; height: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    if (mediaType === 'image/png') {
      if (bytes.length >= 24 && view.getUint32(0) === 0x89504e47) {
        return { width: view.getUint32(16), height: view.getUint32(20) };
      }
      return { width: 0, height: 0 };
    }
    if (mediaType === 'image/gif') {
      if (bytes.length >= 10) return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
      return { width: 0, height: 0 };
    }
    if (mediaType === 'image/jpeg') {
      let offset = 2;
      while (offset + 9 < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        const marker = bytes[offset + 1]!;
        // SOF0..SOF3 携带尺寸
        if (marker >= 0xc0 && marker <= 0xc3) {
          return { height: view.getUint16(offset + 5), width: view.getUint16(offset + 7) };
        }
        // 段长包含自身两字节
        const length = view.getUint16(offset + 2);
        if (length < 2) break;
        offset += 2 + length;
      }
      return { width: 0, height: 0 };
    }
    // WebP：仅识别 VP8X 扩展头（带画布尺寸）
    if (
      bytes.length >= 30 &&
      bytes[0] === 0x52 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x46 &&
      bytes[3] === 0x46 &&
      bytes[8] === 0x57 &&
      bytes[9] === 0x45 &&
      bytes[10] === 0x42 &&
      bytes[11] === 0x50
    ) {
      const chunk = String.fromCharCode(bytes[12]!, bytes[13]!, bytes[14]!, bytes[15]!);
      if (chunk === 'VP8X') {
        const width = 1 + (bytes[24]! | (bytes[25]! << 8) | (bytes[26]! << 16));
        const height = 1 + (bytes[27]! | (bytes[28]! << 8) | (bytes[29]! << 16));
        return { width, height };
      }
    }
  } catch {
    /* 头部损坏：返回 0×0，不影响保存 */
  }
  return { width: 0, height: 0 };
}

/**
 * 造独立模式附件服务。
 *
 * @param options.dir - 临时文件落盘目录；缺省为系统临时目录下的 dsh-pet-attachments。
 * @returns 附件服务。
 */
export function createStandaloneAttachments(options: { dir?: string } = {}): StandaloneAttachments {
  const dir = options.dir ?? join(tmpdir(), 'dsh-pet-attachments');
  const kept = new Map<string, { mediaType: PetImageMediaType; base64: string }>();
  let dirReady: Promise<void> | undefined;
  let lastPruneAt = 0;
  const ensureDir = (): Promise<void> => {
    dirReady ??= mkdir(dir, { recursive: true, mode: DIR_MODE }).then(() => undefined);
    return dirReady;
  };
  const fileOf = (attachmentId: string): string => join(dir, attachmentId.slice('sha256:'.length));

  /** 按小时清理过期临时文件（尽力而为，不影响保存）；失败后下一次保存重试。 */
  const pruneOldFiles = (): void => {
    const now = Date.now();
    if (now - lastPruneAt < PRUNE_INTERVAL_MS) return;
    try {
      mkdirSync(dir, { recursive: true, mode: DIR_MODE });
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        try {
          if (now - statSync(path).mtimeMs > FILE_TTL_MS) unlinkSync(path);
        } catch {
          /* 单个文件被占用 / 已删：跳过 */
        }
      }
      lastPruneAt = now;
    } catch {
      /* 目录不可读：保持未清理状态，下次保存再试 */
    }
  };

  const evictOldest = (): void => {
    while (kept.size > MAX_KEPT_IMAGES) {
      const oldest = kept.keys().next().value;
      if (oldest === undefined) break;
      kept.delete(oldest);
      // 临时文件保留到 TTL 清理：淘汰只释放内存，之后仍可按哈希从磁盘回读。
    }
  };

  return {
    imageLimits: { maxImageBytes: STANDALONE_IMAGE_MAX_BYTES },
    async saveImages(inputs): Promise<readonly PetImageRef[]> {
      pruneOldFiles();
      await ensureDir();
      const refs: PetImageRef[] = [];
      for (const input of inputs) {
        const buffer = Buffer.from(input.data);
        const attachmentId = 'sha256:' + createHash('sha256').update(buffer).digest('hex');
        const { width, height } = imageDimensionsOf(buffer, input.mediaType);
        await writeFile(fileOf(attachmentId), buffer, { mode: FILE_MODE });
        kept.set(attachmentId, { mediaType: input.mediaType, base64: buffer.toString('base64') });
        evictOldest();
        refs.push({ attachmentId, mediaType: input.mediaType, bytes: buffer.byteLength, width, height });
      }
      return refs;
    },
    imageHostPath(ref: PetImageLocator): string | undefined {
      return typeof ref.attachmentId === 'string' && ATTACHMENT_ID.test(ref.attachmentId)
        ? fileOf(ref.attachmentId)
        : undefined;
    },
    read(attachmentId: string): StandaloneImageData | undefined {
      const found = kept.get(attachmentId);
      if (found !== undefined) return { mediaType: found.mediaType, data: found.base64 };
      if (!ATTACHMENT_ID.test(attachmentId)) return undefined;
      try {
        const bytes = readFileSync(fileOf(attachmentId));
        const mediaType = detectMediaType(bytes);
        if (mediaType !== undefined) {
          const base64 = bytes.toString('base64');
          kept.set(attachmentId, { mediaType, base64 });
          evictOldest();
          return { mediaType, data: base64 };
        }
      } catch {
        /* 文件已被系统清理或不在本目录 */
      }
      return undefined;
    },
  };
}

/** 按文件头识别图片类型；未知返回 undefined（模型侧再按白名单拒绝）。 */
function detectMediaType(bytes: Buffer): PetImageMediaType | undefined {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return 'image/png';
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString('ascii') === 'RIFF' &&
    bytes.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }
  if (bytes.length >= 6 && bytes.subarray(0, 3).toString('ascii') === 'GIF') return 'image/gif';
  return undefined;
}
