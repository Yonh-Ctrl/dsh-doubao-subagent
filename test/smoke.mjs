import assert from "node:assert/strict";
import { apply, name, inject, ROUTING_GUIDANCE } from "../index.js";

const regs = new Map();
const effects = [];
const ctx = {
  tools: {
    register(definition) {
      if (regs.has(definition.name)) throw new Error(`duplicate ${definition.name}`);
      regs.set(definition.name, definition);
      return () => regs.delete(definition.name);
    },
  },
  effect(setup) {
    const dispose = setup();
    effects.push(dispose);
    return dispose;
  },
};
apply(ctx);
assert.deepEqual([...regs.keys()], ["doubao_delegate"]);
const tool = regs.get("doubao_delegate");
assert.equal(typeof tool.execute, "function");
assert.equal(tool.host, "independent");
// Host deadline exceeds the 30-minute reply window so timeout cleanup can finish and return fallback metadata.
assert.equal(tool.timeoutMs, 40 * 60 * 1000);
assert.equal(tool.guidance.order, "TOOL_SUBAGENT");
assert.equal(tool.guidance.text, ROUTING_GUIDANCE);
assert.deepEqual(tool.parameters.required, ["prompt"]);
const preview = tool.output.render({}, { ok: false, outcome: "fallback_required", reason: "cdp_unavailable", stage: "connect", message: "冒烟检查，不调用桌面端" })[0].text;
assert.match(preview, /主智能体必须直接接手/);
console.log(JSON.stringify({ name, inject, registered: [...regs.keys()], host: tool.host, timeoutMs: tool.timeoutMs, guidance: tool.guidance.order, render: preview }, null, 2));
for (const dispose of effects.reverse()) if (typeof dispose === "function") dispose();
assert.deepEqual([...regs.keys()], []);
console.log("SMOKE_OK");
