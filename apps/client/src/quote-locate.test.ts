import { describe, expect, test } from "bun:test";
import { isLocatableEvidence, locateQuote } from "./quote-locate";
import { chapterIssueSchema } from "@novel/shared";

describe("locateQuote（人工改写后的原文定位）", () => {
  const document = { id: "d", revision: 1 };
  const anchor = { documentId: "d", revision: 1, paragraphId: "2", quote: "他一言不发地走了", prefix: "门关上，", suffix: "。" };

  test("原位置未变：前后缀 + 原句唯一定位到原处", () => {
    const prose = "第一章开场。\n\n门关上，他一言不发地走了。\n\n别处另说。";
    expect(locateQuote(prose, anchor, document)).toEqual({
      kind: "located", start: prose.indexOf("他一言不发地走了"), end: prose.indexOf("他一言不发地走了") + anchor.quote.length,
    });
  });

  test("原锚句被删、别段仍有同样短引：不跳到错误段落，标为已变化", () => {
    // 原位置（门关上之后）已改写成别的句子；另一段出现同样短引
    const prose = "门关上，他没有回头。\n\n后来有人回忆：他一言不发地走了。";
    expect(locateQuote(prose, anchor, document)).toEqual({ kind: "moved" });
  });

  test("原句已从全文消失：标为已改动，不提供定位", () => {
    const prose = "门关上，他转身离开。\n\n后来无人再提。";
    expect(locateQuote(prose, anchor, document)).toEqual({ kind: "changed" });
  });

  test("同版整段引用按指定段号定位", () => {
    const prose = "前文。\n\n他一言不发地走了\n\n后文。";
    const quote = "他一言不发地走了";
    const start = prose.indexOf(quote);
    expect(locateQuote(prose, { ...anchor, quote, prefix: "", suffix: "" }, document))
      .toEqual({ kind: "located", start, end: start + quote.length });
  });

  test("指定段落并无引文：不跟随别段的引文", () => {
    const prose = "他一言不发地走了。\n\n……\n\n他一言不发地走了。";
    expect(locateQuote(prose, { ...anchor, prefix: "", suffix: "" }, document))
      .toEqual({ kind: "moved" });
  });

  test("空引文视为已改动", () => {
    expect(locateQuote("正文", { ...anchor, quote: "" }, document)).toEqual({ kind: "changed" });
  });

  test("isLocatableEvidence：有正文证据才可定位", () => {
    const base = {
      id: "i", reviewRunId: "r", novelId: "n", chapterId: "c", kind: "text" as const, stage: "basic" as const,
      description: "d", guidance: "g", acceptance: "a", repairType: "edit" as const,
      status: "closed" as const, attempts: 1,
    };
    const proseAnchor = { documentId: "d", revision: 1, paragraphId: "1", quote: "甲", prefix: "", suffix: "" };
    expect(isLocatableEvidence(chapterIssueSchema.parse({
      ...base, evidence: [{ source: "prose", anchor: proseAnchor }], targets: [],
    }))).toBe(true);
    expect(isLocatableEvidence(chapterIssueSchema.parse({
      ...base, evidence: [{ source: "reference", recordId: "r", field: "foreshadows", quote: "乙" }], targets: [],
    }))).toBe(false);
  });
});

describe("locateQuote（按版本和段号核对引用）", () => {
  const current = { id: "reviewed-doc", revision: 2 };
  const anchor = {
    documentId: "initial-doc", revision: 1, paragraphId: "2", quote: "捡到钥匙", prefix: "他", suffix: "。",
  };
  test("同一位置的引文在后续版本保留可定位", () => {
    const prose = "门开了。\n\n他捡到钥匙。\n\n雨变大了。";
    expect(locateQuote(prose, { ...anchor, start: 7 }, current)).toEqual({ kind: "located", start: 7, end: 11 });
  });
  test("整个历史段落被改写后不跟随别段同句", () => {
    const prose = "门开了。\n\n她打开窗子。\n\n捡到钥匙";
    expect(locateQuote(prose, { ...anchor, prefix: "", suffix: "" }, current)).toEqual({ kind: "moved" });
  });
  test("完整引文及上下文只留在另一个段落时不跟过去", () => {
    const prose = "门开了。\n\n她打开窗子。\n\n他捡到钥匙。";
    expect(locateQuote(prose, anchor, current)).toEqual({ kind: "moved" });
  });
  test("同版重复的整段引文按实际段号定位", () => {
    const prose = "捡到钥匙\n\n捡到钥匙";
    expect(locateQuote(prose, { ...anchor, prefix: "", suffix: "" }, {
      id: anchor.documentId, revision: anchor.revision,
    })).toEqual({ kind: "located", start: 6, end: 10 });
  });
});
