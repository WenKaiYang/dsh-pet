/**
 * Helper 启动端点判定的单元测试（端口就绪、短暂为 0 等待、无 TCP 载体降级）。
 *
 * 钉住的不变式：
 *   - 端口 > 0 时取 getOrigin()；它抛错或返回空值时退回 loopback；
 *   - 端口为 0 且未到等待上限时返回 wait，不提前降级；
 *   - 端口一直为 0 且达到上限时返回占位 origin 的 launch（无 TCP 载体）；
 *   - webServer 缺失或不带数字 port 时与 port=0 同路径，不抛错。
 *
 * 跑法：node --experimental-strip-types --test src/host/plugin/desktop/endpoint.test.ts
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { HELPER_PORT_WAIT_LIMIT_MS, PORTLESS_HELPER_ORIGIN, resolveHelperEndpoint } from './endpoint.ts';

describe('resolveHelperEndpoint —— Helper 启动端点判定', () => {
  test('端口就绪：使用 webServer.getOrigin() 自报的地址', () => {
    const endpoint = resolveHelperEndpoint({ port: 8123, getOrigin: () => 'http://192.168.1.5:8123' }, 0);
    assert.deepEqual(endpoint, { kind: 'launch', origin: 'http://192.168.1.5:8123', portless: false });
  });

  test('端口就绪但 getOrigin() 抛错：退回 loopback', () => {
    const endpoint = resolveHelperEndpoint(
      {
        port: 8123,
        getOrigin: () => {
          throw new Error('unbound');
        },
      },
      0,
    );
    assert.deepEqual(endpoint, { kind: 'launch', origin: 'http://127.0.0.1:8123', portless: false });
  });

  test('端口就绪但 getOrigin() 返回空值：退回 loopback', () => {
    const endpoint = resolveHelperEndpoint({ port: 8123, getOrigin: () => '' }, 0);
    assert.deepEqual(endpoint, { kind: 'launch', origin: 'http://127.0.0.1:8123', portless: false });
  });

  test('端口为 0 且未到上限：继续等待', () => {
    assert.deepEqual(resolveHelperEndpoint({ port: 0, getOrigin: () => 'http://x' }, 0), {
      kind: 'wait',
      port: 0,
    });
    assert.deepEqual(resolveHelperEndpoint({ port: 0, getOrigin: () => 'http://x' }, HELPER_PORT_WAIT_LIMIT_MS - 1), {
      kind: 'wait',
      port: 0,
    });
  });

  test('端口持续为 0 达到上限：按无 TCP 载体降级，不调用 getOrigin()', () => {
    let called = false;
    const endpoint = resolveHelperEndpoint(
      {
        port: 0,
        getOrigin: () => {
          called = true;
          return 'http://should-not-be-used';
        },
      },
      HELPER_PORT_WAIT_LIMIT_MS,
    );
    assert.deepEqual(endpoint, { kind: 'launch', origin: PORTLESS_HELPER_ORIGIN, portless: true });
    assert.equal(called, false);
  });

  test('webServer 缺失或 port 非数字：与 port=0 同路径且不抛错', () => {
    assert.deepEqual(resolveHelperEndpoint(undefined, 0), { kind: 'wait', port: 0 });
    assert.deepEqual(resolveHelperEndpoint(undefined, HELPER_PORT_WAIT_LIMIT_MS), {
      kind: 'launch',
      origin: PORTLESS_HELPER_ORIGIN,
      portless: true,
    });
    assert.deepEqual(resolveHelperEndpoint({ port: undefined }, HELPER_PORT_WAIT_LIMIT_MS), {
      kind: 'launch',
      origin: PORTLESS_HELPER_ORIGIN,
      portless: true,
    });
  });
});
