import { connectWs } from "./ws.mjs";

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function httpJson(port, path, { timeout = 2500 } = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`, {
    signal: AbortSignal.timeout(timeout),
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new Error(`CDP HTTP ${response.status} for ${path}`);
  return response.json();
}

export async function listTargets(port, options) {
  return httpJson(port, "/json/list", options);
}

export function pickDoubaoPage(targets) {
  if (!Array.isArray(targets)) return null;
  const pages = targets.filter((target) => target.type === "page" && target.webSocketDebuggerUrl);
  // Doubao exposes several same-titled Electron targets (launcher, background preload, actual chat).
  // Only the real chat renderer has the composer and conversation DOM; never pick a background helper.
  const chat = pages.find((target) => /^(chrome|doubao):\/\/doubao-chat\/chat(?:[/?#]|$)/i.test(target.url || ""));
  if (chat) return chat;
  return pages.find((target) => {
    const url = target.url || "";
    if (/doubao-(?:background|launcher)|doubao-chat\/(?:background|launcher)|cross-site-support|devtools:\/\//i.test(url)) return false;
    return /doubao\.com\/chat|doubao-chat\/chat/i.test(url) || (target.title || "").includes("豆包");
  }) || null;
}

export async function probe(port, { timeout = 1500 } = {}) {
  try {
    const version = await httpJson(port, "/json/version", { timeout });
    if (!version || typeof version.webSocketDebuggerUrl !== "string") {
      return { ok: false, error: "invalid /json/version response" };
    }
    const targets = await listTargets(port, { timeout });
    const page = pickDoubaoPage(targets);
    return { ok: true, version: version.Browser || "", protocol: version["Protocol-Version"] || "", page, targets };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}

export async function waitForPage(port, { timeout = 45000, pollMs = 400 } = {}) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    last = await probe(port);
    if (last.ok && last.page) return last;
    await delay(pollMs);
  }
  const detail = last?.ok ? "端口已开放，但没有可附加的网页目标" : last?.error || "unknown error";
  throw new Error(`等待豆包调试页面超时（${timeout}ms）：${detail}`);
}

export class Cdp {
  constructor(connection, wsUrl) {
    this.connection = connection;
    this.wsUrl = wsUrl;
    this.nextId = 1;
    this.pending = new Map();
    this.closed = false;
    connection.on("message", (text) => this.#onMessage(text));
    connection.on("close", () => this.#onClose(new Error("CDP connection closed")));
    connection.on("error", (error) => this.#onClose(error instanceof Error ? error : new Error(String(error))));
  }

  static async connect(wsUrl, { timeout = 8000 } = {}) {
    const connection = await connectWs(wsUrl, { timeout });
    return new Cdp(connection, wsUrl);
  }

  #onMessage(text) {
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (!message || typeof message.id !== "number") return;
    const waiter = this.pending.get(message.id);
    if (!waiter) return;
    this.pending.delete(message.id);
    clearTimeout(waiter.timer);
    if (message.error) waiter.reject(new Error(`CDP ${waiter.method}: ${message.error.message || JSON.stringify(message.error)}`));
    else waiter.resolve(message.result || {});
  }

  #onClose(error) {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.pending.clear();
  }

  call(method, params = {}, { timeout = 15000 } = {}) {
    if (this.closed) return Promise.reject(new Error("CDP connection closed"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out after ${timeout}ms`));
      }, timeout);
      this.pending.set(id, { method, resolve, reject, timer });
      try {
        this.connection.send(JSON.stringify({ id, method, params }));
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  async evaluate(expression, { timeout = 15000, awaitPromise = true, userGesture = false } = {}) {
    const response = await this.call(
      "Runtime.evaluate",
      { expression, awaitPromise, returnByValue: true, userGesture },
      { timeout },
    );
    if (response.exceptionDetails) {
      const details = response.exceptionDetails;
      throw new Error(`页面脚本异常：${details.exception?.description || details.text || "unknown exception"}`);
    }
    return response.result?.value;
  }

  close() {
    this.#onClose(new Error("CDP client closed"));
    try {
      this.connection.close();
    } catch {
      // The socket may already be gone.
    }
  }
}

export { delay };
