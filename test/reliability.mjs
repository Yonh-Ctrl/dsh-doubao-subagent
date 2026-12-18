import test from "node:test";
import assert from "node:assert/strict";
import { conversationId, inspectDelegatedTurn, isAssignedFromDraft, isDraftConversationId, isDraftUrlHandoff, isFreshConversationUrl } from "../src/doubao.mjs";

const ID = "DSH-0123456789AB";
const OLD_ID = "71000000000000001";
const OTHER_OLD_ID = "71000000000000002";
const NEW_ID = "73000000000000001";
const DRAFT_ID = "local_70000000000000001";
const user = (text) => ({ role: "user", blocks: [{ text }] });
const assistant = (text, streaming = null) => ({ role: "assistant", blocks: [{ text, streaming }] });

test("对话编号兼容桌面端与网页 URL，空白草稿只接受真正的 /chat 路由", () => {
  assert.equal(conversationId(`chrome://doubao-chat/chat/${OLD_ID}`), OLD_ID);
  assert.equal(conversationId(`doubao://doubao-chat/chat/${OLD_ID}?from=x`), OLD_ID);
  assert.equal(conversationId(`https://www.doubao.com/chat/${OLD_ID}`), OLD_ID);
  assert.equal(conversationId("chrome://doubao-chat/"), "");
  assert.equal(conversationId(undefined), "");
  const old = `chrome://doubao-chat/chat/${OLD_ID}`;
  assert.equal(isFreshConversationUrl(old, old), false, "旧会话本身绝不能当作新草稿");
  assert.equal(isFreshConversationUrl("chrome://doubao-chat/chat/", old), true, "桌面端新建后先显示无编号的 /chat 草稿");
  assert.equal(isFreshConversationUrl("doubao://doubao-chat/chat/?from=new", old), true);
  assert.equal(isFreshConversationUrl(`doubao://doubao-chat/chat/${OTHER_OLD_ID}`, old), true);
  assert.equal(isFreshConversationUrl(`chrome://doubao-chat/chat/${OLD_ID}?x=1`, old), false);
  assert.equal(isFreshConversationUrl("chrome://doubao-chat/settings", old), false);
  assert.equal(isFreshConversationUrl("https://www.doubao.com/chat/", old), true);
  assert.equal(isFreshConversationUrl(`chrome://doubao-chat/chat/${DRAFT_ID}`, old), true, "local_ 前缀是桌面端新建草稿的临时编号");
  assert.equal(isFreshConversationUrl(`chrome://doubao-chat/chat/${DRAFT_ID}`, `chrome://doubao-chat/chat/${DRAFT_ID}`), false);
});

test("发送后允许临时草稿编号转成持久编号，但绝不容忍切到别的旧会话", () => {
  assert.equal(isDraftConversationId(""), true);
  assert.equal(isDraftConversationId(DRAFT_ID), true);
  assert.equal(isDraftConversationId("local-2"), true);
  assert.equal(isDraftConversationId(NEW_ID), false);
  assert.equal(isAssignedFromDraft(`chrome://doubao-chat/chat/${DRAFT_ID}`, `chrome://doubao-chat/chat/${NEW_ID}`, OTHER_OLD_ID), true);
  assert.equal(isAssignedFromDraft("chrome://doubao-chat/chat/", `chrome://doubao-chat/chat/${NEW_ID}`, OTHER_OLD_ID), true);
  assert.equal(isAssignedFromDraft(`chrome://doubao-chat/chat/${DRAFT_ID}`, `chrome://doubao-chat/chat/${OTHER_OLD_ID}`, OTHER_OLD_ID), false, "不能把发送前的旧会话当成新会话");
  assert.equal(isAssignedFromDraft(`chrome://doubao-chat/chat/${DRAFT_ID}`, "chrome://doubao-chat/chat/local_other", OTHER_OLD_ID), false, "临时草稿换成另一个临时草稿不算持久会话");
  assert.equal(isAssignedFromDraft(`chrome://doubao-chat/chat/${DRAFT_ID}`, "chrome://doubao-chat/chat/", OTHER_OLD_ID), false);
  assert.equal(isAssignedFromDraft(`chrome://doubao-chat/chat/${OTHER_OLD_ID}`, `chrome://doubao-chat/chat/${NEW_ID}`, OTHER_OLD_ID), false, "旧会话切换新会话不属于新建草稿转正");
  assert.equal(isDraftUrlHandoff("chrome://doubao-chat/chat", `chrome://doubao-chat/chat/${DRAFT_ID}`), true, "首次发送时 /chat 会先变成 local_ 草稿");
  assert.equal(isDraftUrlHandoff(`chrome://doubao-chat/chat/${DRAFT_ID}`, "chrome://doubao-chat/chat/"), true);
  assert.equal(isDraftUrlHandoff(`chrome://doubao-chat/chat/${DRAFT_ID}`, "chrome://doubao-chat/chat/local_other"), true, "后台未保存前仍可替换临时占位编号");
  assert.equal(isDraftUrlHandoff(`chrome://doubao-chat/chat/${DRAFT_ID}`, `chrome://doubao-chat/chat/${NEW_ID}`), false, "转正由 isAssignedFromDraft 单独校验");
  assert.equal(isDraftUrlHandoff(`chrome://doubao-chat/chat/${OTHER_OLD_ID}`, "chrome://doubao-chat/chat/local_other"), false, "已有会话不能被当成草稿");
  assert.equal(isDraftUrlHandoff(`chrome://doubao-chat/chat/${DRAFT_ID}`, `chrome://doubao-chat/chat/${OTHER_OLD_ID}`), false, "转回旧会话不属于草稿间交接");
});

test("旧会话里的定时任务汇报绝不会被当成本次豆包答复", () => {
  const messages = [assistant("新消息 0 条，登录正常。"), user(`本次委派唯一编号：${ID}\n任务：写一句介绍`)];
  const beforeReply = inspectDelegatedTurn(messages, ID);
  assert.deepEqual(beforeReply, { supported: true, found: true, ours: true, reply: null });
  assert.equal(inspectDelegatedTurn(messages, "").supported, false);
  assert.equal(inspectDelegatedTurn(messages, "DSH-FFFFFFFFFFFF").found, false);
});

test("只取本次编号之后的最后一条 assistant，并在流式输出后稳定返回", () => {
  const messages = [
    assistant("上一个任务的答复"),
    user(`本次委派唯一编号：${ID}\n任务：选择两个名字`),
    assistant("青岚、星河", "true"),
    assistant("青岚、星河"),
    user("下一条无关消息"),
    assistant("另一项任务的答复"),
  ];
  // Appending another user turn makes ownership ambiguous: the driver must fail
  // closed instead of returning “另一项任务的答复”.
  const occupied = inspectDelegatedTurn(messages, ID);
  assert.equal(occupied.ours, false);
  assert.equal(occupied.reason, "another_user_message");
  const ownOnly = messages.slice(0, 4);
  const result = inspectDelegatedTurn(ownOnly, ID);
  assert.equal(result.ours, true);
  assert.equal(result.reply.blocks[0].text, "青岚、星河");
  assert.equal(result.reply.blocks[0].streaming, null);
});

test("我方编号尚未出现在用户消息中时保持等待，不猜测归属", () => {
  const pending = [assistant("旧答复"), user("其他任务"), assistant("其他答复")];
  assert.deepEqual(inspectDelegatedTurn(pending, ID), { supported: true, found: false, ours: false, reply: null });
});