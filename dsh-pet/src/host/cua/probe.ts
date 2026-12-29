/**
 * 宿主能力探测：DSH 内置 Computer Use 是否可用（只读查询，不注册工具、不申请任何权限）。
 *
 * `cuaEnabled` 由 DSH 的 ui-cua 插件提供；独立模式与旧版宿主取不到，一律按不可用处理。
 * @module dsh-pet/src/host/cua/probe
 */

/**
 * 探测 DSH 内置 CUA 是否启用。
 *
 * @param ctx - 宿主上下文（软取 `cuaEnabled` 与 Cordis 事件能力）。
 * @returns 可用时为 true。
 */
export function cuaAvailable(ctx: unknown): boolean {
  if (!ctx || (typeof ctx !== 'object' && typeof ctx !== 'function')) return false;
  const c = ctx as { get?: (name: string) => unknown; cuaEnabled?: unknown; on?: unknown };
  try {
    if (typeof c.get === 'function' && c.get('cuaEnabled') === true) return true;
    return c.cuaEnabled === true;
  } catch {
    return false;
  }
}
