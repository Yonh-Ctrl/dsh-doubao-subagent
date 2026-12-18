import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { apply } from "../index.js";
import { AssignmentArchive } from "../src/archive.mjs";
import { DEFAULTS } from "../src/settings.mjs";

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-doubao-archive-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const success = {
  ok: true,
  outcome: "completed",
  provider: "doubao",
  model: "DeepSeek V4.1 Flash 最高",
  requestedModel: "DeepSeek V4.1 Flash 最高",
  effort: "最高",
  text: "第一行答复\n\n第二段答复",
  elapsedMs: 4321,
  session: { new: true, url: "chrome://doubao-chat/chat/101", title: "新对话 - 豆包" },
  cleanup: { requested: true, ok: true, status: "deleted", targetUrl: "chrome://doubao-chat/chat/101", finalUrl: "chrome://doubao-chat/chat/102", elapsedMs: 777 },
};

test("成功指派：原文、完整答复、元数据、索引和总览全部落到主侧归档目录", (t) => {
  const root = tempDir(t);
  const archive = new AssignmentArchive({ archiveDir: root });
  const prompt = "把这段说明改写为三点，保留数字 17 与 9。\n不要遗漏约束。";
  const entry = archive.begin({ prompt, now: new Date("2026-12-18T15:16:17.123Z") });
  assert.equal(entry.dirName.startsWith("20261218-"), true);
  assert.deepEqual(fs.readdirSync(entry.dir), ["task.md"]);
  assert.equal(fs.readFileSync(entry.taskPath, "utf8"), `${prompt}\n`);
  const info = archive.finish(entry, success);
  assert.equal(info.ok, true);
  assert.equal(info.status, "completed");
  assert.equal(info.result, path.join(entry.dir, "result.md"));
  assert.equal(fs.readFileSync(info.result, "utf8"), `${success.text}\n`);
  assert.equal(fs.readFileSync(info.task, "utf8"), `${prompt}\n`);
  const meta = JSON.parse(fs.readFileSync(info.meta, "utf8"));
  assert.equal(meta.id, entry.id);
  assert.equal(meta.outcome, "completed");
  assert.equal(meta.ok, true);
  assert.equal(meta.model, success.model);
  assert.equal(meta.elapsedMs, 4321);
  assert.equal(meta.promptChars, prompt.length);
  assert.equal(meta.resultChars, success.text.length);
  assert.equal(meta.cleanup.status, "deleted");
  assert.equal(meta.cleanup.finalUrl, "chrome://doubao-chat/chat/102");
  assert.equal(meta.session.url, "chrome://doubao-chat/chat/101");
  assert.equal(meta.files.result, "result.md");
  assert.deepEqual(archive.records(), [meta]);
  assert.match(fs.readFileSync(info.overview, "utf8"), /共记录 1 次指派：豆包完成 1 次，主智能体接手 0 次/);
  assert.match(fs.readFileSync(info.overview, "utf8"), new RegExp(`${entry.dirName}/result\\.md`));
});

test("失败指派也留痕但不伪造结果；损坏索引行不遮蔽其他成果", (t) => {
  const root = tempDir(t);
  const archive = new AssignmentArchive({ archiveDir: root });
  const first = archive.finish(archive.begin({ prompt: "成功任务含竖线 | 与换行\n第二行" }), success);
  const fallback = {
    ok: false, outcome: "fallback_required", provider: "doubao", reason: "timeout", stage: "await_reply",
    message: "等待豆包完整答复超时", elapsedMs: 300000, cleanup: { requested: true, ok: false, status: "failed", message: "菜单未出现" },
  };
  const second = archive.finish(archive.begin({ prompt: "失败任务" }), fallback);
  assert.equal(second.status, "fallback_required");
  assert.equal(second.result, null);
  assert.equal(fs.existsSync(path.join(second.dir, "result.md")), false);
  const meta = JSON.parse(fs.readFileSync(second.meta, "utf8"));
  assert.equal(meta.ok, false);
  assert.equal(meta.reason, "timeout");
  assert.equal(meta.stage, "await_reply");
  assert.equal(meta.cleanup.ok, false);
  fs.appendFileSync(path.join(root, "index.jsonl"), "{interrupted\n", "utf8");
  const third = archive.finish(archive.begin({ prompt: "第三项" }), { ...success, text: "第三答复" });
  assert.equal(third.ok, true);
  assert.equal(archive.records().length, 3);
  const overview = fs.readFileSync(third.overview, "utf8");
  assert.match(overview, /共记录 3 次指派：豆包完成 2 次，主智能体接手 1 次/);
  assert.match(overview, /主智能体接手（timeout）/);
  assert.match(overview, /无豆包正文/);
  assert.match(overview, /成功任务含竖线 \\\| 与换行 第二行/);
  assert.equal(fs.existsSync(first.result), true);
});

test("归档校验路径与输入，不让空目录静默丢失成果", (t) => {
  const root = tempDir(t);
  assert.throws(() => new AssignmentArchive({ archiveDir: " " }), /archiveDir/);
  const archive = new AssignmentArchive({ archiveDir: root });
  assert.throws(() => archive.begin({ prompt: 42 }), TypeError);
  assert.throws(() => archive.begin({ prompt: "x", now: new Date("invalid") }), /时间无效/);
  assert.deepEqual(archive.records(), []);
});

test("插件集成：实际归档器在成功与回退两条路径上都交付留存记录", async (t) => {
  const root = tempDir(t);
  const registrations = new Map();
  let disposeEffect;
  const ctx = {
    tools: { register(definition) { registrations.set(definition.name, definition); return () => registrations.delete(definition.name); } },
    effect(setup) { disposeEffect = setup(); return disposeEffect; },
  };
  const settings = { ...DEFAULTS, archiveDir: root };
  let invocation = 0;
  apply(ctx, {
    loadSettings: () => settings,
    createArchive: (received) => new AssignmentArchive(received),
    createDriver: () => ({
      async delegate(prompt) {
        invocation += 1;
        assert.match(prompt, /^你正在作为 DSH 主智能体调用的豆包子智能体/);
        if (invocation === 1) return { ...success, text: "豆包的完整交付" };
        return { ok: false, outcome: "fallback_required", provider: "doubao", reason: "ui_timeout", stage: "reply", message: "回复超时", elapsedMs: 10 };
      },
    }),
  });
  t.after(() => disposeEffect?.());
  const tool = registrations.get("doubao_delegate");
  const ok = await tool.execute({ prompt: "原始任务甲" }, { signal: new AbortController().signal });
  const failed = await tool.execute({ prompt: "原始任务乙" }, { signal: new AbortController().signal });
  assert.equal(ok.ok, true);
  assert.equal(ok.archive.ok, true);
  assert.equal(fs.readFileSync(ok.archive.task, "utf8"), "原始任务甲\n");
  assert.equal(fs.readFileSync(ok.archive.result, "utf8"), "豆包的完整交付\n");
  assert.equal(failed.archive.ok, true);
  assert.equal(failed.archive.status, "fallback_required");
  assert.equal(failed.archive.result, null);
  assert.equal(fs.readFileSync(failed.archive.task, "utf8"), "原始任务乙\n");
  const overview = fs.readFileSync(ok.archive.overview, "utf8");
  assert.match(overview, /共记录 2 次指派：豆包完成 1 次，主智能体接手 1 次/);
  const rendered = tool.output.render({}, ok)[0].text;
  assert.match(rendered, /豆包的完整交付/);
  assert.match(rendered, /豆包中本次新建的指派对话：已自动清理/);
  assert.match(rendered, new RegExp(ok.archive.result.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});
