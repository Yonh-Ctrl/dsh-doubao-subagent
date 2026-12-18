import { probe, Cdp, delay as plainDelay } from "./cdp.mjs";
import { ensureDoubao } from "./process.mjs";

const clean = (value) => String(value ?? "").replace(/\s+/g, " ").trim();
const compact = (value) => String(value ?? "").replace(/\s+/g, "");

/** Extract the conversation id from both chrome://doubao-chat/chat/<id> and https://…/chat/<id>. */
export function conversationId(value) {
  const match = String(value ?? "").match(/\/chat\/([^/?#]+)/i);
  return match ? match[1] : "";
}

/**
 * New desktop drafts can temporarily carry a local_… placeholder id. It is
 * not a persisted conversation id and changes to the real id on first send.
 */
export function isDraftConversationId(value) {
  const id = String(value ?? "");
  return !id || /^local[_-]/i.test(id);
}

/** True only when the blank draft we created has just become its own persisted conversation. */
export function isAssignedFromDraft(fromUrl, toUrl, startedId) {
  const fromId = conversationId(fromUrl);
  const toId = conversationId(toUrl);
  return isDraftConversationId(fromId) && !isDraftConversationId(toId) && toId !== String(startedId ?? "");
}

/**
 * Before the server persists a new chat, the desktop URL can move from /chat
 * to /chat/local_… (or replace one temporary placeholder with another). That
 * is still the same unsent draft namespace, never a saved conversation.
 */
export function isDraftUrlHandoff(fromUrl, toUrl) {
  return isDraftConversationId(conversationId(fromUrl)) && isDraftConversationId(conversationId(toUrl));
}

/**
 * Doubao first opens a blank draft at /chat (no id) and assigns the new id only
 * when the first message is sent. An old /chat/<id> is never a fresh draft.
 */
export function isFreshConversationUrl(value, startedUrl) {
  const id = conversationId(value);
  if (id) return id !== conversationId(startedUrl);
  return /^\/chat\/?$/i.test(String(value ?? "").replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, "").replace(/[?#].*$/, ""));
}

/**
 * Attribute a reply to this specific delegation, not merely to "the last
 * assistant bubble on screen". The user prompt carries a unique DSH-… marker;
 * only assistant messages after that user message and before another user
 * message can be ours.
 */
export function inspectDelegatedTurn(messages, delegationId) {
  if (!delegationId) return { supported: false };
  const list = Array.isArray(messages) ? messages : [];
  const textOf = (message) => (message?.blocks || []).map((block) => block?.text || "").join("\n");
  let mine = -1;
  let lastUser = -1;
  for (let index = 0; index < list.length; index += 1) {
    if (list[index]?.role !== "user") continue;
    lastUser = index;
    if (textOf(list[index]).includes(delegationId)) mine = index;
  }
  if (mine < 0) return { supported: true, found: false, ours: false, reply: null };
  if (lastUser !== mine) return { supported: true, found: true, ours: false, reply: null, reason: "another_user_message" };
  let reply = null;
  for (let index = mine + 1; index < list.length; index += 1) {
    const message = list[index];
    if (message?.role === "assistant") reply = message;
  }
  return { supported: true, found: true, ours: true, reply };
}

function abortError() {
  const error = new Error("豆包委派已取消");
  error.name = "AbortError";
  return error;
}

function assertLive(signal) {
  if (signal?.aborted) throw abortError();
}

function pause(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortError());
    let timer;
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function guard(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

class DriverError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = "DriverError";
    this.reason = reason;
  }
}

// Kept as a real page function so the same selectors can be inspected independently in tests.
function readPageState() {
  const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
  const visible = (element) => {
    if (!element) return false;
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
  };
  const editor = document.querySelector('[data-testid="chat_input_input"] .ProseMirror') || document.querySelector('.ProseMirror[contenteditable="true"]');
  const modelButton = document.querySelector('[data-testid="chat_input_action_model"]');
  const modeButton = document.querySelector('[data-testid="chat_input_action_mode"]');
  const sendButton = document.querySelector('[data-testid="chat_input_send_button"]');
  const stopButtons = Array.from(document.querySelectorAll('button,[role="button"]')).filter((element) => {
    if (!visible(element)) return false;
    const label = [element.getAttribute("aria-label"), element.getAttribute("title"), element.getAttribute("data-testid"), element.innerText].filter(Boolean).join(" ");
    return /停止|终止生成|暂停生成|stop.?generat|abort.?generat/i.test(label) && !/取消置顶/.test(label);
  });
  const rectOf = (element) => {
    if (!element) return null;
    const rect = element.getBoundingClientRect();
    return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, cx: rect.x + rect.width / 2, cy: rect.y + rect.height / 2 };
  };
  // User turns are send_message nodes; assistant turns are receive_message
  // nodes. Both must be read in DOM order so the DSH-… marker can attribute a
  // reply to this delegation and reject a conversation taken over by someone else.
  const messages = Array.from(document.querySelectorAll('[data-testid="send_message"], [data-testid="receive_message"]')).map((element) => {
    const blocks = Array.from(element.querySelectorAll('[data-testid="message_text_content"]')).map((node) => ({
      text: String(node.innerText || "").replace(/\u200b/g, "").replace(/\r\n/g, "\n").trim(),
      streaming: node.getAttribute("data-streaming"),
    }));
    const fallbackRole = element.getAttribute("data-testid") === "send_message" ? "user" : "assistant";
    return { role: element.getAttribute("data-message-role") || fallbackRole, blocks };
  });
  return {
    url: location.href,
    title: document.title,
    ready: Boolean(editor && modelButton),
    model: clean(modelButton?.innerText),
    mode: clean(modeButton?.innerText),
    editor: editor ? String(editor.innerText || "").replace(/\u200b/g, "") : null,
    modelRect: rectOf(modelButton),
    modeRect: rectOf(modeButton),
    sendRect: visible(sendButton) ? rectOf(sendButton) : null,
    stopRect: rectOf(stopButtons[0]),
    messages,
  };
}

function leafRects(text, { exact = true, maxY = 1e9 } = {}) {
  const clean = (value) => String(value || "").replace(/\s+/g, " ").trim();
  return Array.from(document.querySelectorAll("div,span,p,li"))
    .filter((element) => element.children.length === 0)
    .map((element) => {
      const value = clean(element.innerText);
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return { text: value, x: rect.x, y: rect.y, width: rect.width, height: rect.height, cx: rect.x + rect.width / 2, cy: rect.y + rect.height / 2, visible: rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none" && rect.y < maxY };
    })
    .filter((item) => item.visible && (exact ? item.text === text : item.text.includes(text)));
}

export class DoubaoDriver {
  constructor(settings) {
    this.settings = settings;
    this.cdp = null;
    this.pointer = null;
  }

  async #call(method, params = {}, signal, options) {
    assertLive(signal);
    return guard(this.cdp.call(method, params, options), signal);
  }

  async #js(expression, signal) {
    assertLive(signal);
    return guard(this.cdp.evaluate(expression), signal);
  }

  async #state(signal) {
    return this.#js(`(${readPageState.toString()})()`, signal);
  }

  async #deleteMenuItem() {
    return this.#js(`(() => {
      const clean = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
      const items = Array.from(document.querySelectorAll('[role="menuitem"]'));
      const target = items.find((element) => {
        if (!/^删除(?:\\s|$)/.test(clean(element.innerText))) return false;
        const rect = element.getBoundingClientRect();
        const style = getComputedStyle(element);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      });
      if (!target) return null;
      const rect = target.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    })()`);
  }

  async #deleteConfirmButton() {
    return this.#js(`(() => {
      const clean = (value) => String(value || '').replace(/\\s+/g, ' ').trim();
      const dialog = document.querySelector('[data-testid="delete_conversation_modal"]');
      const button = dialog?.querySelector('[data-testid="delete_conversation_modal_confirm_button"]');
      if (!dialog || !button) return null;
      if (!/删除后.*不可恢复/.test(clean(dialog.innerText)) || clean(button.innerText) !== '删除') return null;
      const rect = button.getBoundingClientRect();
      const style = getComputedStyle(button);
      if (rect.width <= 0 || rect.height <= 0 || style.display === 'none' || style.visibility === 'hidden') return null;
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    })()`);
  }

  /**
   * Remove only the conversation created for this assignment. The header menu
   * belongs to the active route, and the URL guard is checked again immediately
   * before confirming the irreversible delete.
   */
  async #removeDelegatedConversation(targetUrl) {
    const started = Date.now();
    const timeout = Math.max(2000, this.settings.cleanupTimeoutMs ?? 12000);
    const deadline = started + timeout;
    const remaining = () => Math.max(300, deadline - Date.now());
    if (!this.cdp || this.cdp.closed) {
      return { requested: true, ok: false, status: "failed", targetUrl, message: "清理时 CDP 连接已关闭", elapsedMs: 0 };
    }
    try {
      let st = await this.#state();
      if (st.url !== targetUrl) {
        return { requested: true, ok: false, status: "unverified", targetUrl, finalUrl: st.url, message: "当前页面已不是本次指派的对话，未执行删除", elapsedMs: Date.now() - started };
      }
      let item = await this.#deleteMenuItem();
      for (let attempt = 0; !item && attempt < 2; attempt += 1) {
        const header = await this.#js(`(() => {
          const element = document.querySelector('[data-testid="conversation_header_more_button"]');
          if (!element) return null;
          const rect = element.getBoundingClientRect();
          const style = getComputedStyle(element);
          if (rect.width <= 0 || rect.height <= 0 || style.display === 'none' || style.visibility === 'hidden') return null;
          return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
        })()`);
        if (!header) throw new DriverError("cleanup_failed", "找不到当前对话的更多菜单");
        await this.#click(header.x, header.y, undefined, { steps: 4, settle: 320 });
        item = await this.#require(async () => {
          const now = await this.#state();
          if (now.url !== targetUrl) return null;
          return this.#deleteMenuItem();
        }, Math.min(3000, remaining()), "删除对话菜单项", undefined).catch((error) => {
          if (!(error instanceof DriverError)) throw error;
          return null;
        });
      }
      if (!item) throw new DriverError("cleanup_failed", "找不到当前对话菜单里的“删除”");
      st = await this.#state();
      if (st.url !== targetUrl) throw new DriverError("cleanup_failed", "打开菜单后页面已切换，取消删除");
      await this.#click(item.x, item.y, undefined, { steps: 6, settle: 280 });
      const confirm = await this.#require(async () => {
        const now = await this.#state();
        if (now.url !== targetUrl) return null;
        return this.#deleteConfirmButton();
      }, Math.min(4000, remaining()), "删除确认框", undefined);
      st = await this.#state();
      if (st.url !== targetUrl) throw new DriverError("cleanup_failed", "确认删除前页面已切换，取消删除");
      await this.#click(confirm.x, confirm.y, undefined, { steps: 6, settle: 280 });
      const after = await this.#require(async () => {
        const now = await this.#state();
        if (!now.url || now.url === targetUrl) return null;
        const stillOpen = await this.#js(`Boolean(document.querySelector('[data-testid="delete_conversation_modal"]'))`);
        return stillOpen ? null : now;
      }, remaining(), "豆包删除完成", undefined);
      return { requested: true, ok: true, status: "deleted", targetUrl, finalUrl: after.url, elapsedMs: Date.now() - started };
    } catch (error) {
      try {
        await this.#escape(undefined);
      } catch {
        // The page or socket may already be gone; the archive copy still survives.
      }
      return {
        requested: true,
        ok: false,
        status: "failed",
        targetUrl,
        message: error?.message || String(error),
        elapsedMs: Date.now() - started,
      };
    }
  }

  async #leaves(text, options, signal) {
    return this.#js(`(${leafRects.toString()})(${JSON.stringify(text)}, ${JSON.stringify(options || {})})`, signal);
  }

  #require(waiting, timeout, label, signal) {
    return new Promise((resolve, reject) => {
      const started = Date.now();
      let timer;
      let settled = false;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        fn(value);
      };
      const onAbort = () => finish(reject, abortError());
      if (signal?.aborted) return finish(reject, abortError());
      signal?.addEventListener("abort", onAbort, { once: true });
      const tick = async () => {
        if (settled) return;
        try {
          const value = await waiting();
          if (settled) return;
          if (value) return finish(resolve, value);
          if (Date.now() - started >= timeout) return finish(reject, new DriverError("ui_timeout", `等待${label}超时（${timeout}ms）`));
          timer = setTimeout(tick, Math.max(120, Math.min(300, this.settings.pollMs)));
        } catch (error) {
          if (signal?.aborted) return finish(reject, abortError());
          if (error?.name === "AbortError") return finish(reject, error);
          if (Date.now() - started >= timeout) return finish(reject, error);
          timer = setTimeout(tick, Math.max(180, Math.min(400, this.settings.pollMs)));
        }
      };
      tick();
    });
  }

  async #moveSmooth(x, y, steps, pauseMs, signal) {
    if (!this.pointer) {
      this.pointer = { x, y };
      await this.#call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, signal);
      return;
    }
    const start = { ...this.pointer };
    for (let step = 1; step <= steps; step += 1) {
      assertLive(signal);
      const px = start.x + ((x - start.x) * step) / steps;
      const py = start.y + ((y - start.y) * step) / steps;
      await this.#call("Input.dispatchMouseEvent", { type: "mouseMoved", x: px, y: py }, signal);
      this.pointer = { x: px, y: py };
      await pause(pauseMs, signal);
    }
  }

  async #click(x, y, signal, { steps = 0, settle = 260 } = {}) {
    if (![x, y].every(Number.isFinite)) throw new DriverError("ui_error", "豆包界面控件没有有效坐标");
    if (steps > 0) await this.#moveSmooth(x, y, steps, 25, signal);
    else {
      await this.#call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, signal);
      this.pointer = { x, y };
    }
    await pause(190, signal);
    await this.#call("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 }, signal);
    try {
      await pause(90, signal);
    } finally {
      try {
        await this.cdp.call("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 }, { timeout: 3000 });
      } catch {
        // The connection may already be closed after cancellation.
      }
    }
    if (settle) await pause(settle, signal);
  }

  async #key(key, code, virtualKeyCode, signal, modifiers = 0) {
    const base = { key, code, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode, modifiers };
    await this.#call("Input.dispatchKeyEvent", { type: "rawKeyDown", ...base }, signal);
    await this.#call("Input.dispatchKeyEvent", { type: "keyUp", ...base }, signal);
  }

  async #escape(signal) {
    await this.#call("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }, signal);
    await this.#call("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }, signal);
    await pause(200, signal);
  }

  async #open(signal) {
    const launched = await ensureDoubao(this.settings, { signal });
    assertLive(signal);
    this.cdp = await Cdp.connect(launched.probe.page.webSocketDebuggerUrl, { timeout: 8000 });
    const st = await this.#waitReady(signal);
    return { launched: launched.launched, state: st };
  }

  async #waitReady(signal) {
    return this.#require(async () => {
      const st = await this.#state(signal);
      return st.ready ? st : null;
    }, Math.max(8000, this.settings.configureTimeoutMs), "豆包编辑器", signal);
  }

  close() {
    try {
      this.cdp?.close();
    } catch {
      // Ignore transport shutdown errors; the socket is closed either way.
    }
    this.cdp = null;
  }

  /** Safe diagnostic only: never clicks or changes anything. */
  async status(signal) {
    let probed;
    try {
      probed = await probe(this.settings.port);
      if (!probed.ok) return { reachable: false, error: probed.error || "调试端口不可用" };
      if (!probed.page) return { reachable: true, pageFound: false, error: "调试端口在线但没有豆包聊天页面" };
      this.cdp = await Cdp.connect(probed.page.webSocketDebuggerUrl, { timeout: 8000 });
      const st = await guard(this.#state(signal), signal);
      return { reachable: true, pageFound: true, browser: probed.version, title: st.title, url: st.url, ready: st.ready, model: st.model, mode: st.mode, busy: Boolean(st.stopRect) || st.messages.some((m) => m.blocks.some((b) => b.streaming === "true")) };
    } catch (error) {
      return { reachable: Boolean(probed?.ok), error: error?.message || String(error) };
    } finally {
      this.close();
    }
  }

  async #newChat(signal) {
    let st = await this.#state(signal);
    if (st.stopRect) {
      await this.#click(st.stopRect.cx, st.stopRect.cy, signal, { settle: 500 });
      await pause(500, signal);
      st = await this.#state(signal);
    }
    const startedUrl = st.url;
    const startedId = conversationId(startedUrl);
    const isFresh = (now) => {
      return Boolean(isFreshConversationUrl(now.url, startedUrl) && now.ready && now.messages.length === 0 && clean(now.editor) === "");
    };
    const waitFresh = () => this.#require(async () => {
      const now = await this.#state(signal);
      return isFresh(now) ? now : null;
    }, Math.max(6000, Math.min(15000, this.settings.configureTimeoutMs)), "全新空白对话", signal);
    const sidebarControl = () => this.#js(`(() => {
      const clean=s=>String(s||'').replace(/\\s+/g,' ').trim();
      const row=Array.from(document.querySelectorAll('div[role="button"]')).find(e=>{
        const r=e.getBoundingClientRect();
        const style=getComputedStyle(e);
        return r.width>40&&r.height>15&&r.x<360&&style.display!=='none'&&style.visibility!=='hidden'
          &&!/^https?:|^chrome:|^doubao:/.test(String(e.getAttribute('href')||''))
          &&!e.closest('[data-testid="conversation-list-v2-item"]')
          &&/^新对话(?:\\s|$)/.test(clean(e.innerText));
      });
      if(!row)return null;
      const r=row.getBoundingClientRect();
      return {x:r.x+r.width/2,y:r.y+r.height/2};
    })()`, signal);
    const headerControl = () => this.#js(`(() => {
      const e=document.querySelector('[data-testid="create_conversation_button"]');
      if(!e)return null;
      const r=e.getBoundingClientRect();
      const style=getComputedStyle(e);
      return r.width>0&&r.height>0&&style.display!=='none'&&style.visibility!=='hidden'?{x:r.x+r.width/2,y:r.y+r.height/2}:null;
    })()`, signal);
    let firstError = null;
    try {
      const sidebar = await sidebarControl();
      if (!sidebar) throw new DriverError("new_chat_failed", "找不到豆包侧栏的“新对话”按钮");
      await this.#click(sidebar.x, sidebar.y, signal, { settle: 350 });
      return await waitFresh();
    } catch (error) {
      if (!(error instanceof DriverError)) throw error;
      firstError = error;
    }
    // A collapsed sidebar or a click swallowed by a re-render can be recovered
    // through the header button. Acceptance ALWAYS requires a fresh
    // conversation id; an old blank or unrelated conversation is never adopted.
    const current = await this.#state(signal);
    if (isFresh(current)) return current;
    const header = await headerControl();
    if (!header) throw new DriverError("new_chat_failed", `未能新建独立对话：${firstError?.message || "没有可用的新建入口"}`);
    await this.#click(header.x, header.y, signal, { settle: 500 });
    try {
      return await waitFresh();
    } catch (error) {
      if (!(error instanceof DriverError)) throw error;
      const now = await this.#state(signal);
      throw new DriverError("new_chat_failed", `新建独立对话失败：起始 ${startedId || startedUrl}，当前 ${conversationId(now.url) || now.url || "未知"}；为避免写错或误删旧会话，已停止委派`);
    }
  }

  async #chooseLocalWorkMode(signal) {
    let st = await this.#state(signal);
    await this.#escape(signal);
    st = await this.#state(signal);
    if (!st.modeRect) throw new DriverError("ui_error", "找不到输入模式按钮");
    await this.#click(st.modeRect.cx, st.modeRect.cy, signal, { settle: 350 });
    const option = await this.#require(async () => {
      const candidates = await this.#leaves("本地电脑", { maxY: 690 }, signal);
      // The toolbar itself also contains 本地电脑; popup items are above the composer and left of it.
      return candidates.find((r) => r.text === "本地电脑" && r.rectY !== 0 && r.y < st.modeRect.y - 10 && r.x < st.modeRect.x) || candidates.find((r) => r.text === "本地电脑" && r.y < st.modeRect.y - 10) || null;
    }, Math.min(5000, this.settings.configureTimeoutMs), "工作模式菜单", signal);
    await this.#click(option.cx, option.cy, signal, { steps: 6, settle: 700 });
    try {
      await this.#require(async () => {
        const now = await this.#state(signal);
        return now.model.includes("DeepSeek") || (now.mode !== st.mode && now.model !== st.model) ? now : null;
      }, 6000, "工作模式的模型栏", signal);
    } catch (error) {
      if (!(error instanceof DriverError)) throw error;
      // Some builds take a moment longer to swap the simplified composer for the work composer.
      await pause(1000, signal);
    }
  }

  async #chooseModel(model, signal) {
    let st = await this.#state(signal);
    if (st.model.includes(model)) return;
    await this.#click(st.modelRect.cx, st.modelRect.cy, signal, { settle: 500 });
    const item = await this.#require(async () => {
      const rects = await this.#leaves(model, { exact: true }, signal);
      return rects.find((r) => r.y > 100 && r.y < st.modelRect.y - 20) || null;
    }, Math.min(5000, this.settings.configureTimeoutMs), `模型 ${model}`, signal);
    await this.#click(item.cx, item.cy, signal, { steps: 6, settle: 500 });
    await this.#require(async () => {
      const now = await this.#state(signal);
      return now.model.includes(model) ? now : null;
    }, 6000, `选中 ${model}`, signal);
  }

  async #chooseEffort(effort, signal) {
    let st = await this.#state(signal);
    const expected = clean(`${this.settings.model} ${effort}`);
    if (clean(st.model) === expected) return;
    let last = "";
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      assertLive(signal);
      await this.#escape(signal);
      st = await this.#state(signal);
      if (!st.modelRect) throw new DriverError("ui_error", "找不到模型选择器");
      await this.#click(st.modelRect.cx, st.modelRect.cy, signal, { settle: 500 });
      const label = await this.#require(async () => {
        const rows = await this.#leaves("推理强度", { exact: true }, signal);
        return rows.find((r) => r.y < st.modelRect.y) || null;
      }, 4500, "推理强度设置", signal);
      const hoverX = label.cx + 72;
      const hoverY = label.cy;
      await this.#moveSmooth(hoverX, hoverY, 8, 32, signal);
      let chosen = null;
      try {
        chosen = await this.#require(async () => {
          const rows = await this.#leaves(effort, { exact: true, maxY: st.modelRect.y + 5 }, signal);
          return rows.find((r) => r.x < label.x - 10 && r.y > label.y - 260 && r.y < label.y + 90) || null;
        }, 2500, `推理强度 ${effort}`, signal);
        await this.#click(chosen.cx, chosen.cy, signal, { steps: 10, settle: 600 });
      } catch (error) {
        last = error?.message || String(error);
        if (!(error instanceof DriverError)) throw error;
        continue;
      }
      await pause(500, signal);
      st = await this.#state(signal);
      if (clean(st.model) === expected) return;
      last = `界面显示为“${clean(st.model)}”`;
    }
    throw new DriverError("ui_error", `设置推理强度“${effort}”失败：${last || "模型栏未更新"}`);
  }

  async #configure(signal) {
    let st = await this.#state(signal);
    const target = this.settings.model;
    if (!st.model.includes(target)) {
      await this.#chooseLocalWorkMode(signal);
      st = await this.#waitReady(signal);
      await pause(500, signal);
    }
    await this.#chooseModel(target, signal);
    await this.#chooseEffort(this.settings.effort, signal);
    await this.#escape(signal);
    st = await this.#state(signal);
    const wanted = clean(`${target} ${this.settings.effort}`);
    if (clean(st.model) !== wanted) throw new DriverError("ui_error", `模型配置未生效：期望“${wanted}”，实际“${st.model}”`);
    return st;
  }

  async #insert(prompt, signal) {
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const focused = await this.#js(`(() => {
        const e=document.querySelector('[data-testid="chat_input_input"] .ProseMirror')||document.querySelector('.ProseMirror[contenteditable="true"]');
        if(!e)return false;
        e.focus();
        const range=document.createRange();range.selectNodeContents(e);
        const selection=getSelection();selection.removeAllRanges();selection.addRange(range);
        return document.activeElement===e||e.contains(document.activeElement);
      })()`, signal);
      if (!focused) throw new DriverError("ui_error", "无法聚焦豆包输入框");
      await this.#call("Input.insertText", { text: prompt }, signal, { timeout: 30000 });
      await pause(450, signal);
      const text = await this.#js(`document.querySelector('[data-testid="chat_input_input"] .ProseMirror')?.innerText || ""`, signal);
      if (compact(text) === compact(prompt)) return;
      if (attempt === 2) throw new DriverError("ui_error", `豆包输入框内容校验失败（期望 ${prompt.length} 字符，实际 ${clean(text).length} 字符）`);
      await this.#escape(signal);
    }
  }

  async #submit(prompt, signal, baseline, delegationId) {
    let st = await this.#state(signal);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const button = st.sendRect;
      if (!button) throw new DriverError("ui_error", "找不到可用的豆包发送按钮");
      await this.#click(button.cx, button.cy, signal, { settle: 160 });
      const accepted = await this.#require(async () => {
        const now = await this.#state(signal);
        const left = compact(now.editor);
        const assistants = now.messages.filter((m) => m.role === "assistant" || m.blocks.length > 0).length;
        const streaming = now.messages.some((m) => m.blocks.some((b) => b.streaming === "true"));
        const turn = inspectDelegatedTurn(now.messages, delegationId);
        if (turn.supported && turn.found && !turn.ours) throw new DriverError("session_changed", "发出的任务标记之后又出现了别的用户消息，当前对话正被其他任务占用");
        const marked = turn.supported ? turn.found && turn.ours : false;
        if (now.stopRect || streaming || (turn.supported ? marked : assistants > baseline) || (left === "" && attempt > 1)) return { state: now };
        return null;
      }, attempt === 1 ? 2200 : 1500, "消息发送确认", signal).catch(async (error) => {
        if (!(error instanceof DriverError)) throw error;
        if (error.reason === "session_changed") throw error;
        return null;
      });
      if (accepted) return accepted.state;
      st = await this.#state(signal);
      if (compact(st.editor) !== compact(prompt)) return st;
    }
    throw new DriverError("send_failed", "三次点击后豆包仍未接受消息，已避免重复发送");
  }

  async #stopBestEffort(expectedUrl) {
    if (!this.cdp || this.cdp.closed) return;
    try {
      const st = await Promise.race([this.#state(undefined), plainDelay(1200).then(() => null)]);
      // Never press "stop" on a different conversation another task has switched to.
      if (st?.stopRect && (!expectedUrl || st.url === expectedUrl)) {
        const { x, y } = { x: st.stopRect.cx, y: st.stopRect.cy };
        await this.cdp.call("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }, { timeout: 1000 });
        await this.cdp.call("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 }, { timeout: 1000 });
        await this.cdp.call("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 }, { timeout: 1000 });
      }
    } catch {
      // Stopping is only cleanup after timeout/cancellation.
    }
  }

  /**
   * Submit one self-contained prompt, wait for its completed assistant message,
   * and always leave the page and its CDP socket in a closed, clean state.
   */
  async delegate(prompt, { signal } = {}) {
    const started = Date.now();
    const settings = this.settings;
    const delegationId = (String(prompt).match(/DSH-[A-F0-9]{12}/) || [])[0] || "";
    let stage = "open";
    let delegatedUrl = null;
    let activeUrl = null;
    let outcome;
    try {
      assertLive(signal);
      const opened = await this.#open(signal);
      let st = opened.state;
      activeUrl = st.url;
      const startedConversation = conversationId(activeUrl);
      // A brand-new draft may have no id or a temporary local_… id; Doubao
      // assigns the persisted id when the first message is sent. Only that
      // draft → real conversation transition may change the URL.
      const draftAssigned = (from, to) => newSession && isAssignedFromDraft(from, to, startedConversation);
      let newSession = false;
      // Accept URL changes only inside a brand-new draft, or its single
      // promotion to a persisted id other than the conversation we started on.
      // delegatedUrl stays null until that promotion so a local_/ placeholder
      // is never used as a cleanup target.
      const acceptConversationUrl = (url) => {
        if (url === activeUrl) return true;
        const promoted = draftAssigned(activeUrl, url);
        const stillDraft = newSession && isDraftUrlHandoff(activeUrl, url);
        if (!promoted && !stillDraft) return false;
        activeUrl = url;
        if (!isDraftConversationId(conversationId(url))) delegatedUrl = url;
        return true;
      };
      if (settings.newSession) {
        stage = "new_chat";
        st = await this.#newChat(signal);
        newSession = true;
        activeUrl = st.url;
        delegatedUrl = isDraftConversationId(conversationId(st.url)) ? null : st.url;
      }
      stage = "configure";
      st = await this.#configure(signal);
      if (!acceptConversationUrl(st.url)) {
        throw new DriverError("session_changed", "配置模型时豆包切换了对话，已停止以免把任务发进别的会话");
      }
      if (newSession && !isDraftConversationId(conversationId(activeUrl))) delegatedUrl = activeUrl;
      const baseline = st.messages.filter((m) => m.role === "assistant" || m.blocks.length > 0).length;
      stage = "insert";
      await this.#insert(prompt, signal);
      stage = "send";
      st = await this.#submit(prompt, signal, baseline, delegationId);
      if (!acceptConversationUrl(st.url)) {
        throw new DriverError("session_changed", "发送任务时豆包切换了对话，答复归属无法确认");
      }
      if (newSession && !isDraftConversationId(conversationId(activeUrl))) delegatedUrl = activeUrl;
      stage = "await_reply";
      let stable = 0;
      let lastText = "";
      const completed = await new Promise((resolve, reject) => {
        const startedAt = Date.now();
        let settled = false;
        let timer;
        const finish = (fn, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          fn(value);
        };
        const onAbort = () => finish(reject, abortError());
        if (signal?.aborted) return finish(reject, abortError());
        signal?.addEventListener("abort", onAbort, { once: true });
        const tick = async () => {
          if (settled) return;
          try {
            const now = await this.#state(signal);
            if (!acceptConversationUrl(now.url)) {
              throw new DriverError("session_changed", `等待答复期间豆包从 ${conversationId(activeUrl) || activeUrl} 切换到了 ${conversationId(now.url) || now.url}，可能是其他任务同时操作；无法确认答复归属，本次由主智能体接手`);
            }
            const turn = inspectDelegatedTurn(now.messages, delegationId);
            if (turn.supported && turn.found && !turn.ours) {
              throw new DriverError("session_changed", "当前对话里出现了另一条用户消息，豆包正被其他任务使用；为避免拿错答复，本次由主智能体接手");
            }
            const assistants = now.messages.filter((m) => m.role === "assistant" || m.blocks.length > 0);
            const reply = turn.supported ? turn.reply : assistants.length > baseline ? assistants[assistants.length - 1] : null;
            if ((turn.supported ? Boolean(reply) : assistants.length > baseline)) {
              const text = reply.blocks.map((b) => b.text).filter(Boolean).join("\n\n");
              const streaming = now.messages.some((m) => m.blocks.some((b) => b.streaming === "true"));
              const generating = Boolean(now.stopRect) || streaming || compact(now.editor) !== "";
              if (text && !generating) {
                stable = text === lastText ? stable + 1 : 0;
                lastText = text;
                // Agent tasks can pause between tool calls. Require several
                // identical idle polls before treating the visible text as final.
                if (stable >= 3) return finish(resolve, { text, state: now });
              } else {
                stable = 0;
              }
            }
            if (Date.now() - startedAt >= settings.responseTimeoutMs) {
              return finish(reject, new DriverError("timeout", `等待豆包完整答复超时（${Math.round(settings.responseTimeoutMs / 1000)} 秒）；已收到 ${lastText.length} 字符`));
            }
            timer = setTimeout(tick, settings.pollMs);
          } catch (error) {
            if (signal?.aborted || error?.name === "AbortError") return finish(reject, abortError());
            if (error instanceof DriverError && error.reason === "session_changed") return finish(reject, error);
            if (Date.now() - startedAt >= settings.responseTimeoutMs) return finish(reject, new DriverError("timeout", `等待豆包答复超时：${error?.message || error}`));
            timer = setTimeout(tick, Math.min(1500, settings.pollMs * 2));
          }
        };
        tick();
      });
      outcome = {
        ok: true,
        outcome: "completed",
        provider: "doubao",
        delegationId: delegationId || undefined,
        model: clean(completed.state.model),
        requestedModel: `${settings.model} ${settings.effort}`,
        effort: settings.effort,
        text: completed.text,
        elapsedMs: Date.now() - started,
        session: { new: newSession, url: completed.state.url, title: completed.state.title },
      };
      if (newSession && completed.state.url === activeUrl && conversationId(activeUrl)) delegatedUrl = activeUrl;
    } catch (error) {
      const aborted = signal?.aborted || error?.name === "AbortError";
      const switched = error instanceof DriverError && error.reason === "session_changed";
      if (!switched && activeUrl !== null && (stage === "await_reply" || stage === "send")) await this.#stopBestEffort(activeUrl);
      const reason = aborted ? "cancelled" : error instanceof DriverError ? error.reason : stage === "open" ? "cdp_unavailable" : "driver_error";
      outcome = {
        ok: false,
        outcome: "fallback_required",
        provider: "doubao",
        reason,
        stage,
        message: aborted ? "豆包委派已取消或停用，主智能体应接管剩余任务" : error?.message || String(error),
        elapsedMs: Date.now() - started,
      };
    } finally {
      let cleanup;
      if (delegatedUrl && settings.cleanupRemote) {
        cleanup = await this.#removeDelegatedConversation(delegatedUrl);
      } else if (delegatedUrl) {
        cleanup = { requested: false, status: "disabled", targetUrl: delegatedUrl, message: "cleanupRemote=false，保留豆包端指派对话" };
      } else if (!settings.newSession) {
        cleanup = { requested: false, status: "kept_existing", message: "newSession=false，沿用原会话，不执行删除" };
      } else {
        cleanup = { requested: false, status: "not_applicable", message: "尚未新建可清理的指派对话" };
      }
      outcome.cleanup = cleanup;
      this.close();
    }
    return outcome;
  }
}

export { clean as normalizeUiText };
