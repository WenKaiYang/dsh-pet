/**
 * 桌面观察路由：`POST /observe/toggle`（右键「观察桌面」开关）与 `POST /observe/analyze`（视觉理解）。
 *
 * 开关写回用户主配置的 observe.enabled（白名单重建 + 磁盘原值透传，与 /pet-display 同一套）；
 * 视觉理解只在 `observe.signals.screen=true` 时生效：截图走现有附件管线，调当前对话视觉模型，
 * 失败 / 超时回落规则场景且不写任何场景冷却。状态统一从 `/state` 的 `observe` 段读。
 * @module dsh-pet/src/host/routes/observe
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { readAllConfig, saveUserConfig } from '../config.ts';
import { observeConfigOf } from '../observe/config.ts';
import { parseImageAttachment, type PetImageSink } from '../image-attachment.ts';
import { type RouteResult } from '../http.ts';
import type { PetRouteDeps, RouteInput } from './types.ts';
import { resolveConfigLayer } from './config/layer.ts';
import { failResult, invalidJson, methodNotAllowed, okResult } from './result.ts';

/** 桌面观察领域：未命中返回 undefined，命中返回应答。 */
export async function handleObserveRoutes(deps: PetRouteDeps, input: RouteInput): Promise<RouteResult | undefined> {
  const { method, rest } = input;
  if (rest === 'observe/analyze') {
    if (method !== 'POST') return methodNotAllowed();
    return analyzeObserve(deps, input);
  }
  if (rest === 'observe/toggle') {
    if (method !== 'POST') return methodNotAllowed();
    return toggleObserve(deps);
  }
  return undefined;
}

/**
 * 视觉理解：校验信号开关与频率上限 → 保存附件 → 调模型 → 写气泡 / 返回结构化结果。
 *
 * `signals.screen=false`（默认）时直接 unsupported：不解析附件、不保存、不调用模型。
 */
async function analyzeObserve(deps: PetRouteDeps, input: RouteInput): Promise<RouteResult> {
  const { body, url } = input;
  const kind: 'manual' | 'periodic' = url.searchParams.get('periodic') === '1' ? 'periodic' : 'manual';
  // 先读配置判断屏幕信号：关闭时在解析请求体与触碰附件之前就拒绝（零外发、零落盘）。
  let cfg;
  try {
    cfg = observeConfigOf(readAllConfig(deps.configPaths).main);
  } catch (e) {
    return failResult('generate-error', e instanceof Error ? e.message : String(e));
  }
  if (!cfg.signals.screen) {
    return failResult('unsupported', '未开启视觉理解（observe.signals.screen=false）');
  }

  // 宠物门禁（带 ?pet= 时与 /environment 同一套：存在性 → 显示端 → 占用锁）
  const requested = String(url.searchParams.get('pet') ?? '').trim();
  let petId: string | undefined;
  if (requested !== '') {
    const who = deps.requirePet(url.searchParams, () => readAllConfig(deps.configPaths), { surface: true });
    if (!who.ok) return who.res;
    petId = who.petId;
    const cfgMerged = readAllConfig(deps.configPaths);
    const noSurface = deps.surfaceBlocked(cfgMerged, petId, url.searchParams);
    if (noSurface) return noSurface;
    const blocked = deps.lockBlocked(petId, url.searchParams);
    if (blocked) return blocked;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(body ?? '');
  } catch {
    return invalidJson();
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return invalidJson();
  const rawAttachment = (parsed as { attachment?: unknown }).attachment;
  if (rawAttachment === undefined) return failResult('bad-request', '缺少 attachment（截图数据）');

  // 频率闸门在保存附件前判：超限不落盘也不调模型
  const claimed = deps.observeVision.claim(kind);
  if (!claimed.ok) return failResult(claimed.reason === 'unsupported' ? 'unsupported' : 'bad-request', claimed.message);

  const image = parseImageAttachment(rawAttachment);
  if (!image.ok) return failResult('bad-request', image.message);
  const sink = deps.optionalService('attachments') as PetImageSink | undefined;
  if (typeof sink?.saveImages !== 'function') {
    return failResult('bad-request', '当前模式不支持图片（缺少附件服务）');
  }
  const maxBytes = sink.imageLimits?.maxImageBytes;
  if (maxBytes !== undefined && image.bytes.length > maxBytes) {
    return failResult('bad-request', `图片过大（上限 ${maxBytes} 字节，请压缩或降低分辨率）`);
  }
  let ref;
  try {
    const [saved] = await sink.saveImages([{ data: image.bytes, mediaType: image.mediaType }]);
    if (saved === undefined) return failResult('generate-error', '附件服务未返回图片引用');
    ref = saved;
  } catch (e) {
    return failResult('generate-error', e instanceof Error ? e.message : String(e));
  }

  // 规则场景只读：用于模型失败时的回落文案，不修改任何场景 / 冷却
  const observeData = deps.state.read().sections.observe.data as { scene?: unknown } | null;
  const ruleScene = typeof observeData?.scene === 'string' ? observeData.scene : 'idle';
  const analysis = await deps.observeVision.analyze(ref, claimed.cfg, ruleScene);

  if (petId !== undefined) {
    deps.state.writePet(petId, 'say', {
      text: analysis.result.message,
      duration: 15_000,
      anim: false,
    });
  }
  deps.log.info(
    `[dsh-pet] 观察视觉分析 source=${analysis.source}` +
      (analysis.source === 'rules' ? ` reason=${analysis.reason}` : ` model=${analysis.model}`),
  );
  return okResult({
    ok: true,
    source: analysis.source,
    result: analysis.result,
    ...(analysis.source === 'rules' ? { reason: analysis.reason } : {}),
    ...(analysis.model === undefined ? {} : { model: analysis.model }),
  });
}

/** 翻转 observe.enabled 并落盘用户主配置；返回新的观察配置与成品聚合。 */
async function toggleObserve(deps: PetRouteDeps): Promise<RouteResult> {
  let merged: Record<string, Record<string, unknown>>;
  try {
    merged = readAllConfig(deps.configPaths);
  } catch (e) {
    return failResult('generate-error', e instanceof Error ? e.message : String(e));
  }
  const current = observeConfigOf(merged.main);
  const next = { ...current, enabled: !current.enabled };
  const resolved = resolveConfigLayer(deps, 'main');
  if (!resolved.ok) return failResult('generate-error', '用户主配置层不可用');
  const layer = resolved.layer;
  const layerPets = Array.isArray(merged.main?.pets) ? (merged.main.pets as Record<string, unknown>[]) : [];
  // 整段重建白名单：带上 main 层全部宠物（漏掉 = 把它们从配置里删掉），只改 observe。
  const clean = saveUserConfig({ ...merged.main, pets: layerPets, observe: next }, layer.existing);
  if (!clean) return failResult('bad-request', 'observe 配置非法');
  try {
    await mkdir(layer.dir, { recursive: true });
    await writeFile(layer.path, JSON.stringify(clean, null, 2), 'utf8');
  } catch (e) {
    return failResult('generate-error', e instanceof Error ? e.message : String(e));
  }
  // 配置变更信号：浏览器页面据此重拉 GET /config（桌面端另由 requestRestart 重建 Helper）。
  deps.state.writeSection('config', {});
  // 不 await：requestRestart 会重启 Helper（发起方可能正是它），写盘已落定。
  void deps.requestRestart();
  return okResult({ ok: true, enabled: next.enabled, observe: next });
}
