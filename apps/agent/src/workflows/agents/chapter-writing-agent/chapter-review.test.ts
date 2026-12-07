import { expect, mock, test } from "bun:test";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { applyChapterPatch, indexDraft } from "./chapter-patch";

const draft = indexDraft("她交出钥匙。\n\n阿澈打开门锁。", 1);
const evidence = { paragraph: 1, quote: "她交出钥匙" };
const sampleQuote = "旧城入夜";
const model = { modelId: "test" } as LanguageModelV4;
const context = {
  chapterName: "钥匙",
  summary: "她把钥匙交给阿澈",
  novelLines: [], outlineLines: [], worldview: {}, foreshadowLines: [], characterLines: [],
  styleSamples: [{ name: "短篇", content: sampleQuote }],
};
const issue = {
  kind: "summary", description: "缺少交接", suggestion: "补写交接",
  acceptance: "明确接过钥匙的人", evidence: [evidence], scope: "missing",
  origin: "existing", requirement: context.summary, targets: [{ paragraph: 1, operation: "insert-after" as const }],
};
let result: unknown;
let requests: unknown[] = [];
mock.module("ai", () => ({
  tool: (spec: unknown) => spec,
  generateObject: async (args: unknown) => {
    requests.push(args);
    if (result instanceof Error) throw result;
    return { object: result };
  },
}));
const { reviewChapter } = await import("./chapter-review");

const dimension = (score: number | null) => ({
  score, rationale: "样本对照", evidence: score === null ? null : evidence,
  sample: score === null ? null : 1, sampleQuote: score === null ? null : sampleQuote,
});
const response = (style: unknown = null) => ({ content: [], consistency: [], style, checks: [] });

test("联合审校只提交一次正文，宽松分档由程序算平均分", async () => {
  requests = [];
  result = response({ language: dimension(90), rhythm: dimension(80), description: dimension(90), issues: [issue] });
  const { report, repairs } = await reviewChapter(context, draft, model, () => {});
  expect(requests).toHaveLength(1);
  expect(JSON.stringify(requests[0]).split("她交出钥匙。")).toHaveLength(2);
  expect(report.style).toMatchObject({ score: 87 });
  expect(report.passed).toBeTrue();
  expect(repairs).toEqual([]);
  // 评分只记录：prompt 不再出现合格线表述
  expect(JSON.stringify(requests[0])).not.toContain("分及以上为合格");
});

test("文风低分只记录分数，不判定通过也不产生返修项", async () => {
  result = response({
    language: dimension(40), rhythm: dimension(40), description: dimension(40),
    issues: [{ ...issue, scope: "local", requirement: null, targets: [{ paragraph: 1, operation: "replace" }] }],
  });
  const { report, repairs } = await reviewChapter(context, draft, model, () => {});
  expect(report).toMatchObject({ passed: true, style: { score: 40 } });
  // 偏差仍展示给作者（style.issues），但不进补丁
  expect(report.style).toMatchObject({ issues: [{ suggestion: "补写交接" }] });
  expect(repairs).toEqual([]);
});

test("持续偏离拉低平均分，报告保留风格偏差明细", async () => {
  result = response({
    language: dimension(90), rhythm: dimension(60), description: dimension(80),
    issues: [{ ...issue, scope: "local", requirement: null, targets: [{ paragraph: 1, operation: "replace" }] }],
  });
  const { report, repairs } = await reviewChapter(context, draft, model, () => {});
  expect(report).toMatchObject({ passed: true, style: { score: 77 } });
  expect(report.style.skipped).toBeFalse();
  expect(report.style.skipped ? [] : report.style.dimensions?.map(({ label, score }) => [label, score]))
    .toEqual([["语言措辞", 90], ["句式节奏", 60], ["描写方式", 80]]);
  expect(repairs).toEqual([]);
});

test("内容问题仍触发返修并判定不通过", async () => {
  result = { ...response({ language: dimension(90), rhythm: dimension(90), description: dimension(90), issues: [] }), content: [issue] };
  const { report, repairs } = await reviewChapter(context, draft, model, () => {});
  // 文风高分也不豁免内容问题
  expect(report).toMatchObject({ passed: false, style: { score: 90 } });
  expect(repairs).toHaveLength(1);
  expect(repairs[0]).toMatchObject({ kind: "summary" });
});

test("没有参考样本时跳过，有样本但依据不足时待复核", async () => {
  result = response();
  expect((await reviewChapter({ ...context, styleSamples: [] }, draft, model, () => {})).report.style).toEqual({ skipped: true });
  result = response({ language: dimension(null), rhythm: dimension(null), description: dimension(90), issues: [] });
  expect((await reviewChapter(context, draft, model, () => {})).report.style).toMatchObject({ score: 90 });
  result = response({ language: dimension(null), rhythm: dimension(null), description: dimension(null), issues: [] });
  // 依据不足记 null 评分，但不影响通过判定（文风不参与判据）
  expect((await reviewChapter(context, draft, model, () => {})).report).toMatchObject({ passed: true, style: { score: null } });
});

test("定点补写接受真实锚点，逐字核对短引、缺失项资料和复核条件", async () => {
  const options = { ...context, styleSamples: [] };
  result = { ...response(), content: [issue] };
  const { report, repairs } = await reviewChapter(options, draft, model, () => {});
  expect(report.passed).toBeFalse();
  expect(repairs[0]?.targets).toEqual(issue.targets);
  for (const badIssue of [
    { ...issue, evidence: [{ paragraph: 1, quote: "不存在" }] },
    { ...issue, requirement: "资料里没有这句" },
    { ...issue, targets: [{ paragraph: 2, operation: "insert-after" }] },
  ]) {
    result = { ...response(), content: [badIssue] };
    await expect(reviewChapter(options, draft, model, () => {})).rejects.toThrow();
  }
  result = response();
  await expect(reviewChapter(options, draft, model, () => {}, { issues: repairs, before: [] })).rejects.toThrow("遗漏");
  result = { ...response(), checks: [{ id: 1, evidence, issueIndex: null }] };
  expect((await reviewChapter(options, draft, model, () => {}, { issues: repairs, before: [] })).report.passed).toBeTrue();
});

test("自洽报告需要两处依据，模型异常向上游透传", async () => {
  const options = { ...context, styleSamples: [] };
  result = { ...response(), consistency: [{ ...issue, kind: "consistency" }] };
  await expect(reviewChapter(options, draft, model, () => {})).rejects.toThrow("两处");
  result = new Error("模型连接失败");
  await expect(reviewChapter(options, draft, model, () => {})).rejects.toThrow("模型连接失败");
});

test("补丁按原文偏移修改重复段，保持 CRLF、缩进、分隔符和邻段", () => {
  const original = "　　相同的句子。 \r\n\r\n\t相同的句子。\r\n\r\n结尾。\r\n";
  const indexed = indexDraft(original, 1);
  const target = { paragraph: 2, operation: "replace" } as const;
  const edit = { ...target, original: "相同的句子。", text: "只改第二段。" };
  expect(applyChapterPatch(indexed, { draftVersion: 1, edits: [edit] }, [target]).content)
    .toBe("　　相同的句子。 \r\n\r\n\t只改第二段。\r\n\r\n结尾。\r\n");
  for (const edits of [[{ ...edit, paragraph: 1 }], [edit, edit], [{ ...edit, original: "旧段" }], [{ ...edit, text: " " }]]) {
    expect(() => applyChapterPatch(indexed, { draftVersion: 1, edits }, [target])).toThrow();
  }
  expect(() => applyChapterPatch(indexed, { draftVersion: 2, edits: [edit] }, [target])).toThrow("过期");
});

test("在段落边界补写时保留原段缩进，单换行和超长句段有可用索引", () => {
  const original = "　　前段。\n　　后段。";
  const indexed = indexDraft(original, 1);
  const target = { paragraph: 2, operation: "insert-before" } as const;
  expect(applyChapterPatch(indexed, { draftVersion: 1, edits: [{ ...target, original: "后段。", text: "补全情节。" }] }, [target]).content)
    .toBe("　　前段。\n补全情节。\n\n　　后段。");
  const long = "句".repeat(250) + "。" + "句".repeat(250) + "。";
  const paragraphs = indexDraft(long, 1).paragraphs;
  expect(paragraphs).toHaveLength(2);
  expect(paragraphs.map(paragraph => paragraph.text).join("")).toBe(long);
});
