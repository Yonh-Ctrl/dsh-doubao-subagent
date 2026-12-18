import test from "node:test";
import assert from "node:assert/strict";
import { ROUTING_GUIDANCE, TURN_REMINDER, wrapPrompt } from "../index.js";

test("成本优先路由默认整单委派，认可豆包可用的工具与插件", () => {
  assert.match(ROUTING_GUIDANCE, /成本优先路由/);
  assert.match(ROUTING_GUIDANCE, /每轮先做委派筛选/);
  assert.match(ROUTING_GUIDANCE, /默认整单交给 doubao_delegate/);
  for (const phrase of ["写作", "翻译", "润色", "总结", "方案", "联网调研", "代码实现", "调试", "审查", "测试", "正则", "SQL", "算法", "文档", "表格", "演示文稿", "数据抓取", "自动化"]) {
    assert.ok(ROUTING_GUIDANCE.includes(phrase), `缺少可委派任务：${phrase}`);
  }
  assert.match(ROUTING_GUIDANCE, /本地电脑、终端、文件、浏览器、搜索、技能和插件/);
  assert.match(ROUTING_GUIDANCE, /用户明确点名豆包时必须调用/);
  assert.match(ROUTING_GUIDANCE, /不要因为“我自己也会\/更快”就抢做/);
  assert.doesNotMatch(ROUTING_GUIDANCE, /只能做纯文本|不能读写文件|不能操作/);
});

test("主智能体只保留 DSH 私有、协同冲突、极小确认和最终验收，做不了的由主接手", () => {
  for (const phrase of ["主智能体只保留", "DSH 私有", "同时改同一文件", "极小确认", "最终只读验收", "路径不可达", "明确缺少所需工具/权限", "主智能体接手"]) {
    assert.ok(ROUTING_GUIDANCE.includes(phrase), `缺少接手边界：${phrase}`);
  }
  assert.match(ROUTING_GUIDANCE, /不要自己先做、先写草稿或只丢一小块给他/);
  assert.match(TURN_REMINDER, /豆包有自己的电脑、终端、文件、浏览器、技能和插件/);
  assert.match(TURN_REMINDER, /整单交给他/);
  assert.match(TURN_REMINDER, /只把豆包访问不到的 DSH 私有信息、他明确做不了或受阻的剩余部分、极小确认和最终验收留给自己/);
});

test("交接必须自包含、可验收，并要求豆包实际执行和报告证据", () => {
  for (const phrase of ["工作目录", "绝对路径", "必要原文或背景", "硬约束", "验收标准", "期望产出", "要求豆包用工具真正执行并验证", "实际做了什么", "修改的文件绝对路径", "验证结果及任何阻碍", "不塞密钥", "不要和豆包并发修改"]) {
    assert.ok(ROUTING_GUIDANCE.includes(phrase), `缺少交接要求：${phrase}`);
  }
  assert.match(ROUTING_GUIDANCE, /互不依赖的小项合并为一次调用/);
  assert.match(ROUTING_GUIDANCE, /同一项不重复投递/);
});

test("完成采用不重写，部分完成只补剩余，失败本次不重试由主智能体接手", () => {
  assert.match(ROUTING_GUIDANCE, /返回 completed：直接采用豆包已完成的交付/);
  assert.match(ROUTING_GUIDANCE, /只核验其报告的文件、测试或结果并交付，不重做、不重写/);
  assert.match(ROUTING_GUIDANCE, /部分完成或工具\/权限受阻时，取回已完成成果，主智能体只接手剩余部分/);
  assert.match(ROUTING_GUIDANCE, /返回 fallback_required：本次不要重试，立即由主智能体接手未完成部分/);
  assert.match(TURN_REMINDER, /返回 fallback_required 则本次不重试/);
});

test("成本路由约定成果自动留存主侧、默认清理本次指派对话且保留产出文件", () => {
  assert.match(ROUTING_GUIDANCE, /自动把任务原文、豆包完整答复和执行状态归档到主智能体工作区/);
  assert.match(ROUTING_GUIDANCE, /默认删除豆包端本次新建的指派对话/);
  assert.match(ROUTING_GUIDANCE, /豆包生成的文件留在原路径/);
  assert.match(ROUTING_GUIDANCE, /无需重写答复、手动搬运或清理/);
});

test("委派提示明确授权豆包实际使用工具、验证并如实报告，不把执行推回主智能体", () => {
  const wrapped = wrapPrompt("请在工作目录 C:\\work 创建 report.md 并验证。");
  assert.match(wrapped, /桌面智能体/);
  assert.match(wrapped, /你可以并且应当使用豆包桌面端当前可用的本地电脑、终端、文件、浏览器、搜索、技能、插件/);
  assert.match(wrapped, /直接动手做完，不要只给思路、提纲、代码草稿/);
  assert.match(wrapped, /不要在答复中复述、解释或提及它/);
  assert.match(wrapped, /不要反问、不要等待确认/);
  assert.match(wrapped, /不要编造文件、命令输出或测试结果/);
  assert.match(wrapped, /生成或修改了哪些文件的绝对路径/);
  assert.match(wrapped, /实际运行了哪些验证及结果/);
  assert.match(wrapped, /未完成或受阻项/);
  assert.doesNotMatch(wrapped, /只做纯文本|不要调用本地电脑|由主智能体负责落地执行/);
  assert.match(wrapped, /本次委派唯一编号：DSH-[A-F0-9]{12}/);
  assert.ok(wrapped.endsWith("任务：\n请在工作目录 C:\\work 创建 report.md 并验证。"));
  assert.throws(() => wrapPrompt(undefined), TypeError);
});

test("每次委派生成不同归属编号，指定编号也不会改写用户任务", () => {
  const a = wrapPrompt("同一任务");
  const b = wrapPrompt("同一任务");
  const id = (s) => s.match(/DSH-[A-F0-9]{12}/)?.[0];
  assert.ok(id(a));
  assert.notEqual(id(a), id(b));
  const c = wrapPrompt("同一任务", "DSH-0123456789AB");
  assert.equal(id(c), "DSH-0123456789AB");
  assert.ok(c.endsWith("任务：\n同一任务"));
  assert.throws(() => wrapPrompt("x", "bad id"), TypeError);
});
