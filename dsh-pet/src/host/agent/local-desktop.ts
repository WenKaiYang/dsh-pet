/**
 * 独立模式的本地桌面控制：截屏、前台应用与鼠标 / 键盘输入。
 *
 * Windows 走一个用 .NET Framework 自带 csc.exe 编译出的常驻原生控制器（一次编译、缓存到用户数据目录），
 * 命令与应答是 stdin/stdout 上的单行文本协议；不再运行时写 PowerShell 脚本——含输入注入 P/Invoke 的
 * 脚本会被 Windows Defender AMSI 在解析阶段拦截（ScriptContainedMaliciousContent），且临时脚本可被替换。
 * 控制器只做执行、不做判定、不读配置、不落盘；编译源嵌在本文件里，无用户数据。
 * 非 Windows 明确标为不支持（supported=false），调用方据此保持「能力不可用」。
 * @module dsh-pet/src/host/agent/local-desktop
 */
import { execFile, spawn as spawnChild } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

/** 异步执行 csc：避免同步编译阻塞宿主事件循环与启动。 */
const execFileAsync = promisify(execFile);

/** 一次本地输入动作（坐标是虚拟屏幕物理像素，与截图同一坐标系；左上角 (0,0)）。 */
export type LocalDesktopAction =
  | { type: 'move'; x: number; y: number }
  | { type: 'click'; x: number; y: number; button?: 'left' | 'right'; count?: 1 | 2 }
  | { type: 'scroll'; x?: number; y?: number; deltaY: number }
  | { type: 'type'; text: string }
  | { type: 'key'; key: string; modifiers?: readonly string[] };

/** 一帧桌面截图（虚拟屏幕 JPEG base64，不落盘）。 */
export interface LocalScreenshot {
  readonly mediaType: 'image/jpeg';
  readonly base64: string;
  readonly width: number;
  readonly height: number;
}

/** 本地桌面控制接口；supported=false 时所有方法都失败。 */
export interface LocalDesktop {
  readonly supported: boolean;
  capture(): Promise<LocalScreenshot>;
  execute(action: LocalDesktopAction): Promise<void>;
  foregroundApp(): Promise<string>;
  /** 预检：确保控制器可编译、可启动并能应答 ping；失败时抛出可读原因。 */
  probe(): Promise<void>;
  dispose(): void;
}

/** 控制通道的日志面（只 warn）。 */
export interface LocalDesktopLogger {
  warn(message: string): void;
}

/** 控制器请求的归一化形状（导出便于单测）。 */
export type ControllerRequest =
  | { cmd: 'move'; x: number; y: number }
  | { cmd: 'click'; x: number; y: number; button: 'left' | 'right'; count: 1 | 2 }
  | { cmd: 'scroll'; x: number | null; y: number | null; deltaY: number }
  | { cmd: 'type'; text: string }
  | { cmd: 'key'; key: string; modifiers: string[] }
  | { cmd: 'quit' }
  | { cmd: 'ping' }
  | { cmd: 'shot' }
  | { cmd: 'foreground' };

/** 把动作翻译成控制器协议请求（导出便于单测）。 */
export function controllerRequest(action: LocalDesktopAction): ControllerRequest {
  switch (action.type) {
    case 'move':
      return { cmd: 'move', x: action.x, y: action.y };
    case 'click':
      return { cmd: 'click', x: action.x, y: action.y, button: action.button ?? 'left', count: action.count ?? 1 };
    case 'scroll':
      return { cmd: 'scroll', x: action.x ?? null, y: action.y ?? null, deltaY: Math.round(action.deltaY * 120) };
    case 'type':
      return { cmd: 'type', text: action.text };
    case 'key':
      return { cmd: 'key', key: action.key, modifiers: [...(action.modifiers ?? [])] };
  }
}

/** 文本参数按 UTF-8 转 base64：协议以空格分列，避免换行 / 制表符 / 非 ASCII 破坏分行。 */
function b64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

/**
 * 把一条控制器请求编码成单行文本协议。
 *
 * @param id - 请求序号（应答原样带回）。
 * @param req - 归一化请求。
 * @returns 一行协议文本（不含换行）。
 */
export function encodeControllerLine(id: number, req: ControllerRequest): string {
  switch (req.cmd) {
    case 'move':
      return `${id} move ${req.x} ${req.y}`;
    case 'click':
      return `${id} click ${req.x} ${req.y} ${req.button} ${req.count}`;
    case 'scroll':
      return `${id} scroll ${req.deltaY} ${req.x === null ? '-' : req.x} ${req.y === null ? '-' : req.y}`;
    case 'type':
      return `${id} type ${b64(req.text)}`;
    case 'key':
      return `${id} key ${b64(req.key)} ${b64(req.modifiers.join(','))}`;
    case 'quit':
      return `${id} quit`;
    case 'ping':
      return `${id} ping`;
    case 'shot':
      return `${id} shot`;
    case 'foreground':
      return `${id} foreground`;
  }
}

/** 控制器一行应答的解析结果。 */
export type ControllerReply = { id: number; ok: true; payload: string } | { id: number; ok: false; error: string };

/**
 * 解析控制器写下的一行应答；格式不对返回 null（调用方忽略）。
 *
 * @param line - 应答行（已去掉行尾）。
 * @returns 解析结果或 null。
 */
export function parseControllerLine(line: string): ControllerReply | null {
  const trimmed = line.trim();
  if (trimmed === '') return null;
  const parts = trimmed.split(' ');
  if (parts.length < 3) return null;
  const id = Number(parts[1]);
  if (!Number.isInteger(id)) return null;
  if (parts[0] === 'err') {
    const encoded = parts.slice(2).join(' ');
    let error: string;
    try {
      error = Buffer.from(encoded, 'base64').toString('utf8');
    } catch {
      error = '本地桌面控制失败';
    }
    return { id, ok: false, error: error || '本地桌面控制失败' };
  }
  if (parts[0] === 'ok') {
    const prefix = `ok ${parts[1]} `;
    return { id, ok: true, payload: trimmed.slice(prefix.length) };
  }
  return null;
}

/**
 * Windows 常驻控制器（C# / .NET Framework 4.x）：一次编译，循环读取协议行执行截屏 / 前台 / 输入。
 * 与 PowerShell 版相比不再受 AMSI 脚本扫描影响，也不把可执行脚本写进共享临时目录。
 */
const WINDOWS_CONTROLLER_SOURCE = `using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

public static class DshPetController {
  [DllImport("user32.dll")] private static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  [DllImport("user32.dll")] private static extern bool SetCursorPos(int X, int Y);
  [DllImport("user32.dll")] private static extern uint MapVirtualKey(uint uCode, uint uMapType);
  [DllImport("user32.dll", SetLastError = true)] private static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
  [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);

  [StructLayout(LayoutKind.Sequential)]
  private struct MOUSEINPUT { public int dx; public int dy; public uint mouseData; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)]
  private struct KEYBDINPUT { public ushort wVk; public ushort wScan; public uint dwFlags; public uint time; public IntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Explicit)]
  private struct INPUT {
    [FieldOffset(0)] public uint type;
    [FieldOffset(8)] public MOUSEINPUT mi;
    [FieldOffset(8)] public KEYBDINPUT ki;
  }

  private static readonly int INPUT_SIZE = Marshal.SizeOf(typeof(INPUT));
  private static Dictionary<string, int> keys;

  private static void Send(INPUT[] inputs) {
    uint sent = SendInput((uint)inputs.Length, inputs, INPUT_SIZE);
    if (sent != inputs.Length) throw new InvalidOperationException("SendInput failed: " + new Win32Exception(Marshal.GetLastWin32Error()).Message);
  }

  private static void Mouse(uint flags) {
    INPUT[] inputs = new INPUT[1];
    inputs[0].type = 0;
    inputs[0].mi.dwFlags = flags;
    Send(inputs);
  }

  private static void Wheel(int delta) {
    INPUT[] inputs = new INPUT[1];
    inputs[0].type = 0;
    inputs[0].mi.dwFlags = 0x0800;
    inputs[0].mi.mouseData = unchecked((uint)delta);
    Send(inputs);
  }

  private static void KeyVk(ushort vk, bool up, bool extended) {
    INPUT[] inputs = new INPUT[1];
    inputs[0].type = 1;
    inputs[0].ki.wVk = vk;
    inputs[0].ki.wScan = (ushort)MapVirtualKey(vk, 0);
    inputs[0].ki.dwFlags = (up ? 2u : 0u) | (extended ? 1u : 0u);
    Send(inputs);
  }

  private static void TypeText(string text) {
    foreach (char ch in text) {
      if (ch == '\\r') continue;
      if (ch == '\\n') {
        KeyVk(0x0D, false, false);
        KeyVk(0x0D, true, false);
        continue;
      }
      INPUT[] inputs = new INPUT[2];
      inputs[0].type = 1;
      inputs[0].ki.wScan = ch;
      inputs[0].ki.dwFlags = 0x0004;
      inputs[1].type = 1;
      inputs[1].ki.wScan = ch;
      inputs[1].ki.dwFlags = 0x0004 | 2;
      Send(inputs);
    }
  }

  private static string B64(string text) {
    return Convert.ToBase64String(Encoding.UTF8.GetBytes(text));
  }

  private static string UnB64(string text) {
    return Encoding.UTF8.GetString(Convert.FromBase64String(text));
  }

  private static string Foreground() {
    IntPtr h = GetForegroundWindow();
    uint pid = 0;
    GetWindowThreadProcessId(h, out pid);
    if (pid == 0) return "";
    try { return Process.GetProcessById((int)pid).ProcessName; } catch { return ""; }
  }

  private static bool MoveTo(int x, int y) {
    Rectangle vb = SystemInformation.VirtualScreen;
    return SetCursorPos(x + vb.X, y + vb.Y);
  }

  private static void Shot(out string data, out int width, out int height) {
    Rectangle bounds = SystemInformation.VirtualScreen;
    width = bounds.Width;
    height = bounds.Height;
    using (Bitmap bmp = new Bitmap(width, height, PixelFormat.Format24bppRgb))
    {
      using (Graphics g = Graphics.FromImage(bmp))
      {
        g.CopyFromScreen(bounds.Location, Point.Empty, bounds.Size);
      }
      ImageCodecInfo codec = null;
      foreach (ImageCodecInfo candidate in ImageCodecInfo.GetImageEncoders())
      {
        if (candidate.MimeType == "image/jpeg") { codec = candidate; break; }
      }
      using (EncoderParameters ep = new EncoderParameters(1))
      {
        ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, 75L);
        using (MemoryStream ms = new MemoryStream())
        {
          if (codec != null) bmp.Save(ms, codec, ep);
          else bmp.Save(ms, ImageFormat.Jpeg);
          data = Convert.ToBase64String(ms.ToArray());
        }
      }
    }
  }

  private static void KeyCombo(string key, string modifiers) {
    List<int> mods = new List<int>();
    if (modifiers.Length > 0)
    {
      foreach (string raw in modifiers.Split(','))
      {
        string m = raw.Trim().ToLowerInvariant();
        if (m.Length == 0) continue;
        int mvk;
        if (!keys.TryGetValue(m, out mvk)) throw new ArgumentException("unknown modifier: " + m);
        mods.Add(mvk);
      }
    }
    string name = key.Trim().ToLowerInvariant();
    int vk;
    if (!keys.TryGetValue(name, out vk)) throw new ArgumentException("unknown key: " + name);
    foreach (int mvk in mods) KeyVk((ushort)mvk, false, false);
    bool ext = name == "left" || name == "right" || name == "up" || name == "down" || name == "home" || name == "end" || name == "pageup" || name == "pagedown" || name == "delete" || name == "insert";
    KeyVk((ushort)vk, false, ext);
    KeyVk((ushort)vk, true, ext);
    for (int i = mods.Count - 1; i >= 0; i -= 1) KeyVk((ushort)mods[i], true, false);
  }

  private static void BuildKeyMap() {
    keys = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
    string[] names = { "enter", "return", "esc", "escape", "tab", "space", "backspace", "delete", "insert", "home", "end", "pageup", "pagedown", "up", "down", "left", "right", "ctrl", "control", "shift", "alt", "win", "meta", "-", "=", ",", ".", "/", ";", "'", "[", "\\\\", "]", "\`" };
    int[] codes = { 0x0D, 0x0D, 0x1B, 0x1B, 0x09, 0x20, 0x08, 0x2E, 0x2D, 0x24, 0x23, 0x21, 0x22, 0x26, 0x28, 0x25, 0x27, 0x11, 0x11, 0x10, 0x12, 0x5B, 0x5B, 0xBD, 0xBB, 0xBC, 0xBE, 0xBF, 0xBA, 0xDE, 0xDB, 0xDC, 0xDD, 0xC0 };
    for (int i = 0; i < names.Length; i += 1) keys[names[i]] = codes[i];
    for (int i = 0; i < 26; i += 1) keys[((char)(0x61 + i)).ToString()] = 0x41 + i;
    for (int i = 0; i < 10; i += 1) keys[((char)(0x30 + i)).ToString()] = 0x30 + i;
    for (int i = 1; i <= 12; i += 1) keys["f" + i] = 0x6F + i;
  }

  private static void WriteOk(string id, string payload) {
    Console.Out.WriteLine("ok " + id + " " + payload);
    Console.Out.Flush();
  }

  private static void WriteErr(string id, string message) {
    Console.Out.WriteLine("err " + id + " " + B64(message));
    Console.Out.Flush();
  }

  public static int Main(string[] args) {
    try { Console.InputEncoding = new UTF8Encoding(false); Console.OutputEncoding = new UTF8Encoding(false); } catch { }
    try {
      if (!SetProcessDpiAwarenessContext(new IntPtr(-4))) SetProcessDPIAware();
    } catch {
      try { SetProcessDPIAware(); } catch { }
    }
    BuildKeyMap();
    string line;
    while ((line = Console.In.ReadLine()) != null) {
      if (line.Trim().Length == 0) continue;
      string[] parts = line.Split(new char[] { ' ' });
      string id = parts.Length > 0 ? parts[0] : "0";
      string cmd = parts.Length > 1 ? parts[1] : "";
      try {
        switch (cmd) {
          case "ping":
            WriteOk(id, "pong");
            break;
          case "quit":
            WriteOk(id, "bye");
            return 0;
          case "shot": {
            string data; int width; int height;
            Shot(out data, out width, out height);
            WriteOk(id, "shot " + data + " " + width + " " + height);
            break;
          }
          case "foreground":
            WriteOk(id, "foreground " + B64(Foreground()));
            break;
          case "move": {
            int x = int.Parse(parts[2]); int y = int.Parse(parts[3]);
            if (!MoveTo(x, y)) throw new InvalidOperationException("SetCursorPos failed: " + new Win32Exception(Marshal.GetLastWin32Error()).Message);
            WriteOk(id, "ok");
            break;
          }
          case "click": {
            int x = int.Parse(parts[2]); int y = int.Parse(parts[3]);
            string button = parts.Length > 4 ? parts[4] : "left";
            int count = parts.Length > 5 ? int.Parse(parts[5]) : 1;
            if (!MoveTo(x, y)) throw new InvalidOperationException("SetCursorPos failed: " + new Win32Exception(Marshal.GetLastWin32Error()).Message);
            Thread.Sleep(30);
            uint down = button == "right" ? 0x0008u : 0x0002u;
            uint up = button == "right" ? 0x0010u : 0x0004u;
            for (int i = 0; i < count; i += 1) {
              Mouse(down);
              Thread.Sleep(20);
              Mouse(up);
              if (i + 1 < count) Thread.Sleep(60);
            }
            WriteOk(id, "ok");
            break;
          }
          case "scroll": {
            int deltaY = int.Parse(parts[2]);
            if (parts.Length >= 5 && parts[3] != "-" && parts[4] != "-") {
              MoveTo(int.Parse(parts[3]), int.Parse(parts[4]));
              Thread.Sleep(10);
            }
            Wheel(deltaY);
            WriteOk(id, "ok");
            break;
          }
          case "type": {
            TypeText(UnB64(parts[2]));
            WriteOk(id, "ok");
            break;
          }
          case "key": {
            string key = UnB64(parts[2]);
            string modifiers = parts.Length > 3 ? UnB64(parts[3]) : "";
            KeyCombo(key, modifiers);
            WriteOk(id, "ok");
            break;
          }
          default:
            throw new InvalidOperationException("unknown cmd: " + cmd);
        }
      } catch (Exception ex) {
        WriteErr(id, ex.Message);
      }
    }
    return 0;
  }
}
`;

/** 找 Windows 自带的 .NET Framework 4.x C# 编译器。 */
function findCsc(): string | undefined {
  const candidates = [
    process.env.DSH_PET_CSC_PATH,
    join(
      process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows',
      'Microsoft.NET',
      'Framework64',
      'v4.0.30319',
      'csc.exe',
    ),
    join(
      process.env.WINDIR || process.env.SystemRoot || 'C:\\Windows',
      'Microsoft.NET',
      'Framework',
      'v4.0.30319',
      'csc.exe',
    ),
  ];
  return candidates.find((value): value is string => typeof value === 'string' && value !== '' && existsSync(value));
}

/** 默认控制器缓存目录：每用户本地应用数据，不放共享临时目录。 */
function defaultCacheDir(): string {
  const base = process.env.LOCALAPPDATA || join(tmpdir(), 'dsh-pet-local');
  return join(base, 'dsh-pet', 'win-controller');
}

/** 确保控制器可执行文件存在（按源码哈希缓存，csc 异步编译一次；临时名含 pid 避免并发互相踩踏）。 */
async function ensureControllerExe(cacheDir: string): Promise<string> {
  const hash = createHash('sha256').update(WINDOWS_CONTROLLER_SOURCE).digest('hex').slice(0, 16);
  const exePath = join(cacheDir, `controller-${hash}.exe`);
  if (existsSync(exePath)) return exePath;
  const csc = findCsc();
  if (csc === undefined) {
    throw new Error('找不到 .NET Framework csc.exe（需要 Windows 10/11 自带的 .NET Framework 4.x）');
  }
  await mkdir(cacheDir, { recursive: true });
  const sourceName = `controller-${hash}.${process.pid}.cs`;
  const tempName = `controller-${hash}.${process.pid}.tmp.exe`;
  const sourcePath = join(cacheDir, sourceName);
  const tempExe = join(cacheDir, tempName);
  await writeFile(sourcePath, WINDOWS_CONTROLLER_SOURCE, 'utf8');
  try {
    // 以缓存目录为 cwd、只传相对文件名：用户目录可能含空格，绕开 csc 对带空格 -out: 参数的解析差异。
    await execFileAsync(
      csc,
      [
        '-nologo',
        '-optimize+',
        '-target:exe',
        '-r:System.Windows.Forms.dll',
        '-r:System.Drawing.dll',
        `-out:${tempName}`,
        sourceName,
      ],
      { cwd: cacheDir, windowsHide: true, timeout: 30_000, encoding: 'utf8' },
    );
    try {
      await rename(tempExe, exePath);
    } catch (e) {
      // 另一实例并发编译了同一份哈希源码：目标已存在即视为成功，否则原样抛出。
      if (!existsSync(exePath)) throw e;
    }
  } finally {
    for (const path of [sourcePath, tempExe]) {
      try {
        await unlink(path);
      } catch {
        /* 编译失败或已被移走：尽力清理 */
      }
    }
  }
  return exePath;
}

/** 常驻原生控制器客户端。 */
function createWindowsDesktop(options: { cacheDir: string; onWarn: (message: string) => void }): LocalDesktop {
  let child: ReturnType<typeof spawnChild> | undefined;
  let nextId = 0;
  let buffer = '';
  let stderrTail = '';
  let disposed = false;
  const pending = new Map<
    number,
    { resolve: (payload: string) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }
  >();

  const fail = (target: ReturnType<typeof spawnChild>, message: string): void => {
    if (child !== target) return;
    child = undefined;
    for (const [, waiter] of pending) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(message));
    }
    pending.clear();
  };

  let starting: Promise<ReturnType<typeof spawnChild>> | undefined;

  const ensureStarted = (): Promise<ReturnType<typeof spawnChild>> => {
    if (child) return Promise.resolve(child);
    if (disposed) return Promise.reject(new Error('本地桌面控制已关闭'));
    if (starting) return starting;
    const task = (async () => {
      const exe = await ensureControllerExe(options.cacheDir);
      if (disposed) throw new Error('本地桌面控制已关闭');
      if (child) return child;
      const proc = spawnChild(exe, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      child = proc;
      buffer = '';
      stderrTail = '';
      proc.stdout?.on('data', (chunk) => {
        buffer += String(chunk);
        let nl: number;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl).replace(/\r$/, '');
          buffer = buffer.slice(nl + 1);
          const reply = parseControllerLine(line);
          if (reply === null) continue;
          const waiter = pending.get(reply.id);
          if (waiter === undefined) continue;
          pending.delete(reply.id);
          clearTimeout(waiter.timer);
          if (reply.ok) waiter.resolve(reply.payload);
          else waiter.reject(new Error(reply.error));
        }
      });
      proc.stderr?.on('data', (chunk) => {
        const text = String(chunk).trim();
        if (text === '') return;
        stderrTail = (stderrTail + '\n' + text).slice(-500);
        options.onWarn(`[dsh-pet] 本地桌面控制 stderr：${text.slice(0, 300)}`);
      });
      proc.once('error', (error) => fail(proc, `本地桌面控制启动失败：${error.message}`));
      proc.once('exit', (code, signal) => {
        const detail = stderrTail.trim();
        fail(proc, `本地桌面控制已退出（code=${String(code)} signal=${String(signal)}）${detail ? `：${detail}` : ''}`);
      });
      return proc;
    })();
    starting = task;
    const clear = (): void => {
      if (starting === task) starting = undefined;
    };
    void task.then(clear, clear);
    return task;
  };

  const call = (req: ControllerRequest, timeoutMs: number): Promise<string> => {
    const id = ++nextId;
    // 先登记 waiter 再启动 / 写管道，避免极快应答在登记前到达被丢掉，也能让编译耗时计入超时。
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error('本地桌面控制超时'));
      }, timeoutMs);
      timer.unref?.();
      pending.set(id, { resolve, reject, timer });
      ensureStarted()
        .then((proc) => {
          const waiter = pending.get(id);
          if (waiter === undefined) return; // 已超时 / 已关闭
          try {
            proc.stdin?.write(encodeControllerLine(id, req) + '\n');
          } catch (e) {
            pending.delete(id);
            clearTimeout(waiter.timer);
            waiter.reject(e instanceof Error ? e : new Error(String(e)));
          }
        })
        .catch((e: unknown) => {
          const waiter = pending.get(id);
          if (waiter === undefined) return;
          pending.delete(id);
          clearTimeout(waiter.timer);
          waiter.reject(e instanceof Error ? e : new Error(String(e)));
        });
    });
  };

  return {
    supported: true,
    async probe(): Promise<void> {
      await call({ cmd: 'ping' }, 35_000);
    },
    async capture(): Promise<LocalScreenshot> {
      const payload = await call({ cmd: 'shot' }, 25_000);
      const parts = payload.split(' ');
      if (parts[0] !== 'shot' || parts.length < 4) throw new Error('截屏返回格式无效');
      const base64 = parts[1] ?? '';
      const width = Number(parts[2]);
      const height = Number(parts[3]);
      if (base64 === '' || !Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
        throw new Error('截屏返回为空');
      }
      return { mediaType: 'image/jpeg', base64, width, height };
    },
    async execute(action: LocalDesktopAction): Promise<void> {
      const req = controllerRequest(action);
      if (req.cmd === 'quit') return;
      await call(req, 10_000);
    },
    async foregroundApp(): Promise<string> {
      const payload = await call({ cmd: 'foreground' }, 15_000);
      const parts = payload.split(' ');
      if (parts[0] !== 'foreground' || parts[1] === undefined || parts[1] === '') return '';
      return Buffer.from(parts[1], 'base64').toString('utf8');
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      const proc = child;
      child = undefined;
      if (proc) {
        try {
          proc.stdin?.write(encodeControllerLine(0, { cmd: 'quit' }) + '\n');
        } catch {
          /* 管道已断 */
        }
        try {
          proc.kill();
        } catch {
          /* 已退出 */
        }
      }
      for (const [, waiter] of pending) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error('本地桌面控制已关闭'));
      }
      pending.clear();
    },
  };
}

/** 不支持的平台替身：显式失败，不假装成功。 */
function createUnsupportedDesktop(): LocalDesktop {
  const fail = (): never => {
    throw new Error('本地桌面控制仅支持 Windows 独立模式');
  };
  return {
    supported: false,
    async capture(): Promise<LocalScreenshot> {
      return fail();
    },
    async execute(): Promise<void> {
      fail();
    },
    async foregroundApp(): Promise<string> {
      return fail();
    },
    async probe(): Promise<void> {
      fail();
    },
    dispose(): void {
      /* 无进程可停 */
    },
  };
}

/**
 * 创建本地桌面控制。
 *
 * @param options.platform - 平台注入（测试 / 诊断用），缺省 process.platform。
 * @param options.log - 日志出口；只用来记 stderr 与异常。
 * @param options.cacheDir - 控制器编译缓存目录；缺省 `%LOCALAPPDATA%/dsh-pet/win-controller`。
 * @returns 本地桌面控制；非 Windows 返回 supported=false 的替身。
 */
export function createLocalDesktop(
  options: { platform?: NodeJS.Platform; log?: LocalDesktopLogger; cacheDir?: string } = {},
): LocalDesktop {
  const platform = options.platform ?? process.platform;
  if (platform !== 'win32') return createUnsupportedDesktop();
  return createWindowsDesktop({
    cacheDir: options.cacheDir ?? defaultCacheDir(),
    onWarn: (message) => options.log?.warn(message),
  });
}
