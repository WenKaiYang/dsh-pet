/**
 * 桌面 Helper 启动端点的判定：webServer 端口、等待重试与无 TCP 载体的降级。
 *
 * 端口 > 0 时取宿主自报的 origin；端口短暂为 0 时先等，超过上限仍为 0 就按无 TCP 载体
 * （如 DSH Desktop 的 pipe webServer，port getter 恒返 0）处理，改用占位 origin 以 bridge
 * 模式拉起——bridge 走 stdout 管道与本地回调，不依赖宿主 HTTP 端口。纯函数，可脱离宿主单测。
 * @module dsh-pet/src/host/plugin/desktop/endpoint
 */

/** 端口未就绪时的重试间隔（ms）。 */
export const HELPER_PORT_RETRY_MS = 500;

/** 端口等待上限（ms）：超过后按无 TCP 载体降级，不再无限重试。 */
export const HELPER_PORT_WAIT_LIMIT_MS = 5_000;

/** 无 TCP 载体时的占位 origin：bridge 模式不读它，直连回落会立即失败而不是误连别的服务。 */
export const PORTLESS_HELPER_ORIGIN = 'http://127.0.0.1:0';

/** webServer 上真正用到的形状（宿主类型未合并进 Context，这里只声明最小子集）。 */
export type HelperWebServer = {
  port?: number;
  getOrigin?: () => string;
};

/** 启动端点判定结果：继续等待，或以某个 origin 拉起 Helper。 */
export type HelperEndpoint = { kind: 'wait'; port: number } | { kind: 'launch'; origin: string; portless: boolean };

/**
 * 根据 webServer 当前端口与已等待时长判定下一步。
 *
 * @param webServer - 宿主 webServer 服务（可能缺失）。
 * @param waitedMs - 端口为 0 后已经等待的时长（ms）。
 * @returns 等待重试，或可直接用于拼 configUrl / 站点入口的 origin。
 */
export function resolveHelperEndpoint(webServer: HelperWebServer | undefined, waitedMs: number): HelperEndpoint {
  const port = typeof webServer?.port === 'number' ? webServer.port : 0;
  if (port > 0) {
    // 用宿主自报的监听地址，不写死 loopback：DSH 拒绝通配地址，host 永远是某块具体网卡——只绑 LAN IP
    // 时 127.0.0.1 并不监听，写死会让右键「打开网站」打开一个连不上的页面。getOrigin() 在绑定地址
    // 无法表达成 URL（带 zone 的 IPv6）时抛，此时退回 loopback：菜单打不开，但不拖垮 Helper 拉起。
    let origin = `http://127.0.0.1:${port}`;
    try {
      const reported = webServer?.getOrigin?.();
      if (typeof reported === 'string' && reported) origin = reported;
    } catch {
      /* 见上：保留 loopback 兜底 */
    }
    return { kind: 'launch', origin, portless: false };
  }
  if (waitedMs < HELPER_PORT_WAIT_LIMIT_MS) return { kind: 'wait', port };
  return { kind: 'launch', origin: PORTLESS_HELPER_ORIGIN, portless: true };
}
