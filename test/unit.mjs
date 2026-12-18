import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { apply, name, inject, ROUTING_GUIDANCE } from "../index.js";
import { pickDoubaoPage } from "../src/cdp.mjs";
import { DEFAULTS, EFFORTS, readSettings, writeSettings, validatePatch } from "../src/settings.mjs";

function tempState(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-doubao-unit-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { file: path.join(root, "state.json"), env: { DSH_DOUBAO_STATE: path.join(root, "state.json") } };
}

function memoryArchive() {
  let sequence = 0;
  return {
    begin({ prompt }) {
      sequence += 1;
      const dir = path.join("C:\\stub-archive", String(sequence));
      return { id: `stub-${sequence}`, dir, taskPath: path.join(dir, "task.md"), promptChars: prompt.length, startedAt: new Date(0).toISOString() };
    },
    finish(entry, result) {
      return {
        ok: true,
        id: entry.id,
        status: result.outcome,
        dir: entry.dir,
        task: entry.taskPath,
        result: result.text ? path.join(entry.dir, "result.md") : null,
        overview: "C:\\stub-archive\\成果总览.md",
      };
    },
  };
}

function mount(t, overrides = {}) {
  const registrations = new Map();
  const listeners = [];
  let disposeEffect;
  const ctx = {
    tools: {
      register(definition) {
        assert.equal(registrations.has(definition.name), false);
        registrations.set(definition.name, definition);
        return () => registrations.delete(definition.name);
      },
    },
    effect(setup) {
      disposeEffect = setup();
      return disposeEffect;
    },
    on(event, listener, options) {
      if (event !== "agent/pre-step") return () => {};
      const entry = { listener, options };
      listeners.push(entry);
      return () => {
        const index = listeners.indexOf(entry);
        if (index >= 0) listeners.splice(index, 1);
      };
    },
  };
  apply(ctx, { createArchive: () => memoryArchive(), ...overrides });
  t.after(() => {
    if (typeof disposeEffect === "function") disposeEffect();
  });
  return { registrations, listeners, dispose: () => disposeEffect() };
}

const tick = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

test("默认配置指向真实豆包的 Flash 最高档，原生开关不存第二份 enabled 状态", () => {
  assert.equal("enabled" in DEFAULTS, false);
  assert.equal(DEFAULTS.model, "DeepSeek V4.1 Flash");
  assert.equal(DEFAULTS.effort, "最高");
  assert.equal(DEFAULTS.port, 9333);
  assert.equal(DEFAULTS.newSession, true);
  assert.equal(DEFAULTS.cleanupRemote, true);
  assert.equal(DEFAULTS.cleanupTimeoutMs, 12000);
  assert.equal(DEFAULTS.responseTimeoutMs, 1800000);
  assert.equal(DEFAULTS.exe, "");
  assert.deepEqual([...EFFORTS], ["低", "中", "高", "极高", "最高"]);
});

test("设置持久化、校验和损坏恢复；旧 enabled 字段被忽略", (t) => {
  const { file, env } = tempState(t);
  assert.equal("enabled" in readSettings(env), false);
  assert.equal(readSettings(env).exe, "");
  fs.writeFileSync(file, JSON.stringify({ enabled: false, effort: "低", port: 12345 }), "utf8");
  const legacy = readSettings(env);
  assert.equal(legacy.effort, "低");
  assert.equal("enabled" in legacy, false);
  assert.equal(readSettings({ DSH_DOUBAO_STATE: path.join(path.dirname(file), "missing.json") }).effort, DEFAULTS.effort);
  fs.writeFileSync(file, "{broken", "utf8");
  assert.equal(readSettings(env).model, DEFAULTS.model);
  const archiveDir = path.join(path.dirname(file), "deliverables");
  const saved = writeSettings({ effort: "极高", responseTimeoutMs: 12345, newSession: false, archiveDir, cleanupTimeoutMs: 15000 }, env);
  assert.equal(saved.effort, "极高");
  assert.equal(saved.responseTimeoutMs, 12345);
  assert.equal(saved.newSession, false);
  assert.equal(saved.archiveDir, archiveDir);
  assert.equal(saved.cleanupRemote, true);
  assert.equal(saved.cleanupTimeoutMs, 15000);
  assert.equal(readSettings(env).archiveDir, archiveDir);
  assert.deepEqual(readSettings(env), saved);
  assert.equal("enabled" in JSON.parse(fs.readFileSync(file, "utf8")), false);
  assert.throws(() => validatePatch({ port: 80 }), /port/);
  assert.throws(() => validatePatch({ effort: "极限" }), /effort/);
  assert.throws(() => validatePatch({ enabled: false }), /不支持修改字段/);
  assert.throws(() => validatePatch({}), /没有可修改的字段/);
  assert.throws(() => validatePatch({ archiveDir: "  " }), /archiveDir/);
  assert.throws(() => validatePatch({ cleanupRemote: "yes" }), /cleanupRemote/);
  assert.throws(() => validatePatch({ cleanupTimeoutMs: 500 }), /cleanupTimeoutMs/);
  assert.throws(() => validatePatch({ responseTimeoutMs: 3600001 }), /responseTimeoutMs/);
  assert.equal(validatePatch({ responseTimeoutMs: 3600000 }).responseTimeoutMs, 3600000);
  assert.equal(validatePatch({ cleanupRemote: false }).cleanupRemote, false);
  assert.deepEqual(validatePatch({ effort: "高", pollMs: 500 }), { effort: "高", pollMs: 500 });
});

test("CDP 目标选择只取真实聊天渲染器，不取同名启动器", () => {
  const targets = [
    { type: "page", title: "豆包", url: "chrome://doubao-launcher/", webSocketDebuggerUrl: "ws://launcher" },
    { type: "page", title: "豆包", url: "chrome://doubao-chat/background", webSocketDebuggerUrl: "ws://background" },
    { type: "page", title: "豆包", url: "chrome://doubao-chat/chat/73000000000000002", webSocketDebuggerUrl: "ws://actual" },
    { type: "page", title: "豆包", url: "https://www.doubao.com/chat/42", webSocketDebuggerUrl: "ws://web" },
    { type: "service_worker", title: "豆包", url: "chrome://doubao-chat/chat/1", webSocketDebuggerUrl: "ws://worker" },
  ];
  assert.equal(pickDoubaoPage([targets[0], targets[1], targets[2], targets[3]]).webSocketDebuggerUrl, "ws://actual");
  assert.equal(pickDoubaoPage([targets[0], targets[3]]).webSocketDebuggerUrl, "ws://web");
  assert.equal(pickDoubaoPage([targets[1], targets[4]]), null);
  assert.equal(pickDoubaoPage(null), null);
});

test("插件激活只挂一个委派工具，包含成本路由策略；卸载后工具和引导一起消失", (t) => {
  const { registrations, dispose } = mount(t);
  assert.equal(name, "dsh-doubao-subagent");
  assert.deepEqual(inject, ["tools"]);
  assert.deepEqual([...registrations.keys()], ["doubao_delegate"]);
  const tool = registrations.get("doubao_delegate");
  assert.equal(tool.host, "independent");
  assert.deepEqual(tool.parameters.required, ["prompt"]);
  assert.equal(tool.guidance.text, ROUTING_GUIDANCE);
  assert.match(tool.guidance.text, /成本优先/);
  assert.match(tool.guidance.text, /每轮先做委派筛选/);
  assert.match(tool.guidance.text, /默认整单交给 doubao_delegate/);
  assert.match(tool.guidance.text, /用户明确点名豆包时必须调用/);
  assert.match(tool.guidance.text, /主智能体只保留/);
  assert.match(tool.guidance.text, /本地电脑、终端、文件、浏览器、搜索、技能和插件/);
  assert.match(tool.guidance.retirement, /已从当前可用工具中撤下/);
  dispose();
  assert.equal(registrations.size, 0);
});

test("每个真实用户轮只在入口消息后追加一次主动委派检查，工具步骤不重复消耗 token", async (t) => {
  const { listeners, dispose } = mount(t);
  assert.equal(listeners.length, 1);
  assert.equal(listeners[0].options.prepend, true);
  const signal = new AbortController().signal;
  const step = (decision) => listeners[0].listener({ signal }, async () => decision);
  const person = { id: "real-user", role: "user", source: { kind: "user" }, content: [{ type: "text", text: "帮我写一段介绍" }] };
  const entered = { kind: "enter", messages: [person] };
  const first = await step(entered);
  assert.notEqual(first, entered);
  assert.equal(first.messages[0], person);
  assert.equal(first.messages.length, 2);
  const reminder = first.messages[1];
  assert.equal(reminder.role, "user");
  assert.equal(reminder.source.kind, "plugin:dsh-doubao-subagent");
  assert.equal(reminder.source.form, "notice");
  assert.match(reminder.content[0].text, /默认先调用 doubao_delegate 整单交给他/);
  assert.match(reminder.content[0].text, /豆包有自己的电脑、终端、文件、浏览器、技能和插件/);
  assert.match(reminder.content[0].text, /极小确认/);
  assert.ok(Object.isFrozen(reminder));
  assert.equal(entered.messages.length, 1);
  const toolStep = { kind: "enter", messages: [{ role: "user", source: { kind: "tool-result" } }] };
  assert.equal(await step(toolStep), toolStep);
  const rejected = { kind: "reject" };
  assert.equal(await step(rejected), rejected);
  dispose();
  assert.equal(listeners.length, 0);
});

test("把完整任务交给豆包，允许他用工具真正执行，使用当前设置、透传取消信号并原样返回答复", async (t) => {
  let observed;
  const answer = { ok: true, outcome: "completed", provider: "doubao", text: "面积 153 平方厘米；周长 52 厘米。", model: "stub · 最高", elapsedMs: 42 };
  const settings = { ...DEFAULTS, effort: "高", newSession: false };
  const { registrations } = mount(t, {
    loadSettings: () => settings,
    createDriver: (receivedSettings) => ({
      async delegate(prompt, options) {
        observed = { receivedSettings, prompt, options };
        return answer;
      },
    }),
  });
  const tool = registrations.get("doubao_delegate");
  const signal = new AbortController().signal;
  const result = await tool.execute({ prompt: "  长方形长 17 厘米、宽 9 厘米，求面积与周长，带单位。  " }, { signal });
  assert.equal(result.ok, true);
  assert.equal(result.outcome, "completed");
  assert.equal(result.provider, "doubao");
  assert.equal(result.text, answer.text);
  assert.equal(result.model, answer.model);
  assert.equal(result.elapsedMs, answer.elapsedMs);
  assert.equal(result.archive.ok, true);
  assert.match(result.archive.result, /result\.md$/);
  assert.equal(observed.receivedSettings, settings);
  assert.equal(observed.options.signal.aborted, false);
  assert.match(observed.prompt, /^你正在作为 DSH 主智能体调用的豆包子智能体/);
  assert.match(observed.prompt, /应当使用豆包桌面端当前可用的本地电脑、终端、文件、浏览器、搜索、技能、插件/);
  assert.match(observed.prompt, /不要只给思路、提纲、代码草稿/);
  assert.match(observed.prompt, /不要编造文件、命令输出或测试结果/);
  assert.match(observed.prompt, /还差什么/);
  assert.ok(observed.prompt.endsWith("任务：\n长方形长 17 厘米、宽 9 厘米，求面积与周长，带单位。"));
  assert.doesNotMatch(observed.prompt, /^ {2}长方形/m);
  const rendered = tool.output.render({}, result)[0].text;
  assert.ok(rendered.startsWith(`${answer.text}\n\n—— 豆包子智能体 · ${answer.model} · ${answer.elapsedMs} ms\n`));
  assert.match(rendered, /主智能体侧留存：.*result\.md/);
  assert.match(rendered, /成果总览：/);
});

test("豆包不可用时返回 fallback_required，渲染明确要求主智能体直接接手", async (t) => {
  const failure = { ok: false, outcome: "fallback_required", provider: "doubao", reason: "ui_timeout", stage: "reply", message: "等待回复超时" };
  const { registrations } = mount(t, {
    loadSettings: () => DEFAULTS,
    createDriver: () => ({ async delegate() { return failure; } }),
  });
  const tool = registrations.get("doubao_delegate");
  const result = await tool.execute({ prompt: "测试任务" }, { signal: new AbortController().signal });
  assert.equal(result.ok, failure.ok);
  assert.equal(result.outcome, failure.outcome);
  assert.equal(result.reason, failure.reason);
  assert.equal(result.stage, failure.stage);
  assert.equal(result.archive.ok, true);
  assert.equal(result.archive.status, "fallback_required");
  assert.equal(result.archive.result, null);
  const text = tool.output.render({}, result)[0].text;
  assert.match(text, /fallback_required/);
  assert.match(text, /ui_timeout/);
  assert.match(text, /主智能体必须直接接手/);
  assert.match(text, /主智能体侧留存：.*task\.md/);
});

test("空白任务和已取消调用不触碰桌面端", async (t) => {
  let calls = 0;
  const { registrations } = mount(t, {
    loadSettings: () => DEFAULTS,
    createDriver: () => ({ async delegate() { calls += 1; throw new Error("must not be called"); } }),
  });
  const tool = registrations.get("doubao_delegate");
  const blank = await tool.execute({ prompt: "  \n\t" }, { signal: new AbortController().signal });
  assert.equal(blank.ok, false);
  assert.equal(blank.outcome, "fallback_required");
  assert.equal(blank.reason, "invalid_prompt");
  assert.equal(blank.stage, "validate");
  const controller = new AbortController();
  controller.abort();
  const cancelled = await tool.execute({ prompt: "不应发送" }, { signal: controller.signal });
  assert.equal(cancelled.reason, "cancelled");
  assert.equal(cancelled.outcome, "fallback_required");
  assert.equal(calls, 0);
});

test("同一次运行的委派串行执行，不并发操作豆包桌面窗口", async (t) => {
  let running = 0;
  let maxRunning = 0;
  const calls = [];
  const { registrations } = mount(t, {
    loadSettings: () => DEFAULTS,
    createDriver: () => ({
      async delegate(prompt) {
        calls.push(prompt);
        running += 1;
        maxRunning = Math.max(maxRunning, running);
        await tick(30);
        running -= 1;
        return { ok: true, outcome: "completed", text: `完成-${calls.length}`, model: "stub", elapsedMs: 30 };
      },
    }),
  });
  const tool = registrations.get("doubao_delegate");
  const signal = new AbortController().signal;
  const results = await Promise.all([tool.execute({ prompt: "任务甲" }, { signal }), tool.execute({ prompt: "任务乙" }, { signal })]);
  assert.equal(maxRunning, 1);
  assert.equal(calls.length, 2);
  assert.match(calls[0], /任务甲/);
  assert.match(calls[1], /任务乙/);
  assert.deepEqual(results.map((item) => item.text), ["完成-1", "完成-2"]);
});

test("原生停用卸载运行时会终止在途任务、取消排队任务，并拦住旧工具句柄", async (t) => {
  let calls = 0;
  const { registrations, dispose } = mount(t, {
    loadSettings: () => DEFAULTS,
    createDriver: () => ({
      delegate(_prompt, { signal }) {
        calls += 1;
        return new Promise((resolve) => {
          const finish = () => resolve({ ok: false, outcome: "fallback_required", reason: "cancelled", stage: "reply", message: "aborted" });
          if (signal.aborted) finish();
          else signal.addEventListener("abort", finish, { once: true });
        });
      },
    }),
  });
  const tool = registrations.get("doubao_delegate");
  const first = tool.execute({ prompt: "在途任务" }, { signal: new AbortController().signal });
  const second = tool.execute({ prompt: "排队任务" }, { signal: new AbortController().signal });
  await tick();
  dispose();
  assert.equal(registrations.size, 0);
  const results = await Promise.all([first, second]);
  for (const result of results) {
    assert.equal(result.ok, false);
    assert.equal(result.outcome, "fallback_required");
    assert.equal(result.reason, "cancelled");
  }
  assert.equal(calls, 1, "排队任务被取消后不应再发送给豆包");

  const blocked = await tool.execute({ prompt: "停用后的陈旧句柄" }, { signal: new AbortController().signal });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.outcome, "fallback_required");
  assert.equal(blocked.reason, "disabled");
  assert.equal(blocked.stage, "queue");
  assert.equal(calls, 1);
  assert.match(tool.output.render({}, blocked)[0].text, /主智能体必须直接接手/);
});

test("归档故障不截断豆包答复；工具返回同时呈现主侧留存与清理状态", async (t) => {
  const { registrations } = mount(t, {
    loadSettings: () => ({ ...DEFAULTS, archiveDir: path.join(os.tmpdir(), "stub") }),
    createArchive: () => ({ begin() { throw new Error("磁盘只读"); } }),
    createDriver: () => ({
      async delegate() {
        return {
          ok: true, outcome: "completed", provider: "doubao", text: "答复仍应交付", model: "DeepSeek V4.1 Flash 最高", elapsedMs: 7,
          cleanup: { requested: true, ok: true, status: "deleted", targetUrl: "chrome://doubao-chat/chat/1", finalUrl: "chrome://doubao-chat/chat/2" },
        };
      },
    }),
  });
  const tool = registrations.get("doubao_delegate");
  const result = await tool.execute({ prompt: "测试归档故障隔离" }, { signal: new AbortController().signal });
  assert.equal(result.ok, true);
  assert.equal(result.text, "答复仍应交付");
  assert.equal(result.archive.ok, false);
  assert.match(result.archive.error, /磁盘只读/);
  const rendered = tool.output.render({}, result)[0].text;
  assert.match(rendered, /答复仍应交付/);
  assert.match(rendered, /主智能体侧归档未完成：磁盘只读/);
  assert.match(rendered, /豆包中本次新建的指派对话：已自动清理/);
  const kept = tool.output.render({}, { ...result, cleanup: { requested: false, status: "kept_existing" } })[0].text;
  assert.match(kept, /沿用并保留原会话/);
  const cleanupFailed = tool.output.render({}, { ...result, cleanup: { requested: true, ok: false, status: "failed", message: "菜单未出现" } })[0].text;
  assert.match(cleanupFailed, /自动清理未完成：菜单未出现/);
  assert.match(cleanupFailed, /豆包答复与主侧留存不受影响/);
});
