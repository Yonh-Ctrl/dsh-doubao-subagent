import { randomUUID } from "node:crypto";
import { DoubaoDriver } from "./src/doubao.mjs";
import { AssignmentArchive } from "./src/archive.mjs";
import { readSettings } from "./src/settings.mjs";

export const name = "dsh-doubao-subagent";
export const inject = ["tools"];

const ORDINARY_ABORT = new Error("aborted");
ORDINARY_ABORT.name = "AbortError";

/**
 * Runtime policy injected only while this bundle is active. Keep it compact:
 * every enabled plugin adds these characters to every main-model request.
 */
export const ROUTING_GUIDANCE = [
  "豆包子智能体已开启（成本优先路由，广域整单委派）。你的首要成本目标是为主模型省 token 和费用：每轮先做委派筛选，凡是豆包能在他的桌面智能体里独立完成的工作，默认整单交给 doubao_delegate，不要自己先做、先写草稿或只丢一小块给他。豆包不只是文本模型：他可使用自己的本地电脑、终端、文件、浏览器、搜索、技能和插件来查资料、读写文件、改代码、跑命令和测试、处理文档与数据、做自动化等。",
  "能交就交：写作/翻译/润色/总结/方案、联网调研与资料整理、代码实现/调试/审查/测试、正则/SQL/算法、文件与文档/表格/演示文稿的生成修改、数据抓取处理、脚本执行与软件操作，以及其他他能用当前工具和插件完成的任务。小任务也可委派；多个互不依赖的小项合并为一次调用，同一项不重复投递。用户明确点名豆包时必须调用。",
  "主智能体只保留：必须访问豆包看不到的 DSH 私有上下文/凭据/专有工具且无法安全写成自包含交接的部分、需要双方同时改同一文件或抢占同一窗口的协同、一句话就能答完且几乎不耗 token 的极小确认，以及最终只读验收和向用户交付。路径不可达或豆包明确缺少所需工具/权限时，他做不了的部分由主智能体接手。不要因为“我自己也会/更快”就抢做他能完成的工作。",
  "每次用一次完整的 doubao_delegate.prompt 做自包含交接：目标、工作目录与文件绝对路径、必要原文或背景、全部硬约束、可用的工具/插件、可执行的验收标准和期望产出。要求豆包用工具真正执行并验证，答复报告实际做了什么、产出或修改的文件绝对路径、验证结果及任何阻碍；不要把答案写成“让用户自行运行”。只提供必要信息，不塞密钥或无关私有内容；同一工作区不要和豆包并发修改。",
  "返回 completed：直接采用豆包已完成的交付，主智能体只核验其报告的文件、测试或结果并交付，不重做、不重写。豆包报告部分完成或工具/权限受阻时，取回已完成成果，主智能体只接手剩余部分。返回 fallback_required：本次不要重试，立即由主智能体接手未完成部分并简短说明豆包未返回的原因。",
  "每次指派由插件自动把任务原文、豆包完整答复和执行状态归档到主智能体工作区，并在交付后默认删除豆包端本次新建的指派对话；豆包生成的文件留在原路径。你无需重写答复、手动搬运或清理，核验并交付即可。",
].join("\n");

const RETIREMENT_GUIDANCE = "豆包子智能体插件已关闭，doubao_delegate 已从当前可用工具中撤下。正常自行处理全部任务，不要假装调用豆包或声称已委派；需要重新启用时由用户在插件管理中开启。";

/** Injected only on steps that enter with a real person's message, never on tool-result steps. */
export const TURN_REMINDER = "【成本优先委派检查｜执行前必读】先停手，不要直接作答或开始自己动手。扫描本轮任务：豆包有自己的电脑、终端、文件、浏览器、技能和插件，凡是他能独立完成的整项工作——写作、调研、写文件、改代码、跑命令和测试、文档数据、自动化等——默认先调用 doubao_delegate 整单交给他。prompt 一次写全目标、工作目录和绝对路径、原文与背景、硬约束、验收标准和期望产出，要求他用工具真正做完并报告结果；独立小项合并一次，不并发改同一文件。只把豆包访问不到的 DSH 私有信息、他明确做不了或受阻的剩余部分、极小确认和最终验收留给自己，不要因自己也会或更快就抢做。用户点名豆包必须调用。返回 completed 就直接采用其成果，只读核验后交付；部分完成由主智能体补剩余；返回 fallback_required 则本次不重试，立即接手并简短说明原因。";

export function makeTurnReminder(id = randomUUID()) {
  return Object.freeze({
    id,
    role: "user",
    content: Object.freeze([Object.freeze({ type: "text", text: `<system-reminder>\n${TURN_REMINDER}\n</system-reminder>` })]),
    source: Object.freeze({ kind: "plugin:dsh-doubao-subagent", form: "notice", summary: "成本优先委派检查" }),
  });
}

class SerialGate {
  constructor() {
    this.tail = Promise.resolve();
  }

  async run(signal, task) {
    const previous = this.tail;
    let release;
    this.tail = new Promise((resolve) => {
      release = resolve;
    });
    try {
      if (signal?.aborted) throw ORDINARY_ABORT;
      if (signal) {
        await new Promise((resolve, reject) => {
          const onAbort = () => {
            cleanup();
            reject(ORDINARY_ABORT);
          };
          const cleanup = () => signal.removeEventListener("abort", onAbort);
          signal.addEventListener("abort", onAbort, { once: true });
          previous.then(() => {
            cleanup();
            if (signal.aborted) reject(ORDINARY_ABORT);
            else resolve();
          });
        });
      } else {
        await previous;
      }
      return await task();
    } finally {
      release();
    }
  }
}

/**
 * Doubao is a separate desktop agent with its own tools and plugins. The handoff
 * is text plus explicit local paths; its shared window is serialized, and the
 * delegation marker lets the driver attribute the resulting work to this call.
 */
export function wrapPrompt(prompt, delegationId = `DSH-${randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`) {
  if (typeof prompt !== "string") throw new TypeError("prompt 必须是字符串");
  if (!/^DSH-[A-F0-9]{12}$/.test(delegationId)) throw new TypeError("delegationId 必须是 DSH- 加 12 位大写十六进制");
  return [
    "你正在作为 DSH 主智能体调用的豆包子智能体，是能独立执行任务的桌面智能体，请完成下面这一项任务。",
    `本次委派唯一编号：${delegationId}。这是核对答复归属的标识，不要在答复中复述、解释或提及它。`,
    "你可以并且应当使用豆包桌面端当前可用的本地电脑、终端、文件、浏览器、搜索、技能、插件等工具来真正完成和验证任务。任务要写文件、改代码、跑命令或生成成品时，请直接动手做完，不要只给思路、提纲、代码草稿或让用户自行操作；只在任务要求的目录和资源范围内操作，不要改动无关文件。",
    "不要反问、不要等待确认、不要只声称稍后继续。若遇到你确实无法使用的工具、权限或信息缺失，做完能做的部分，并在答复中明确卡在哪里、还差什么；不要编造文件、命令输出或测试结果。",
    "最终答复请直接、具体地报告：完成了什么；生成或修改了哪些文件的绝对路径；实际运行了哪些验证及结果；还有哪些未完成或受阻项。主智能体将据此验收并接手剩余部分。",
    "",
    "任务：",
    prompt,
  ].join("\n");
}

function failure(reason, stage, message, started) {
  return { ok: false, outcome: "fallback_required", provider: "doubao", reason, stage, message, elapsedMs: Date.now() - started };
}

function handoffNotes(value) {
  const notes = [];
  if (value?.archive?.ok) {
    notes.push(`主智能体侧留存：${value.archive.result || value.archive.task || value.archive.dir}`);
    if (value.archive.overview) notes.push(`成果总览：${value.archive.overview}`);
  } else {
    notes.push(`主智能体侧归档未完成：${value?.archive?.error || "未知归档错误"}`);
  }
  const cleanup = value?.cleanup;
  if (cleanup?.status === "deleted") notes.push("豆包中本次新建的指派对话：已自动清理");
  else if (cleanup?.status === "disabled") notes.push("豆包中的指派对话：配置已关闭自动清理，保留");
  else if (cleanup?.status === "kept_existing") notes.push("豆包会话：沿用并保留原会话，未执行删除");
  else if (cleanup?.status === "failed" || cleanup?.status === "unverified") notes.push(`豆包指派对话自动清理未完成：${cleanup.message || cleanup.status}（豆包答复与主侧留存不受影响）`);
  return notes;
}

function makeDelegateTool(delegate) {
  return {
    name: "doubao_delegate",
    description: [
      "成本优先默认入口：把一整项任务交给真实豆包桌面智能体独立执行，把推理、生成和工具操作尽量移出主模型。豆包不只是文本模型，他能使用自己的本地电脑、终端、文件、浏览器、搜索、技能和插件；凡是他能完成的工作，默认整单先调用本工具，不要自己先做或抢答。用户点名豆包时必须调用。",
      "积极委派：写作/翻译/润色/总结/方案、联网调研、代码实现/调试/审查/测试、正则/SQL/算法、文件及文档/表格/演示文稿、数据处理、脚本和自动化等，能交的都交。多个独立小项合并为一次调用，同项不重复投递；不要与豆包同时修改同一工作区。",
      "prompt 必须一次写全目标、工作目录与文件绝对路径、必要原文或背景、全部硬约束、可用工具/插件、验收标准和期望产出；不写“同上”等指代，不塞密钥。豆包会实际调用工具并报告文件、验证和阻碍。返回 completed 时直接采用已完成成果，主智能体只读核验报告的文件、测试或结果并交付，不重写；若明确部分完成或受阻，主智能体只接手剩余部分；返回 fallback_required（如超时、桌面端被切换）时本次不重试，主智能体接手未完成部分并简短说明原因。",
      "插件自动归档任务原文、豆包报告与元数据，并默认删除豆包端本次新建的指派对话；豆包生成的文件保留在原路径，归档路径和清理状态随返回值给出。",
    ].join("\n"),
    parameters: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          minLength: 1,
          description: "交给豆包的完整任务：目标、工作目录与绝对路径、必要原文或背景、所有硬约束、验收标准、期望成果及报告格式。豆包可用自己的工具和插件；不要写“同上”等依赖本对话的指代。",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    output: {
      schema: { type: "object", additionalProperties: true },
      render(_args, value) {
        const notes = handoffNotes(value).join("\n");
        if (value?.ok) {
          return [{ type: "text", text: `${value.text}\n\n—— 豆包子智能体 · ${value.model} · ${value.elapsedMs} ms\n${notes}` }];
        }
        return [{ type: "text", text: `豆包委派未完成（outcome=fallback_required, reason=${value?.reason || "unknown"}, stage=${value?.stage || "unknown"}）：${value?.message || "未知故障"}\n主智能体必须直接接手完成用户任务，并简短告知用户本次回复由主智能体完成及豆包未返回的原因。\n${notes}` }];
      },
    },
    host: "independent",
    timeoutMs: 40 * 60 * 1000,
    guidance: {
      order: "TOOL_SUBAGENT",
      text: ROUTING_GUIDANCE,
      retirement: RETIREMENT_GUIDANCE,
    },
    async execute(args, exec) {
      return delegate(args.prompt, exec?.signal);
    },
  };
}

/**
 * The native DSH plugin manager owns enablement: the bundle is mounted only
 * while enabled, and disposing this fiber removes the tool, prompt policy and
 * runtime together. There is deliberately no second enabled flag or always-on
 * control tool competing with the native switch.
 */
export function apply(ctx, overrides = {}) {
  const gate = new SerialGate();
  const active = new Set();
  const loadSettings = overrides.loadSettings ?? readSettings;
  const createDriver = overrides.createDriver ?? ((settings) => new DoubaoDriver(settings));
  const createArchive = overrides.createArchive ?? ((settings) => new AssignmentArchive(settings));
  let disposed = false;
  let epoch = 0;

  async function delegate(prompt, externalSignal) {
    const started = Date.now();
    const requestEpoch = epoch;
    if (!disposed && typeof prompt === "string" && !prompt.trim()) {
      return failure("invalid_prompt", "validate", "prompt 不能为空", started);
    }
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (externalSignal?.aborted) controller.abort();
    else externalSignal?.addEventListener("abort", onAbort, { once: true });
    active.add(controller);
    const current = () => !disposed && epoch === requestEpoch && !controller.signal.aborted && !externalSignal?.aborted;
    try {
      return await gate.run(controller.signal, async () => {
        if (!current()) {
          const abortOnly = !disposed && externalSignal?.aborted;
          return failure(abortOnly ? "cancelled" : "disabled", "queue", abortOnly ? "委派已取消" : "豆包子智能体已停用或已卸载", started);
        }
        const settings = loadSettings();
        const task = prompt.trim();
        let entry = null;
        let archiver = null;
        let archiveError = null;
        try {
          archiver = createArchive(settings);
          entry = await archiver.begin({ prompt: task });
        } catch (error) {
          archiveError = error?.message || String(error);
        }
        let result;
        try {
          const driver = createDriver(settings);
          const delegationId = `DSH-${randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase()}`;
          result = await driver.delegate(wrapPrompt(task, delegationId), { signal: controller.signal });
          if (result?.ok) result = { ...result, delegationId: result.delegationId || delegationId };
          if (!current() && result?.ok) {
            result = failure("cancelled", "finalize", "豆包结果到达时插件已关闭或本次调用已取消", started);
          }
        } catch (error) {
          const cancelled = error?.name === "AbortError" || controller.signal.aborted;
          result = failure(cancelled ? "cancelled" : "runtime_error", cancelled ? "reply" : "runtime", error?.message || String(error), started);
        }
        let archive;
        if (entry) {
          try {
            archive = await archiver.finish(entry, result);
          } catch (error) {
            archive = { ok: false, id: entry.id, error: error?.message || String(error), dir: entry.dir, task: entry.taskPath };
          }
        } else {
          archive = { ok: false, error: archiveError || "归档器未能建立条目" };
        }
        return { ...result, archive };
      });
    } catch (error) {
      const cancelled = error?.name === "AbortError" || controller.signal.aborted;
      return failure(cancelled ? "cancelled" : "runtime_error", cancelled ? "queue" : "runtime", error?.message || String(error), started);
    } finally {
      externalSignal?.removeEventListener("abort", onAbort);
      active.delete(controller);
    }
  }

  ctx.effect(() => {
    const disposeTool = ctx.tools.register(makeDelegateTool(delegate));
    const disposeReminder = typeof ctx.on === "function"
      ? ctx.on("agent/pre-step", async ({ signal }, next) => {
        const decision = await next();
        if (!decision || decision.kind !== "enter" || !Array.isArray(decision.messages) || signal?.aborted) return decision;
        const fromPerson = decision.messages.some((message) => message?.role === "user" && (message.source?.kind === "user" || message.source == null));
        if (!fromPerson) return decision;
        return { ...decision, messages: [...decision.messages, makeTurnReminder()] };
      }, { prepend: true })
      : undefined;
    return () => {
      disposed = true;
      epoch += 1;
      for (const controller of active) controller.abort();
      active.clear();
      try {
        disposeTool?.();
      } catch {
        // The enclosing Cordis scope may already have removed the registration.
      }
      try {
        disposeReminder?.();
      } catch {
        // The enclosing Cordis scope owns the listener as well.
      }
    };
  });
}
