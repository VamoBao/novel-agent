import { describe, expect, test } from "bun:test";
import type { ModelMessage } from "ai";
import type { Worldview } from "@novel/shared";
import {
  applyRevision,
  buildWorldviewView,
  draftOf,
  emptyLoopState,
  feedbackClauses,
  rebuildLoopState,
  revisionSchema,
  snapshotOf,
  splitFeedbackClauses,
  toWorldview,
  unaddressedClauses,
  worldviewSubmissionSchema,
  type WorldviewLoopState,
} from "./revision";

/**
 * 世界观确认门纯函数：短句切分、首次提交入参、批量修改、覆盖核对、
 * 消息重建与确认视图。全部脱机，不依赖模型与通道。
 */

const draft: Worldview = {
  background: {
    geography: "九州大陆",
    fantasyAttributes: "修仙世界，灵脉决定寿元",
    realWorldMapping: "宗门制，对应中世纪行会",
  },
  taboos: ["不可出现现代科技", "不可违抗皇权", "不可复活", "不可修仙"],
};

const clauses = feedbackClauses("改地理位置，去掉架空属性，改第二条，删第三条，加一条");

const sixEdits = {
  edits: [
    { sources: [1], field: "geography" as const, op: "set" as const, value: "东海群岛" },
    { sources: [2], field: "fantasyAttributes" as const, op: "clear" as const },
    {
      sources: [3], field: "taboos" as const, op: "update" as const,
      at: 2, expected: "不可违抗皇权", value: "皇命可拒，但需付出代价",
    },
    { sources: [4], field: "taboos" as const, op: "remove" as const, at: 3, expected: "不可复活" },
    { sources: [5], field: "taboos" as const, op: "add" as const, value: "凡人不得知晓修炼者" },
  ],
};

describe("splitFeedbackClauses", () => {
  test("按换行与中文标点切分", () => {
    expect(splitFeedbackClauses("地理位置改成群岛，架空属性去掉")).toEqual(["地理位置改成群岛", "架空属性去掉"]);
    expect(splitFeedbackClauses("第一句。第二句！第三句？\n第四句；第五句!")).toEqual([
      "第一句", "第二句", "第三句", "第四句", "第五句",
    ]);
    expect(splitFeedbackClauses("连续标点，，。；也不要紧")).toEqual(["连续标点", "也不要紧"]);
  });

  test("只有标点时整段作为第 1 句；英文句点不拆", () => {
    expect(splitFeedbackClauses("。。。")).toEqual(["。。。"]);
    expect(splitFeedbackClauses("改成 3.5 版，再补一条")).toEqual(["改成 3.5 版", "再补一条"]);
  });

  test("编号从 1 起", () => {
    expect(feedbackClauses("甲，乙，丙").map((clause) => clause.index)).toEqual([1, 2, 3]);
    expect(feedbackClauses("甲，乙")[1]?.text).toBe("乙");
  });
});

describe("worldviewSubmissionSchema 与 toWorldview", () => {
  test("两个可选字段必须是给出的键，值为内容或 null", () => {
    expect(worldviewSubmissionSchema.safeParse({
      background: { geography: "九州大陆" },
      taboos: ["不可出现现代科技"],
    }).success).toBe(false);
    expect(worldviewSubmissionSchema.safeParse({
      background: { geography: "九州大陆", fantasyAttributes: "", realWorldMapping: null },
      taboos: ["不可出现现代科技"],
    }).success).toBe(false);
  });

  test("null 转为未设定，其余字段原样保留", () => {
    const submission = worldviewSubmissionSchema.parse({
      background: { geography: " 当代上海 ", fantasyAttributes: null, realWorldMapping: "对应真实城市治理" },
      taboos: ["不可出现超自然力量"],
    });
    expect(toWorldview(submission)).toEqual({
      background: { geography: "当代上海", realWorldMapping: "对应真实城市治理" },
      taboos: ["不可出现超自然力量"],
    });
  });
});

describe("applyRevision", () => {
  test("五类修改一次生效，改动带出处与新旧值", () => {
    const result = applyRevision(draft, clauses, sixEdits);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.draft).toEqual({
      background: { geography: "东海群岛", realWorldMapping: "宗门制，对应中世纪行会" },
      taboos: ["不可出现现代科技", "皇命可拒，但需付出代价", "不可修仙", "凡人不得知晓修炼者"],
    });
    expect(result.changes).toHaveLength(5);
    expect(result.changes[0]).toMatchObject({
      sources: [1], field: "geography", op: "set", before: "九州大陆", after: "东海群岛",
    });
    expect(result.changes[1]).toMatchObject({
      sources: [2], field: "fantasyAttributes", op: "clear", before: "修仙世界，灵脉决定寿元",
    });
    expect(result.changes[1]?.after).toBeUndefined();
    expect(result.changes[2]).toMatchObject({
      field: "taboos", op: "update", before: "不可违抗皇权", after: "皇命可拒，但需付出代价",
    });
    expect(result.changes[3]).toMatchObject({ field: "taboos", op: "remove", before: "不可复活" });
    expect(result.changes[4]).toMatchObject({ field: "taboos", op: "add", after: "凡人不得知晓修炼者" });
  });

  test("一条不合法则整批拒绝、草稿不变", () => {
    const result = applyRevision(draft, clauses, {
      edits: [
        sixEdits.edits[0]!,
        { sources: [2], field: "taboos", op: "remove", at: 2, expected: "错误原文" },
      ],
    });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]?.message).toContain("第 2 条禁忌的当前原文是「不可违抗皇权」");
  });

  test("禁忌序号越界、删最后一条、新增重复都被拒绝", () => {
    const outOfRange = applyRevision(draft, clauses, {
      edits: [{ sources: [1], field: "taboos", op: "remove", at: 9, expected: "x" }],
    });
    expect(outOfRange.ok).toBe(false);
    if (!outOfRange.ok) expect(outOfRange.errors[0]?.message).toContain("超出范围");

    const onlyOne: Worldview = { background: { geography: "孤岛" }, taboos: ["唯一禁忌"] };
    const deleteLast = applyRevision(onlyOne, clauses, {
      edits: [{ sources: [1], field: "taboos", op: "remove", at: 1, expected: "唯一禁忌" }],
    });
    expect(deleteLast.ok).toBe(false);
    if (!deleteLast.ok) expect(deleteLast.errors[0]?.message).toBe("至少保留一条禁忌");

    const duplicate = applyRevision(draft, clauses, {
      edits: [{ sources: [1], field: "taboos", op: "add", value: "不可复活" }],
    });
    expect(duplicate.ok).toBe(false);
    if (!duplicate.ok) expect(duplicate.errors[0]?.message).toContain("与第 3 条重复");
  });

  test("字段与操作不匹配、多余项、缺必填项各自报错", () => {
    const cases = [
      { edit: { sources: [1], field: "geography", op: "clear" }, message: "不能清除" },
      { edit: { sources: [1], field: "geography", op: "set" }, message: "需要非空的 value" },
      { edit: { sources: [1], field: "geography", op: "set", value: "x", at: 1 }, message: "不接受 at" },
      { edit: { sources: [1], field: "fantasyAttributes", op: "clear", value: "x" }, message: "不接受 value" },
      { edit: { sources: [1], field: "taboos", op: "update", at: 1, value: "x" }, message: "需要 expected" },
      { edit: { sources: [1], field: "taboos", op: "remove", at: 1, expected: "不可出现现代科技", value: "x" }, message: "不接受 value" },
      { edit: { sources: [1], field: "taboos", op: "add", value: "x", at: 1 }, message: "新增禁忌不接受 at" },
      { edit: { sources: [1], field: "taboos", op: "set", value: "x" }, message: "禁忌只支持" },
    ];
    for (const { edit, message } of cases) {
      const result = applyRevision(draft, clauses, { edits: [edit as never] });
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.errors.map((error) => error.message).join("；")).toContain(message);
      }
    }
  });

  test("sources 越界、重复或为空时拒绝", () => {
    for (const sources of [[0], [99], [1, 1], []]) {
      const result = applyRevision(draft, clauses, {
        edits: [{ sources, field: "geography", op: "set", value: "x" }],
      });
      expect(result.ok).toBe(false);
    }
  });

  test("批内序号以批开始时为准：先改后删、先删后改都不漂移", () => {
    const updateThenRemove = applyRevision(draft, clauses, {
      edits: [
        { sources: [1], field: "taboos", op: "update", at: 2, expected: "不可违抗皇权", value: "新文本" },
        { sources: [2], field: "taboos", op: "remove", at: 2, expected: "新文本" },
      ],
    });
    expect(updateThenRemove.ok).toBe(true);
    if (updateThenRemove.ok) {
      expect(updateThenRemove.draft.taboos).toEqual(["不可出现现代科技", "不可复活", "不可修仙"]);
    }

    const staleExpected = applyRevision(draft, clauses, {
      edits: [
        { sources: [1], field: "taboos", op: "update", at: 2, expected: "不可违抗皇权", value: "新文本" },
        { sources: [2], field: "taboos", op: "remove", at: 2, expected: "不可违抗皇权" },
      ],
    });
    expect(staleExpected.ok).toBe(false);

    const removeThenUpdateLater = applyRevision(draft, clauses, {
      edits: [
        { sources: [1], field: "taboos", op: "remove", at: 2, expected: "不可违抗皇权" },
        { sources: [2], field: "taboos", op: "update", at: 3, expected: "不可复活", value: "不可起死回生" },
      ],
    });
    expect(removeThenUpdateLater.ok).toBe(true);
    if (removeThenUpdateLater.ok) {
      expect(removeThenUpdateLater.draft.taboos).toEqual([
        "不可出现现代科技", "不可起死回生", "不可修仙",
      ]);
    }

    const removedTarget = applyRevision(draft, clauses, {
      edits: [
        { sources: [1], field: "taboos", op: "remove", at: 2, expected: "不可违抗皇权" },
        { sources: [2], field: "taboos", op: "update", at: 2, expected: "不可违抗皇权", value: "x" },
      ],
    });
    expect(removedTarget.ok).toBe(false);
    if (!removedTarget.ok) {
      expect(removedTarget.errors[0]?.message).toContain("已在本批删除");
    }
  });

  test("同批重复新增被拒绝", () => {
    const result = applyRevision(draft, clauses, {
      edits: [
        { sources: [1], field: "taboos", op: "add", value: "凡人不可与神仙通婚" },
        { sources: [2], field: "taboos", op: "add", value: "凡人不可与神仙通婚" },
      ],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.map((error) => error.message).join("；")).toContain("重复");
  });

  test("ignored 展开为短句原文，越界序号拒绝", () => {
    const result = applyRevision(draft, clauses, {
      edits: [],
      ignored: [{ sources: [2, 3], reason: "这句无需修改" }],
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.ignored).toEqual([
        { index: 2, text: clauses[1]!.text, reason: "这句无需修改" },
        { index: 3, text: clauses[2]!.text, reason: "这句无需修改" },
      ]);
    }
    const invalid = applyRevision(draft, clauses, {
      edits: [],
      ignored: [{ sources: [9], reason: "x" }],
    });
    expect(invalid.ok).toBe(false);
  });

  test("revisionSchema 拒绝空 sources 与空 reason", () => {
    expect(revisionSchema.safeParse({
      edits: [{ sources: [], field: "geography", op: "set", value: "x" }],
    }).success).toBe(false);
    expect(revisionSchema.safeParse({
      edits: [], ignored: [{ sources: [1], reason: " " }],
    }).success).toBe(false);
    expect(revisionSchema.safeParse({ edits: [] }).success).toBe(true);
  });
});

describe("unaddressedClauses", () => {
  const feedback = { text: "甲，乙，丙", clauses: feedbackClauses("甲，乙，丙") };

  test("未引用且未标为无需修改的短句保持待处理", () => {
    expect(unaddressedClauses(feedback, new Set([1, 2]), new Map()).map((clause) => clause.index)).toEqual([3]);
    expect(unaddressedClauses(feedback, new Set([1]), new Map([[2, {}], [3, {}]]))).toEqual([]);
    expect(unaddressedClauses(feedback, new Set(), new Map()).map((clause) => clause.index)).toEqual([1, 2, 3]);
  });
});

describe("rebuildLoopState", () => {
  const rejected = {
    ok: false as const,
    seq: 1,
    feedback: { text: "甲，乙，丙", clauses: feedbackClauses("甲，乙，丙") },
    snapshot: snapshotOf(draft),
    note: "请修改",
  };
  const applied = {
    ok: true as const,
    seq: 2,
    changes: [{
      sources: [1], field: "geography" as const, op: "set" as const, before: "九州大陆", after: "东海群岛",
    }],
    ignored: [{ index: 3, text: "丙", reason: "无需修改" }],
    unaddressed: [],
    snapshot: snapshotOf({ ...draft, background: { ...draft.background, geography: "东海群岛" } }),
  };

  function toolResult(toolCallId: string, toolName: string, value: unknown): ModelMessage {
    return {
      role: "tool",
      content: [{ type: "tool-result", toolCallId, toolName, output: { type: "json", value } }],
    } as ModelMessage;
  }

  test("被拒结果给出反馈与草稿；成功修改推进版本、累积改动与覆盖", () => {
    const state = rebuildLoopState([
      toolResult("1", "submit_worldview", rejected),
      toolResult("2", "revise_worldview", applied),
    ]);
    expect(state.draft?.background.geography).toBe("东海群岛");
    expect(state.seq).toBe(2);
    expect(state.feedback).toEqual(rejected.feedback);
    expect(state.pendingChanges).toHaveLength(1);
    expect([...state.cited]).toEqual([1]);
    expect(state.ignored.get(3)?.reason).toBe("无需修改");
  });

  test("无效修改与旧版文本结果不改变状态", () => {
    const state = rebuildLoopState([
      toolResult("1", "submit_worldview", rejected),
      toolResult("2", "revise_worldview", { ok: false, errors: [{ index: 0, message: "x" }] }),
      toolResult("3", "submit_worldview", "世界观已提交"),
    ]);
    expect(state.seq).toBe(1);
    expect(state.draft).toEqual(draft);
    expect(state.pendingChanges).toEqual([]);
  });

  test("取版本号最大的快照，迟到的小版本结果被忽略", () => {
    const stale = { ...applied, seq: 1, changes: [], ignored: [], snapshot: snapshotOf(draft) };
    const state = rebuildLoopState([
      toolResult("1", "submit_worldview", rejected),
      toolResult("2", "revise_worldview", applied),
      toolResult("3", "revise_worldview", stale),
    ]);
    expect(state.seq).toBe(2);
    expect(state.draft?.background.geography).toBe("东海群岛");
  });

  test("全新循环为空状态；旧语义的接纳凭据不需要重建", () => {
    expect(rebuildLoopState([])).toEqual(emptyLoopState());
    expect(rebuildLoopState([]).draft).toBeUndefined();
  });
});

describe("buildWorldviewView", () => {
  function state(): WorldviewLoopState {
    return {
      draft,
      seq: 1,
      cited: new Set([1]),
      ignored: new Map([[2, { index: 2, text: "乙", reason: "无需修改" }]]),
      pendingChanges: [{ sources: [1], field: "geography", op: "set", before: "九州大陆", after: "东海群岛" }],
    };
  }

  test("修订轮视图带改动与未采纳项", () => {
    const view = buildWorldviewView(state());
    expect(view.kind).toBe("worldview");
    expect(view.changes).toHaveLength(1);
    expect(view.ignored).toEqual([{ index: 2, text: "乙", reason: "无需修改" }]);
  });

  test("首轮视图不带这些字段", () => {
    const view = buildWorldviewView({ ...state(), pendingChanges: [], ignored: new Map() });
    expect(view.changes).toBeUndefined();
    expect(view.unaddressed).toBeUndefined();
    expect(view.ignored).toBeUndefined();
  });

  test("兜底视图带仍未处理的反馈", () => {
    const view = buildWorldviewView({
      ...state(),
      feedback: {
        text: "改地理。再加一条禁忌",
        clauses: [
          { index: 1, text: "改地理" },
          { index: 2, text: "再加一条禁忌" },
        ],
      },
      cited: new Set([1]),
      ignored: new Map(),
    });
    expect(view.unaddressed).toEqual([{ index: 2, text: "再加一条禁忌" }]);
  });

  test("反馈全部处理完时视图不带仍未处理", () => {
    const view = buildWorldviewView({
      ...state(),
      feedback: { text: "甲。乙", clauses: [{ index: 1, text: "甲" }, { index: 2, text: "乙" }] },
    });
    expect(view.unaddressed).toBeUndefined();
  });
});

describe("snapshotOf 与 draftOf", () => {
  test("往返一致，禁忌带序号", () => {
    const snapshot = snapshotOf(draft);
    expect(snapshot.taboos[1]).toEqual({ at: 2, text: "不可违抗皇权" });
    expect(draftOf(snapshot)).toEqual(draft);
  });
});
