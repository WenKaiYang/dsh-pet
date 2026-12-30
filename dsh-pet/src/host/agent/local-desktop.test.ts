/**
 * 本地桌面控制协议映射与非 Windows 降级的单元测试。
 *
 * 钉住的不变式：动作到控制器请求的字段映射；滚动单位换算为 120/格；非 Windows 明确标为不支持。
 *
 * 跑法：node --experimental-strip-types --test src/host/agent/local-desktop.test.ts
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { controllerRequest, createLocalDesktop, encodeControllerLine, parseControllerLine } from './local-desktop.ts';

describe('local-desktop —— 控制器协议映射', () => {
  test('click / move / type / key / scroll 字段与缺省值', () => {
    assert.deepEqual(controllerRequest({ type: 'click', x: 10, y: 20 }), {
      cmd: 'click',
      x: 10,
      y: 20,
      button: 'left',
      count: 1,
    });
    assert.deepEqual(controllerRequest({ type: 'click', x: 1, y: 2, button: 'right', count: 2 }), {
      cmd: 'click',
      x: 1,
      y: 2,
      button: 'right',
      count: 2,
    });
    assert.deepEqual(controllerRequest({ type: 'move', x: 3, y: 4 }), { cmd: 'move', x: 3, y: 4 });
    assert.deepEqual(controllerRequest({ type: 'type', text: '你好' }), { cmd: 'type', text: '你好' });
    assert.deepEqual(controllerRequest({ type: 'key', key: 'c', modifiers: ['ctrl'] }), {
      cmd: 'key',
      key: 'c',
      modifiers: ['ctrl'],
    });
    assert.deepEqual(controllerRequest({ type: 'scroll', deltaY: -2 }), {
      cmd: 'scroll',
      x: null,
      y: null,
      deltaY: -240,
    });
  });

  test('非 Windows：supported=false，调用明确失败', async () => {
    const desktop = createLocalDesktop({ platform: 'linux' });
    assert.equal(desktop.supported, false);
    await assert.rejects(desktop.foregroundApp(), /仅支持 Windows/);
    await assert.rejects(desktop.capture(), /仅支持 Windows/);
    await assert.rejects(desktop.execute({ type: 'move', x: 0, y: 0 }), /仅支持 Windows/);
    await assert.rejects(desktop.probe(), /仅支持 Windows/);
    desktop.dispose();
  });

  test('控制器文本协议编码 / 应答解析', () => {
    assert.equal(encodeControllerLine(3, { cmd: 'ping' }), '3 ping');
    assert.equal(encodeControllerLine(4, { cmd: 'move', x: 10, y: 20 }), '4 move 10 20');
    assert.equal(
      encodeControllerLine(5, { cmd: 'type', text: '你好\n世界' }),
      '5 type ' + Buffer.from('你好\n世界', 'utf8').toString('base64'),
    );
    assert.equal(
      encodeControllerLine(6, { cmd: 'key', key: 'c', modifiers: ['ctrl'] }),
      '6 key ' + Buffer.from('c').toString('base64') + ' ' + Buffer.from('ctrl').toString('base64'),
    );
    assert.equal(encodeControllerLine(7, { cmd: 'scroll', x: null, y: null, deltaY: -240 }), '7 scroll -240 - -');
    assert.deepEqual(parseControllerLine('ok 2 pong'), { id: 2, ok: true, payload: 'pong' });
    assert.deepEqual(parseControllerLine('ok 3 shot QUJD 10 20'), { id: 3, ok: true, payload: 'shot QUJD 10 20' });
    assert.deepEqual(parseControllerLine('err 4 ' + Buffer.from('出错了').toString('base64')), {
      id: 4,
      ok: false,
      error: '出错了',
    });
    assert.equal(parseControllerLine('garbage'), null);
    assert.equal(parseControllerLine(''), null);
    assert.equal(parseControllerLine('ok x pong'), null);
  });
});
