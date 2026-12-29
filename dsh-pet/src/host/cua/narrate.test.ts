import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { CUA_FALLBACK_ANIMS, CUA_TIER, CUA_TIER_ORDER, displayAppName, narrateOperation } from './narrate.ts';

describe('cua/narrate —— 操作 → 档位与脱敏文案', () => {
  test('档位顺序与回落名单长度一致', () => {
    assert.equal(CUA_FALLBACK_ANIMS.length, CUA_TIER_ORDER.length);
    assert.equal(CUA_TIER.wait, 4);
    assert.equal(CUA_TIER.done, 5);
  });

  test('读取类与窗口类方法在 submit 阶段就能叙事', () => {
    const read = narrateOperation('getAccessibilityTree', undefined, 'Notepad');
    assert.equal(read.tierName, 'think');
    assert.equal(read.text, '在「Notepad」里读一下界面');
    const shot = narrateOperation('getScreenshot');
    assert.equal(shot.text, '截个图看看');
    const open = narrateOperation('launch', undefined, 'Excel');
    assert.equal(open.text, '打开「Excel」');
    const activate = narrateOperation('activate', undefined, 'Excel');
    assert.equal(activate.text, '切到「Excel」');
    assert.equal(narrateOperation('activate').text, '切到目标窗口');
  });

  test('指针类映射到 act，键鼠 / 文本类映射到 type', () => {
    assert.equal(narrateOperation('click').tierName, 'act');
    assert.equal(narrateOperation('click').text, '点一下');
    assert.equal(narrateOperation('drag').text, '拖一下');
    assert.equal(narrateOperation('typeText', { type: 'text', text: 'abc' }).tierName, 'type');
    assert.equal(narrateOperation('pressKey', { type: 'key', key: 's', modifiers: ['Ctrl'] }).text, '按 Ctrl+s');
    // 异常按键名不展示
    assert.equal(narrateOperation('pressKey', { type: 'key', key: 'bad key !!' }).text, '按一下键');
  });

  test('typeText / paste 只取长度，绝不带出原文', () => {
    const secret = 'hunter2-secret-password';
    const t = narrateOperation('typeText', { type: 'text', text: secret }, 'Notepad');
    assert.equal(t.text, '在「Notepad」里敲 23 个字');
    assert.equal(t.text.includes(secret), false);
    const p = narrateOperation('paste', { type: 'text', text: secret });
    assert.equal(p.text, '粘贴 23 个字');
    assert.equal(p.text.includes(secret), false);
    // 没有文本输入的 typeText 用泛化说法
    assert.equal(narrateOperation('typeText').text, '敲点字');
  });

  test('敏感应用不展示应用名', () => {
    assert.equal(displayAppName('1Password.exe'), undefined);
    assert.equal(displayAppName('KeePassXC'), undefined);
    assert.equal(displayAppName('  \n  '), undefined);
    const r = narrateOperation('click', undefined, '1Password');
    assert.equal(r.text, '点一下');
    assert.equal(r.text.includes('1Password'), false);
  });

  test('应用名去控制字符并限长', () => {
    assert.equal(displayAppName('  Note\npad  '), 'Notepad');
    assert.equal([...(displayAppName('x'.repeat(80)) ?? '')].length, 32);
  });
});
