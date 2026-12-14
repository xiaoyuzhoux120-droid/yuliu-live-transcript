import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeText, tokenize, errorRate, alignCounts, stats } from "../scripts/eval/asr-metrics.mjs";

test("规范化：NFKC、小写、去标点；可选简繁归一", () => {
  assert.equal(normalizeText("Ａｓｋ  NOT，what?"), "ask not what");
  assert.equal(normalizeText("我們", { toSimplified: (s) => s.replace("們", "们") }), "我们");
});

test("混合分词：汉字按字、英文按词", () => {
  assert.deepEqual(tokenize("今天讨论 release plan 周五"), ["今", "天", "讨", "论", "release", "plan", "周", "五"]);
  assert.deepEqual(tokenize("let's ship it"), ["let's", "ship", "it"]);
  // 英文紧贴汉字（识别结果常见）也要正确切开
  assert.deepEqual(tokenize("讨论release land周五"), ["讨", "论", "release", "land", "周", "五"]);
});

test("对齐计数：替换、删除、插入", () => {
  assert.deepEqual(alignCounts(["a", "b", "c"], ["a", "x", "c", "d"]), { S: 1, D: 0, I: 1 });
  assert.deepEqual(alignCounts(["a", "b", "c"], ["a"]), { S: 0, D: 2, I: 0 });
});

test("WER / CER / MER 选择与数值", () => {
  const en = errorRate("And so, my fellow Americans, ask not", "and so my fellow american ask not");
  assert.equal(en.metric, "WER");
  assert.equal(en.n, 7);
  assert.equal(en.S, 1);
  const zh = errorRate("我们确认发布计划", "我们确认放不计划");
  assert.equal(zh.metric, "CER");
  assert.equal(zh.rate, 2 / 8);
  const full = errorRate("今天的会议我们讨论 release plan，周五之前完成报告。", "今天的会议我们讨论Release Land周五之前完成报告");
  assert.equal(full.n, 19);
  assert.equal(full.S + full.D + full.I, 1, "只有 plan→land 一处错");
  const mixed = errorRate("讨论 release plan", "讨论Release Land");
  assert.equal(mixed.metric, "MER");
  assert.equal(mixed.n, 4);
  assert.equal(mixed.S, 1, "大小写与空格不算错，plan→land 算 1 个词错");
  assert.equal(errorRate("完全正确。", "完全正确").rate, 0);
});

test("统计：中位数与四分位距", () => {
  const s = stats([5, 1, 3, 2, 4]);
  assert.equal(s.median, 3);
  assert.equal(s.min, 1);
  assert.equal(s.iqr, 2);
  assert.equal(stats([]).n, 0);
});
