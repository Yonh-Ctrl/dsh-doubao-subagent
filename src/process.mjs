import fs from "node:fs";
import { spawn } from "node:child_process";
import { probe } from "./cdp.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Start a new Doubao process only when no debug endpoint exists. Never signals,
 * restarts, or terminates a running instance: an already-open normal Doubao
 * window may own the user's single-instance profile.
 */
export async function ensureDoubao(settings, { signal } = {}) {
  let current = await probe(settings.port);
  if (current.ok && current.page) return { launched: false, probe: current };
  if (!settings.autoLaunch) {
    throw new Error(`豆包调试端口 ${settings.port} 不可用：${current.error || "没有可附加的聊天页面"}`);
  }
  if (!settings.exe || !fs.existsSync(settings.exe)) {
    throw new Error(`未找到豆包可执行文件：${settings.exe || "尚未配置"}。请在 doubao-subagent.json（默认位于 %USERPROFILE%\\.dsh，可用 DSH_HOME 或 DSH_DOUBAO_STATE 指定）的 exe 字段填写本机豆包桌面端可执行文件路径`);
  }
  const args = [`--remote-debugging-port=${settings.port}`, "--remote-allow-origins=*", "--force-renderer-accessibility"];
  const child = spawn(settings.exe, args, { detached: true, stdio: "ignore", windowsHide: false });
  child.on("error", () => {});
  child.unref();
  const deadline = Date.now() + settings.startupTimeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error("豆包启动等待已取消");
    await sleep(500);
    current = await probe(settings.port);
    if (current.ok && current.page) return { launched: true, probe: current, pid: child.pid };
  }
  throw new Error(`启动豆包后 ${Math.round(settings.startupTimeoutMs / 1000)} 秒内未出现调试页面；可能已有未开启调试端口的豆包实例占用单实例锁，请先正常退出该实例`);
}
