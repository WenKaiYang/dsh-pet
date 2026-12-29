import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { AGENT_AUDIT_FILE, createAgentAudit, sanitizeAuditEntry } from './audit.ts';

const log = { warn: () => {} };

describe('agent/audit —— 字段白名单', () => {
  test('只保留 ts / action / app / result，业务外字段一律丢弃', () => {
    const clean = sanitizeAuditEntry({
      ts: 123,
      action: 'typeText',
      app: 'Notepad',
      result: 'observed',
      text: 'TOP-SECRET-PASSWORD',
      screenshot: 'BASE64DATA',
      content: { raw: 'secret' },
    });
    assert.deepEqual(clean, { ts: 123, action: 'typeText', app: 'Notepad', result: 'observed' });
    assert.equal(JSON.stringify(clean).includes('TOP-SECRET'), false);
    assert.equal(JSON.stringify(clean).includes('BASE64DATA'), false);
  });

  test('action 为空 / 非法输入返回 null；控制字符与超长被清理', () => {
    assert.equal(sanitizeAuditEntry(null), null);
    assert.equal(sanitizeAuditEntry({ action: '' }), null);
    assert.equal(sanitizeAuditEntry({ action: '  ' }), null);
    const clean = sanitizeAuditEntry({
      action: 'click\n' + 'x'.repeat(100),
      app: 'App\r\nInjected',
      result: 'ok',
    });
    assert.ok(clean);
    assert.equal(clean.action.includes('\n'), false);
    assert.equal(clean.action.length <= 64, true);
    assert.equal(clean.app.includes('\n'), false);
  });
});

describe('agent/audit —— JSONL 落盘', () => {
  test('append 写入白名单字段且不含任务文本；flush 等待落盘', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-pet-agent-audit-'));
    try {
      const file = join(dir, AGENT_AUDIT_FILE);
      let clock = 1000;
      const audit = createAgentAudit(file, log, () => clock++);
      audit.append({ action: 'delegate', app: '', result: 'pending', text: 'SECRET-TASK' } as never);
      audit.append({ action: 'click', app: 'Chrome', result: 'observed' });
      await audit.flush();
      const lines = readFileSync(file, 'utf8').trim().split('\n');
      assert.equal(lines.length, 2);
      for (const line of lines) {
        const obj = JSON.parse(line) as Record<string, unknown>;
        assert.deepEqual(Object.keys(obj).sort(), ['action', 'app', 'result', 'ts']);
        assert.equal(line.includes('SECRET-TASK'), false);
      }
      assert.deepEqual(JSON.parse(lines[1]), { ts: 1001, action: 'click', app: 'Chrome', result: 'observed' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
