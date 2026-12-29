/**
 * 桌面观察路由：`POST /observe/toggle`（右键「观察桌面」开关）与 `POST /observe/analyze`（视觉理解占位）。
 *
 * 开关写回用户主配置的 observe.enabled（白名单重建 + 磁盘原值透传，与 /pet-display 同一套）；
 * 观察状态统一从 `/state` 的 `observe` 段读。不负责信号采集与规则判定（归 host/observe 服务）。
 * @module dsh-pet/src/host/routes/observe
 */
import { mkdir, writeFile } from 'node:fs/promises';
import { readAllConfig, saveUserConfig } from '../config.ts';
import { observeConfigOf } from '../observe/config.ts';
import { type RouteResult } from '../http.ts';
import type { PetRouteDeps, RouteInput } from './types.ts';
import { resolveConfigLayer } from './config/layer.ts';
import { failResult, methodNotAllowed, okResult } from './result.ts';

/** 桌面观察领域：未命中返回 undefined，命中返回应答。 */
export async function handleObserveRoutes(deps: PetRouteDeps, input: RouteInput): Promise<RouteResult | undefined> {
  const { method, rest } = input;
  if (rest === 'observe/analyze') {
    if (method !== 'POST') return methodNotAllowed();
    return failResult('unsupported', '尚未启用视觉理解（M4）');
  }
  if (rest === 'observe/toggle') {
    if (method !== 'POST') return methodNotAllowed();
    return toggleObserve(deps);
  }
  return undefined;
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
