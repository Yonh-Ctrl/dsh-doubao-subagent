import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const EFFORTS = Object.freeze(["低", "中", "高", "极高", "最高"]);

export const DEFAULTS = Object.freeze({
  port: 9333,
  exe: "",
  model: "DeepSeek V4.1 Flash",
  effort: "最高",
  newSession: true,
  cleanupRemote: true,
  archiveDir: "",
  autoLaunch: true,
  startupTimeoutMs: 45000,
  responseTimeoutMs: 1800000,
  pollMs: 450,
  configureTimeoutMs: 18000,
  cleanupTimeoutMs: 12000,
});

/** The state lives with the operator's DSH profile, never inside the plugin checkout. */
export function statePath(env = process.env) {
  return env.DSH_DOUBAO_STATE || path.join(env.DSH_HOME || path.join(os.homedir(), ".dsh"), "doubao-subagent.json");
}

export function defaultArchiveDir(env = process.env) {
  return path.join(env.DSH_HOME || path.join(os.homedir(), ".dsh"), "doubao-subagent", "artifacts");
}

function clampInt(value, fallback, min, max) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

function normalize(input, env = process.env) {
  const value = { ...DEFAULTS, ...input };
  return {
    port: clampInt(value.port, DEFAULTS.port, 1024, 65535),
    exe: typeof value.exe === "string" && value.exe.trim() ? value.exe.trim() : DEFAULTS.exe,
    model: typeof value.model === "string" && value.model.trim() ? value.model.trim() : DEFAULTS.model,
    effort: EFFORTS.includes(value.effort) ? value.effort : DEFAULTS.effort,
    newSession: value.newSession !== false,
    cleanupRemote: value.cleanupRemote !== false,
    archiveDir: typeof value.archiveDir === "string" && value.archiveDir.trim() ? path.resolve(value.archiveDir.trim()) : defaultArchiveDir(env),
    autoLaunch: value.autoLaunch !== false,
    startupTimeoutMs: clampInt(value.startupTimeoutMs, DEFAULTS.startupTimeoutMs, 2000, 180000),
    responseTimeoutMs: clampInt(value.responseTimeoutMs, DEFAULTS.responseTimeoutMs, 5000, 3600000),
    pollMs: clampInt(value.pollMs, DEFAULTS.pollMs, 150, 3000),
    configureTimeoutMs: clampInt(value.configureTimeoutMs, DEFAULTS.configureTimeoutMs, 3000, 60000),
    cleanupTimeoutMs: clampInt(value.cleanupTimeoutMs, DEFAULTS.cleanupTimeoutMs, 2000, 60000),
  };
}

export function readSettings(env = process.env) {
  let saved = {};
  try {
    saved = JSON.parse(fs.readFileSync(statePath(env), "utf8"));
    if (!saved || typeof saved !== "object" || Array.isArray(saved)) saved = {};
  } catch {
    // Missing or damaged state falls back to safe defaults; it is recreated on the next write.
  }
  return normalize(saved, env);
}

export function writeSettings(patch, env = process.env) {
  const next = normalize({ ...readSettings(env), ...patch }, env);
  const target = statePath(env);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  fs.renameSync(temporary, target);
  return next;
}

/** Validate a configuration patch; actions are handled separately from persisted fields. */
export function validatePatch(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) throw new Error("settings 必须是对象");
  const allowed = new Set(["port", "exe", "model", "effort", "newSession", "cleanupRemote", "archiveDir", "autoLaunch", "startupTimeoutMs", "responseTimeoutMs", "pollMs", "configureTimeoutMs", "cleanupTimeoutMs"]);
  const result = {};
  for (const [key, value] of Object.entries(patch)) {
    if (!allowed.has(key)) throw new Error(`不支持修改字段：${key}`);
    if (key === "port") {
      if (!Number.isInteger(value) || value < 1024 || value > 65535) throw new Error("port 必须是 1024–65535 的整数");
      result.port = value;
    } else if (key === "exe" || key === "model" || key === "archiveDir") {
      if (typeof value !== "string" || !value.trim()) throw new Error(`${key} 必须是非空字符串`);
      result[key] = key === "archiveDir" ? path.resolve(value.trim()) : value.trim();
    } else if (key === "effort") {
      if (!EFFORTS.includes(value)) throw new Error(`effort 必须是：${EFFORTS.join("、")}`);
      result.effort = value;
    } else if (key === "newSession" || key === "autoLaunch" || key === "cleanupRemote") {
      if (typeof value !== "boolean") throw new Error(`${key} 必须是布尔值`);
      result[key] = value;
    } else {
      const bounds = { startupTimeoutMs: [2000, 180000], responseTimeoutMs: [5000, 3600000], pollMs: [150, 3000], configureTimeoutMs: [3000, 60000], cleanupTimeoutMs: [2000, 60000] }[key];
      if (!Number.isInteger(value) || value < bounds[0] || value > bounds[1]) throw new Error(`${key} 必须是 ${bounds[0]}–${bounds[1]} 的整数`);
      result[key] = value;
    }
  }
  if (Object.keys(result).length === 0) throw new Error("settings 没有可修改的字段");
  return result;
}

export function publicSettings(settings, env = process.env) {
  return {
    port: settings.port,
    exe: settings.exe,
    exeExists: fs.existsSync(settings.exe),
    model: settings.model,
    effort: settings.effort,
    newSession: settings.newSession,
    cleanupRemote: settings.cleanupRemote,
    archiveDir: settings.archiveDir,
    autoLaunch: settings.autoLaunch,
    startupTimeoutMs: settings.startupTimeoutMs,
    responseTimeoutMs: settings.responseTimeoutMs,
    pollMs: settings.pollMs,
    configureTimeoutMs: settings.configureTimeoutMs,
    cleanupTimeoutMs: settings.cleanupTimeoutMs,
    stateFile: statePath(env),
  };
}
