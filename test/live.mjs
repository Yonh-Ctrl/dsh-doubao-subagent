import assert from "node:assert/strict";
import fs from "node:fs";
import { apply, name } from "../index.js";

/**
 * Live acceptance test. It intentionally sends two tiny idempotent prompts to
 * the real local Doubao desktop window, then simulates the native plugin host
 * unmounting and remounting the bundle. Run with: npm run test:live
 */
function mount() {
  const registrations = new Map();
  let disposeEffect;
  const ctx = {
    tools: {
      register(definition) {
        if (registrations.has(definition.name)) throw new Error(`duplicate tool ${definition.name}`);
        registrations.set(definition.name, definition);
        return () => registrations.delete(definition.name);
      },
    },
    effect(setup) {
      disposeEffect = setup();
      return disposeEffect;
    },
  };
  apply(ctx);
  return {
    registrations,
    dispose() {
      const release = disposeEffect;
      disposeEffect = null;
      release?.();
    },
  };
}

const first = mount();
try {
  assert.deepEqual([...first.registrations.keys()], ["doubao_delegate"], `expected only delegate tool, got ${[...first.registrations.keys()].join(",")}`);
  assert.equal(name, "dsh-doubao-subagent");
  const original = await first.registrations.get("doubao_delegate").execute(
    { prompt: "只回复下面这串字符，不要解释、不要加标点：DBG-51729" },
    { signal: new AbortController().signal },
  );
  console.log("FIRST", JSON.stringify(original));
  assert.equal(original.ok, true, JSON.stringify(original));
  assert.equal(original.outcome, "completed");
  assert.equal(original.provider, "doubao");
  assert.match(original.text, /DBG-51729/);
  assert.match(original.model, /DeepSeek V4\.1 Flash/);
  assert.match(original.model, /最高/);
  assert.equal(original.cleanup.ok, true, JSON.stringify(original.cleanup));
  assert.equal(original.cleanup.status, "deleted");
  assert.notEqual(original.cleanup.finalUrl, original.cleanup.targetUrl);
  assert.equal(original.archive.ok, true, JSON.stringify(original.archive));
  assert.equal(fs.readFileSync(original.archive.result, "utf8").trim(), original.text.trim());
  assert.match(fs.readFileSync(original.archive.task, "utf8"), /DBG-51729/);

  const stale = first.registrations.get("doubao_delegate");
  first.dispose();
  assert.equal(first.registrations.size, 0, "native unmount must remove the registered tool");
  const blocked = await stale.execute({ prompt: "不应该被发送：DBG-00000" }, { signal: new AbortController().signal });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.outcome, "fallback_required");
  assert.equal(blocked.reason, "disabled");
  console.log("AFTER_DISABLE", JSON.stringify({ tools: [...first.registrations.keys()], stale: blocked.reason }));
} finally {
  first.dispose();
}

// A fresh mount is what DSH performs when the user turns the plugin back on.
const second = mount();
try {
  assert.deepEqual([...second.registrations.keys()], ["doubao_delegate"]);
  const again = await second.registrations.get("doubao_delegate").execute(
    { prompt: "这次只回复两个汉字：收到。不要输出其他任何字符。" },
    { signal: new AbortController().signal },
  );
  console.log("RE_ENABLED", JSON.stringify(again));
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.equal(again.outcome, "completed");
  assert.match(again.text, /收到/);
  assert.equal(again.cleanup.ok, true, JSON.stringify(again.cleanup));
  assert.equal(again.cleanup.status, "deleted");
  assert.equal(fs.readFileSync(again.archive.result, "utf8").trim(), again.text.trim());
  const overview = fs.readFileSync(again.archive.overview, "utf8");
  assert.match(overview, /豆包已完成/);
} finally {
  second.dispose();
}
console.log("LIVE_OK");
