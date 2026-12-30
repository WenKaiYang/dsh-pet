/**
 * 代操作安全策略：敏感应用 / 敏感任务文本拒绝测试。
 *
 * 钉住的不变式：
 *   - 常见密码管理器 / 银行 / 支付类应用与任务文本命中拒绝；
 *   - Windows UAC（consent）/ 锁屏（LogonUI / LockApp）/ 安全中心等界面同样命中；
 *   - 普通应用与普通任务不误伤。
 *
 * 跑法：node --experimental-strip-types --test src/host/agent/policy.test.ts
 */
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { isSensitiveDelegationApp, isSensitiveTaskText } from './policy.ts';

describe('agent/policy —— 敏感应用与任务文本', () => {
  test('密码管理器 / 银行 / 支付类拒绝，普通应用放行', () => {
    assert.equal(isSensitiveDelegationApp('KeePassXC'), true);
    assert.equal(isSensitiveDelegationApp('1Password.exe'), true);
    assert.equal(isSensitiveDelegationApp('招商银行'), true);
    assert.equal(isSensitiveDelegationApp('Alipay'), true);
    assert.equal(isSensitiveDelegationApp('Code'), false);
    assert.equal(isSensitiveDelegationApp('Notepad.exe'), false);
    assert.equal(isSensitiveDelegationApp(''), false);
    assert.equal(isSensitiveDelegationApp(undefined), false);
  });

  test('Windows 安全 / 锁屏界面拒绝', () => {
    assert.equal(isSensitiveDelegationApp('consent.exe'), true);
    assert.equal(isSensitiveDelegationApp('LogonUI.exe'), true);
    assert.equal(isSensitiveDelegationApp('LockApp.exe'), true);
    assert.equal(isSensitiveDelegationApp('SecurityHealthSystray.exe'), true);
    assert.equal(isSensitiveDelegationApp('CredentialUIBroker.exe'), true);
  });

  test('任务文本命中敏感词拒绝，普通任务放行', () => {
    assert.equal(isSensitiveTaskText('帮我打开支付宝付款'), true);
    assert.equal(isSensitiveTaskText('登录网银转账'), true);
    assert.equal(isSensitiveTaskText('打开记事本写一段文字'), false);
    assert.equal(isSensitiveTaskText(''), false);
  });
});
