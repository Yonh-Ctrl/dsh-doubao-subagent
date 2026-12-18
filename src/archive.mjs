import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const pad = (value, width = 2) => String(value).padStart(width, "0");

function localStamp(date) {
  return [
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`,
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`,
  ].join("-");
}

function text(value) {
  return typeof value === "string" ? value : "";
}

function oneLine(value, max = 96) {
  const clean = String(value ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function cell(value) {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function withTrailingNewline(value) {
  return value.endsWith("\n") ? value : `${value}\n`;
}

/**
 * Durable, human-readable handoff collection. Doubao is the disposable worker;
 * its task, full reply, provenance and cleanup result live here after delivery.
 */
export class AssignmentArchive {
  constructor({ archiveDir }) {
    if (typeof archiveDir !== "string" || !archiveDir.trim()) throw new Error("archiveDir 必须是非空路径");
    this.dir = path.resolve(archiveDir);
    this.indexPath = path.join(this.dir, "index.jsonl");
    this.overviewPath = path.join(this.dir, "成果总览.md");
  }

  begin({ prompt, now = new Date() } = {}) {
    if (typeof prompt !== "string") throw new TypeError("归档任务必须是字符串");
    const date = now instanceof Date ? now : new Date(now);
    if (!Number.isFinite(date.getTime())) throw new Error("归档时间无效");
    fs.mkdirSync(this.dir, { recursive: true });
    const id = crypto.randomBytes(4).toString("hex");
    const dirName = `${localStamp(date)}-${id}`;
    const dir = path.join(this.dir, dirName);
    fs.mkdirSync(dir, { recursive: false });
    const taskPath = path.join(dir, "task.md");
    fs.writeFileSync(taskPath, withTrailingNewline(prompt), "utf8");
    return {
      id,
      dirName,
      dir,
      taskPath,
      promptChars: prompt.length,
      startedAt: date.toISOString(),
    };
  }

  finish(entry, result = {}) {
    if (!entry?.id || !entry.dir) throw new Error("缺少归档条目标识");
    const completed = new Date();
    const answer = text(result.text);
    let resultPath = null;
    if (answer.length > 0) {
      resultPath = path.join(entry.dir, "result.md");
      fs.writeFileSync(resultPath, withTrailingNewline(answer), "utf8");
    }
    const record = {
      id: entry.id,
      dirName: entry.dirName,
      startedAt: entry.startedAt,
      completedAt: completed.toISOString(),
      outcome: result.outcome || "unknown",
      ok: Boolean(result.ok),
      provider: result.provider || "doubao",
      reason: result.reason ?? null,
      stage: result.stage ?? null,
      message: result.message ?? null,
      model: result.model ?? null,
      requestedModel: result.requestedModel ?? null,
      effort: result.effort ?? null,
      elapsedMs: Number.isFinite(result.elapsedMs) ? result.elapsedMs : null,
      promptChars: entry.promptChars,
      resultChars: answer.length,
      taskPreview: oneLine(fs.readFileSync(entry.taskPath, "utf8"), 120),
      cleanup: result.cleanup ?? null,
      session: result.session ?? null,
      files: {
        task: path.basename(entry.taskPath),
        result: resultPath ? path.basename(resultPath) : null,
        meta: "meta.json",
      },
    };
    const metaPath = path.join(entry.dir, "meta.json");
    fs.writeFileSync(metaPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
    fs.appendFileSync(this.indexPath, `${JSON.stringify(record)}\n`, "utf8");
    this.#writeOverview();
    return {
      ok: true,
      id: entry.id,
      status: record.outcome,
      dir: entry.dir,
      task: entry.taskPath,
      result: resultPath,
      meta: metaPath,
      overview: this.overviewPath,
      index: this.indexPath,
    };
  }

  records() {
    let raw;
    try {
      raw = fs.readFileSync(this.indexPath, "utf8");
    } catch {
      return [];
    }
    const records = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const record = JSON.parse(line);
        if (record && typeof record === "object" && record.id) records.push(record);
      } catch {
        // One interrupted append must not hide the other delivered results.
      }
    }
    return records;
  }

  #writeOverview() {
    const records = this.records();
    const completed = records.filter((record) => record.ok).length;
    const lines = [
      "# 豆包指派成果总览",
      "",
      `共记录 ${records.length} 次指派：豆包完成 ${completed} 次，主智能体接手 ${records.length - completed} 次。`,
      "",
      "每次指派的原始任务、完整答复与执行信息分别保存在本目录的子文件夹中；豆包端的指派对话在交付后默认删除，这里保留主智能体侧的留存件。",
      "",
      "| 完成时间 | 状态 | 模型 | 任务 | 主智能体侧留存 |",
      "| --- | --- | --- | --- | --- |",
    ];
    for (const record of [...records].reverse()) {
      const stamp = String(record.completedAt || "").replace("T", " ").replace(/\.\d+Z$/, " UTC").replace(/Z$/, " UTC");
      const status = record.ok ? "豆包已完成" : `主智能体接手${record.reason ? `（${record.reason}）` : ""}`;
      const dirName = String(record.dirName || record.id);
      const taskLink = `[任务原文](<${dirName}/task.md>)`;
      const resultLink = record.files?.result ? `[豆包完整答复](<${dirName}/result.md>)` : "无豆包正文";
      lines.push(`| ${cell(stamp)} | ${cell(status)} | ${cell(record.model || "—")} | ${cell(record.taskPreview || "—")} | ${taskLink} · ${resultLink} · [元数据](<${dirName}/meta.json>) |`);
    }
    lines.push("");
    fs.writeFileSync(this.overviewPath, lines.join("\n"), "utf8");
  }
}
