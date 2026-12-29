import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { cuaAvailable } from './probe.ts';

describe('cua/probe —— 能力探测', () => {
  test('无效 ctx / 未提供 cuaEnabled → false', () => {
    assert.equal(cuaAvailable(null), false);
    assert.equal(cuaAvailable(undefined), false);
    assert.equal(cuaAvailable(42), false);
    assert.equal(cuaAvailable({}), false);
    assert.equal(cuaAvailable({ get: () => false }), false);
  });

  test('ctx.get("cuaEnabled") === true 或直接属性为 true → true', () => {
    assert.equal(cuaAvailable({ get: (name: string) => (name === 'cuaEnabled' ? true : undefined) }), true);
    assert.equal(cuaAvailable({ cuaEnabled: true }), true);
  });

  test('取服务抛错时按不可用处理，不向外抛', () => {
    assert.equal(
      cuaAvailable({
        get: () => {
          throw new Error('not ready');
        },
      }),
      false,
    );
  });
});
