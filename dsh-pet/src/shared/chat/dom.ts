/**
 * 对话弹窗的 DOM 装配：输入框、上传/截屏/按住说话三枚按钮、待发送图片缩略图、提示行与错误行。
 * 只建元素并把能力接上，不发送、不定位、不管关闭；录音的状态机在 chat/hear-control。
 * @module dsh-pet/src/shared/chat/dom
 */
import {
  cancelAgentTask,
  decideAgentTask,
  emptyAgentSnapshot,
  fetchAgentState,
  requestAgentTask,
  type AgentSnapshot,
} from '../agent.ts';
import { ROUTE_PATH } from '../constants.ts';
import { type EncodedImage, encodeImageFile } from './encode.ts';
import { createHearControl } from './hear-control.ts';
import { IMAGE_ACCEPT, firstImageFromClipboard, isImageFile } from './image-pick.ts';
import { cameraIcon, micIcon, pictureIcon } from './icons.ts';
import { CHAT_MESSAGE_LIMIT, isChatMessageTooLong } from './length.ts';
import type { ChatAttachment } from './send.ts';
import { CHAT_H_PAD, CHAT_INPUT_MIN_H, CHAT_MAX_W, CHAT_MIN_W } from './styles.ts';

/** 提示自动收起的时间（ms）。 */
const HINT_MS = 2200;

/** 弹窗用到的元素与行为；挂载函数只按需接线，不重新造 DOM。 */
export interface ChatDom {
  readonly root: HTMLDivElement;
  readonly input: HTMLTextAreaElement;
  readonly err: HTMLDivElement;
  readonly shotBtn: HTMLButtonElement;
  /** 输入框与根宽度随文本自适应；挂到文档后调用一次，输入时自动重算。 */
  readonly resizeInput: () => void;
  /** 更新超长提示，不修改草稿；返回是否符合发送长度。 */
  readonly validateLength: () => boolean;
  /** 清掉待发送图片（含 file input 的值）。 */
  readonly clearAttach: () => void;
  /** 放进一张待发送图片（上传、拖拽、粘贴共用）；类型不接受或编码失败时提示并返回 false。 */
  readonly setImageFile: (file: File) => Promise<boolean>;
  /** 放进一张已编码好的图（截屏走这条：没有 File，只有 base64）。 */
  readonly setEncoded: (encoded: EncodedImage) => boolean;
  /** 当前待发送的图片；没有时 undefined。 */
  readonly getAttachment: () => ChatAttachment | undefined;
  /** 是否正在编码：发送前要等它结束，否则这条消息会漏掉图片。 */
  readonly isEncoding: () => boolean;
  /** 临时提示（不是错误），超时自动收起。 */
  readonly flash: (text: string) => void;
  /** 从外部开录（快捷键「按住说话」用）；录不了时给一句原因，已在录时什么都不做。 */
  readonly startHear: () => void;
  /** 从外部收尾（快捷键松手用）；没在录时什么都不做。 */
  readonly stopHear: () => void;
  /** 此刻是否真的在采集；全局快捷键据此把「开/关」合成一个动作。 */
  readonly isHearing: () => boolean;
  /** 是否处于「让它帮我做」委托模式（回车走 /agent/request 而不是 /chat）。 */
  readonly isDelegateMode: () => boolean;
  /** 提交一条委托任务；成功返回 true（由调用方清空输入框）。 */
  readonly submitDelegate: (text: string) => Promise<boolean>;
  /** 若当前有待确认 / 执行中的委托，触发取消并返回 true（Esc 优先急停）。 */
  readonly cancelAgentIfActive: () => boolean;
  /** 切到 / 退出委托模式。 */
  readonly setDelegateMode: (on: boolean) => void;
  /** 收起提示、停掉正在进行的录音并清计时器；关闭弹窗时调用。 */
  readonly dispose: () => void;
}

/** 造一枚图标按钮（图标 + 无障碍标签）。 */
function iconButton(title: string, icon: SVGElement): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'dsh-pet-chat-btn';
  btn.title = title;
  btn.setAttribute('aria-label', title);
  btn.appendChild(icon);
  return btn;
}

/** 折行后高度由内容撑开，超过 CSS 上限则在输入框内滚动。 */
function enableAutoResize(input: HTMLTextAreaElement, root: HTMLElement, updateLimit: () => boolean): () => void {
  let measureCtx: CanvasRenderingContext2D | null = null;
  const resize = (editing = false): void => {
    const ctx =
      measureCtx ?? (measureCtx = document.createElement('canvas').getContext('2d') as CanvasRenderingContext2D);
    ctx.font = getComputedStyle(input).font; // 每次取当前计算样式（挂载前后都准）
    const textW = ctx.measureText(input.value || ' ').width;
    const w = Math.max(CHAT_MIN_W, Math.min(Math.ceil(textW + CHAT_H_PAD), CHAT_MAX_W));
    root.style.width = w + 'px'; // 根宽度跟随 → 夹回仍按实际宽
    const scrollTop = input.scrollTop;
    input.style.height = 'auto';
    input.style.height = Math.max(input.scrollHeight, CHAT_INPUT_MIN_H) + 'px';
    updateLimit();
    // 从末尾输入或粘贴时跟随光标；窗口调整时不要把在看上文的用户拉回末尾。
    input.scrollTop = editing && input.selectionStart === input.value.length ? input.scrollHeight : scrollTop;
  };
  input.addEventListener('input', () => resize(true));
  return resize;
}

/**
 * 建好弹窗的全部元素并挂到 `document.body` 下。
 *
 * @param opts - 可选的截屏实现（不传时按钮只给"当前环境不支持"的提示）与识别地址
 *   （录不了时按住说话的按钮照样在，点它给一句原因）。
 * @returns 元素引用与行为（清理附件、临时提示、自适应、释放计时器）。
 */
export function createChatDom(
  opts: { capture?: () => Promise<EncodedImage>; hearUrl?: string; agentBase?: string } = {},
): ChatDom {
  const root = document.createElement('div');
  root.className = 'dsh-pet-chat';
  const agentBase = typeof opts.agentBase === 'string' && opts.agentBase !== '' ? opts.agentBase : ROUTE_PATH;

  const input = document.createElement('textarea');
  input.className = 'dsh-pet-chat-input';
  input.placeholder = '说点什么…';
  input.setAttribute('aria-label', '桌宠对话消息');
  input.title = '回车发送 · Shift + 回车换行';
  input.rows = 1;

  const limit = document.createElement('div');
  limit.className = 'dsh-pet-chat-limit';
  limit.setAttribute('role', 'status');
  const validateLength = (): boolean => {
    const tooLong = isChatMessageTooLong(input.value);
    const warning = tooLong ? `超过 ${CHAT_MESSAGE_LIMIT} 字。原文已保留，请删减或分段发送。` : '';
    if (limit.textContent !== warning) limit.textContent = warning;
    limit.hidden = !tooLong;
    if (tooLong) input.setAttribute('aria-invalid', 'true');
    else input.removeAttribute('aria-invalid');
    return !tooLong;
  };

  const err = document.createElement('div');
  err.className = 'dsh-pet-chat-err';
  err.style.display = 'none';

  const hint = document.createElement('div');
  hint.className = 'dsh-pet-chat-hint';
  let hintTimer = 0;
  /** 常驻提示：录音与识别期间一直显示，由调用点自己收。 */
  const showHint = (text: string): void => {
    window.clearTimeout(hintTimer);
    hint.textContent = text;
    hint.style.display = 'block';
  };
  const hideHint = (): void => {
    window.clearTimeout(hintTimer);
    hint.style.display = 'none';
  };
  const flash = (text: string): void => {
    showHint(text);
    hintTimer = window.setTimeout(hideHint, HINT_MS);
  };

  const pickBtn = iconButton('上传图片', pictureIcon());
  const shotBtn = iconButton('截取当前屏幕', cameraIcon());
  const hearUrl = typeof opts.hearUrl === 'string' ? opts.hearUrl : '';
  const micBtn = iconButton('按住说话', micIcon());
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = IMAGE_ACCEPT;
  fileInput.style.display = 'none';

  const attach = document.createElement('div');
  attach.className = 'dsh-pet-chat-attach';
  const thumb = document.createElement('img');
  thumb.className = 'dsh-pet-chat-thumb';
  thumb.alt = '已选图片';
  const attachX = document.createElement('button');
  attachX.type = 'button';
  attachX.className = 'dsh-pet-chat-attach-x';
  attachX.textContent = '✕';
  attachX.title = '移除图片';
  attachX.setAttribute('aria-label', '移除图片');
  attach.append(thumb, attachX);

  const actions = document.createElement('div');
  actions.className = 'dsh-pet-chat-actions';
  actions.append(pickBtn, shotBtn, micBtn, fileInput, attach);

  // 代操作委托：一枚「让它帮我…」切换按钮 + 状态 / 确认卡片区域
  const delegateBtn = document.createElement('button');
  delegateBtn.type = 'button';
  delegateBtn.className = 'dsh-pet-chat-btn dsh-pet-chat-delegate';
  delegateBtn.textContent = '让它帮我…';
  delegateBtn.title = '让它帮我做（先确认再执行，Esc 可停止）';
  delegateBtn.setAttribute('aria-pressed', 'false');
  actions.append(delegateBtn);
  const agentPanel = document.createElement('div');
  agentPanel.className = 'dsh-pet-chat-agent';
  agentPanel.hidden = true;

  root.append(input, limit, actions, hint, err, agentPanel);
  document.body.appendChild(root);

  let delegateMode = false;
  let agent: AgentSnapshot = emptyAgentSnapshot();
  let agentTimer = 0;
  let closed = false;
  const placeholderOf = (): string => (delegateMode ? '想让它帮我做什么？（回车委托）' : '说点什么…');

  const agentButton = (label: string, cls: string, onClick: () => void): HTMLButtonElement => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'dsh-pet-chat-agent-btn ' + cls;
    btn.textContent = label;
    btn.addEventListener('click', onClick);
    return btn;
  };

  const applyAgent = (next: AgentSnapshot): void => {
    agent = next;
    renderAgent();
  };

  const renderAgent = (): void => {
    agentPanel.replaceChildren();
    const a = agent;
    if (a.phase === 'confirming' && a.requestId !== null) {
      agentPanel.hidden = false;
      const text = document.createElement('div');
      text.className = 'dsh-pet-chat-agent-text';
      text.textContent = `让它帮你操作电脑：${a.task}`;
      const note = document.createElement('div');
      note.className = 'dsh-pet-chat-agent-note';
      const seconds = a.deadlineAt === null ? 0 : Math.max(0, Math.ceil((a.deadlineAt - Date.now()) / 1000));
      note.textContent = `${seconds} 秒后自动拒绝`;
      const row = document.createElement('div');
      row.className = 'dsh-pet-chat-agent-actions';
      const decide = (decision: 'once' | 'task' | 'reject'): void => {
        void decideAgentTask(agentBase, a.requestId as string, decision).then((r) => {
          if (!r.ok) flash(r.message);
          void refreshAgent();
        });
      };
      row.append(
        agentButton('允许这一次', '', () => decide('once')),
        agentButton('允许本任务', '', () => decide('task')),
        agentButton('拒绝', 'is-danger', () => decide('reject')),
      );
      agentPanel.append(text, note, row);
      return;
    }
    if (a.phase === 'running') {
      agentPanel.hidden = false;
      const text = document.createElement('div');
      text.className = 'dsh-pet-chat-agent-text';
      text.textContent = a.progress === null ? '正在操作电脑…' : `正在操作：${a.progress.label}`;
      const row = document.createElement('div');
      row.className = 'dsh-pet-chat-agent-actions';
      row.append(
        agentButton('停止（Esc）', 'is-danger', () => {
          void cancelAgentTask(agentBase).then(() => void refreshAgent());
        }),
      );
      agentPanel.append(text, row);
      return;
    }
    if (a.last !== null) {
      agentPanel.hidden = false;
      const text = document.createElement('div');
      text.className = 'dsh-pet-chat-agent-text';
      const label =
        a.last.result === 'done'
          ? '上次委托：已完成'
          : a.last.result === 'cancelled'
            ? '上次委托：已取消'
            : a.last.result === 'rejected'
              ? '上次委托：已拒绝'
              : a.last.reason === 'sensitive-app' || a.last.reason === 'denied-sensitive-app'
                ? '上次委托：涉及敏感应用，已拒绝'
                : '上次委托：执行失败';
      text.textContent = label;
      agentPanel.append(text);
      return;
    }
    if (!a.available && delegateMode) {
      agentPanel.hidden = false;
      const text = document.createElement('div');
      text.className = 'dsh-pet-chat-agent-text';
      text.textContent =
        a.unavailableReason === 'host-api-unavailable'
          ? '当前环境不支持代操作（找不到宿主会话接口）'
          : '当前环境不支持代操作（未启用 DSH 内置 CUA）';
      agentPanel.append(text);
      return;
    }
    agentPanel.hidden = true;
  };

  const refreshAgent = async (): Promise<void> => {
    const next = await fetchAgentState(agentBase);
    if (closed || next === null) return;
    applyAgent(next);
  };

  const setDelegateMode = (on: boolean): void => {
    delegateMode = on;
    delegateBtn.setAttribute('aria-pressed', String(on));
    delegateBtn.classList.toggle('is-on', on);
    input.placeholder = placeholderOf();
    renderAgent();
  };
  delegateBtn.addEventListener('click', () => setDelegateMode(!delegateMode));

  const submitDelegate = async (text: string): Promise<boolean> => {
    const result = await requestAgentTask(agentBase, text);
    if (!result.ok) {
      flash(result.message);
      return false;
    }
    await refreshAgent();
    return true;
  };

  const cancelAgentIfActive = (): boolean => {
    if (agent.phase !== 'confirming' && agent.phase !== 'running') return false;
    void cancelAgentTask(agentBase).then(() => void refreshAgent());
    flash('已请求停止');
    return true;
  };

  const pollAgent = async (): Promise<void> => {
    if (closed) return;
    await refreshAgent();
    if (closed) return;
    agentTimer = window.setTimeout(() => void pollAgent(), 1000);
  };
  void pollAgent();

  const resizeInput = enableAutoResize(input, root, validateLength);

  let attachment: ChatAttachment | undefined;
  let encoding = false;
  let capturing = false;
  const clearAttach = (): void => {
    attachment = undefined;
    attach.dataset.on = '0';
    thumb.removeAttribute('src');
    fileInput.value = '';
  };
  /** 把编码结果挂上去：上传与截屏两条路共用这一处落点。 */
  const applyEncoded = (encoded: EncodedImage): boolean => {
    if (!root.isConnected) return false; // 编码完成前弹窗已关
    attachment = { mediaType: encoded.mediaType, data: encoded.base64 };
    thumb.src = encoded.previewUrl;
    attach.dataset.on = '1';
    return true;
  };
  const setImageFile = async (file: File): Promise<boolean> => {
    if (!isImageFile(file)) {
      flash('只支持 PNG / JPEG / WebP / GIF');
      return false;
    }
    encoding = true;
    pickBtn.disabled = true;
    try {
      return applyEncoded(await encodeImageFile(file));
    } catch (e) {
      flash('读图失败：' + (e instanceof Error ? e.message : String(e)));
      return false;
    } finally {
      encoding = false;
      pickBtn.disabled = false;
    }
  };

  pickBtn.addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    const file = fileInput.files && fileInput.files[0];
    if (file) void setImageFile(file);
  });
  attachX.addEventListener('click', clearAttach);
  // 粘贴图片：截图工具通常先把图放剪贴板，Ctrl+V 比"存盘再选文件"少两步。
  // 挂在根元素上而不是输入框：焦点可能停在 ✕ / 按钮上，事件照样冒泡到这里；纯文本不拦截。
  root.addEventListener('paste', (e) => {
    const file = firstImageFromClipboard(e.clipboardData);
    if (!file) return;
    e.preventDefault();
    void setImageFile(file);
  });
  // 截屏：有实现就抓一帧（流在实现里立刻停掉，不留长连接）；没有就说明当前环境不支持
  if (opts.capture) {
    const capture = opts.capture;
    shotBtn.addEventListener('click', () => {
      if (capturing) return;
      capturing = true;
      shotBtn.disabled = true;
      void capture()
        .then((encoded) => applyEncoded(encoded))
        .catch((e) => flash('截屏失败：' + (e instanceof Error ? e.message : String(e))))
        .finally(() => {
          capturing = false;
          shotBtn.disabled = false;
        });
    });
  } else {
    shotBtn.addEventListener('click', () => flash('当前环境不支持截屏，先用上传试试'));
  }

  // 按住说话：状态机、录音与结果落点都在 chat/hear-control，这里只把元素与提示行交过去。
  const hear = createHearControl({
    micBtn,
    input,
    hint: { show: showHint, hide: hideHint, flash },
    resizeInput,
    hearUrl,
  });

  resizeInput(); // 以占位符为初始宽度

  return {
    root,
    input,
    err,
    shotBtn,
    resizeInput,
    validateLength,
    clearAttach,
    setImageFile,
    setEncoded: applyEncoded,
    getAttachment: () => attachment,
    isEncoding: () => encoding || capturing,
    flash,
    startHear: hear.start,
    stopHear: hear.stop,
    isHearing: hear.isHearing,
    isDelegateMode: () => delegateMode,
    submitDelegate,
    cancelAgentIfActive,
    setDelegateMode,
    dispose: () => {
      closed = true;
      window.clearTimeout(hintTimer);
      window.clearTimeout(agentTimer);
      hear.dispose();
    },
  };
}
