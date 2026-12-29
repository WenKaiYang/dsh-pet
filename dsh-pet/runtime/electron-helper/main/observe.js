'use strict';
/**
 * 桌面观察采集：仅在宿主注入 DSH_PET_OBSERVE=1 时运行。
 *
 * 负责前台进程名（Windows 常驻 PowerShell P/Invoke、macOS osascript、Linux xdotool + /proc）、
 * 空闲秒数与锁屏状态；结果按 `dsh-pet-observe:` 协议行写 stdout 交宿主。只读、不截屏、不落盘，
 * 不采集窗口标题；采集失败降级为空 app 的空闲采样，不抛错、不影响桌宠窗口。
 * @module dsh-pet/runtime/electron-helper/main/observe
 */

const OBSERVE_PREFIX = 'dsh-pet-observe:';
const DEFAULT_POLL_MS = 1500;
const MIN_POLL_MS = 500;
const MAX_POLL_MS = 60000;

/**
 * 解析轮询间隔（毫秒）：非法值回默认，夹到 [500, 60000]。
 * @param {unknown} raw - 环境变量原文。
 * @returns {number} 轮询间隔。
 */
function parsePollMs(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_POLL_MS;
  return Math.min(MAX_POLL_MS, Math.max(MIN_POLL_MS, Math.round(n)));
}

/**
 * Windows 前台进程探测脚本：循环打印前台窗口所属进程名（不含窗口标题）。
 * @param {number} intervalMs - 轮询间隔。
 * @returns {string} PowerShell 脚本。
 */
function windowsScript(intervalMs) {
  return [
    "$sig = @'",
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class DshPetForeground {',
    '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
    '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);',
    '}',
    "'@",
    'Add-Type -TypeDefinition $sig',
    'while ($true) {',
    '  try {',
    '    $h = [DshPetForeground]::GetForegroundWindow()',
    '    $fgPid = 0',
    '    [void][DshPetForeground]::GetWindowThreadProcessId($h, [ref]$fgPid)',
    '    $p = Get-Process -Id $fgPid -ErrorAction SilentlyContinue',
    '    $name = if ($p) { $p.ProcessName } else { "" }',
    '    [Console]::Out.WriteLine($name)',
    '    [Console]::Out.Flush()',
    '  } catch {',
    '    [Console]::Out.WriteLine("")',
    '    [Console]::Out.Flush()',
    '  }',
    '  Start-Sleep -Milliseconds ' + String(intervalMs),
    '}',
  ].join('\n');
}

/**
 * 造观察采集器。
 *
 * @param {object} options - 注入依赖。
 * @param {boolean} options.enabled - 是否启用（来自 DSH_PET_OBSERVE）。
 * @param {number} options.pollMs - 轮询间隔（毫秒）。
 * @param {object} options.powerMonitor - Electron powerMonitor（取空闲秒数与锁屏事件）。
 * @param {(line: string) => void} options.write - 写 stdout 行。
 * @param {Function} options.spawn - child_process.spawn。
 * @param {Function} options.execFile - child_process.execFile。
 * @param {Function} options.readFile - fs.readFile（Promise 或回调均可，这里只用同步回调形态以外的 Promise 由调用方包好）。
 * @param {string} options.platform - process.platform。
 * @param {{ warn?: (message: string) => void }} [options.logger] - 日志出口。
 * @returns {{ start: () => void, stop: () => void }} 启停句柄。
 */
function createObserveProbe(options) {
  const { enabled, pollMs, powerMonitor, write, spawn, execFile, readFile, platform, logger } = options;
  if (!enabled) return { start() {}, stop() {} };
  let stopped = false;
  let timer = null;
  let ps = null;
  let psBuffer = '';
  let locked = false;

  const emit = (app) => {
    if (stopped) return;
    let idleSeconds = 0;
    try {
      idleSeconds =
        powerMonitor && typeof powerMonitor.getSystemIdleTime === 'function'
          ? Number(powerMonitor.getSystemIdleTime()) || 0
          : 0;
    } catch {
      idleSeconds = 0;
    }
    const sample = { at: Date.now(), app: String(app || ''), idleSeconds, locked };
    try {
      write(OBSERVE_PREFIX + JSON.stringify(sample) + '\n');
    } catch {
      /* 宿主管道已断：宿主存活判定会收尾进程 */
    }
  };

  const onLock = () => {
    locked = true;
  };
  const onUnlock = () => {
    locked = false;
  };

  /** 非 Windows：每拍跑一次一次性探测命令；失败给空 app。 */
  const pollOnce = () => {
    if (stopped) return;
    if (platform === 'darwin') {
      execFile(
        'osascript',
        ['-e', 'tell application "System Events" to get name of first process whose frontmost is true'],
        { timeout: 2000 },
        (err, stdout) => emit(err ? '' : String(stdout || '').trim()),
      );
    } else if (platform === 'linux') {
      execFile('xdotool', ['getactivewindow', 'getwindowpid'], { timeout: 2000 }, (err, stdout) => {
        const pid = err ? '' : String(stdout || '').trim();
        if (!/^\d+$/.test(pid)) {
          emit('');
          return;
        }
        readFile('/proc/' + pid + '/comm', (readErr, data) => emit(readErr ? '' : String(data || '').trim()));
      });
    } else {
      emit('');
    }
  };

  const schedule = () => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      pollOnce();
      schedule();
    }, pollMs);
    timer.unref?.();
  };

  /** Windows 常驻 PowerShell 失败（不可用/受限环境）：退回到只报空闲时间的定时采样。 */
  const startFallbackLoop = () => {
    if (stopped || timer) return;
    const tick = () => {
      if (stopped) return;
      emit('');
      timer = setTimeout(tick, pollMs);
      timer.unref?.();
    };
    timer = setTimeout(tick, pollMs);
    timer.unref?.();
    logger?.warn?.('[dsh-pet-desktop-helper] 观察采集：前台窗口探测不可用，降级为仅空闲采样');
  };

  return {
    start() {
      if (stopped) return;
      try {
        powerMonitor?.on?.('lock-screen', onLock);
        powerMonitor?.on?.('unlock-screen', onUnlock);
      } catch {
        /* powerMonitor 不可用：locked 恒为 false */
      }
      if (platform === 'win32') {
        try {
          ps = spawn(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', windowsScript(pollMs)],
            { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
          );
          ps.stdout?.on('data', (chunk) => {
            psBuffer += String(chunk);
            let nl;
            while ((nl = psBuffer.indexOf('\n')) >= 0) {
              const line = psBuffer.slice(0, nl).replace(/\r$/, '').trim();
              psBuffer = psBuffer.slice(nl + 1);
              emit(line);
            }
          });
          ps.on?.('error', startFallbackLoop);
          ps.on?.('exit', () => {
            ps = null;
            startFallbackLoop();
          });
        } catch {
          startFallbackLoop();
        }
      } else {
        schedule();
      }
    },
    stop() {
      stopped = true;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        powerMonitor?.removeListener?.('lock-screen', onLock);
        powerMonitor?.removeListener?.('unlock-screen', onUnlock);
      } catch {
        /* ignore */
      }
      if (ps) {
        try {
          ps.kill();
        } catch {
          /* 已退出 */
        }
        ps = null;
      }
    },
  };
}

module.exports = { OBSERVE_PREFIX, parsePollMs, createObserveProbe };
