import { describe, expect, test } from "bun:test";
import { novelCreationParamsPatchSchema } from "./novel";
import {
  applyPlotDirectionPolish,
  emptyPlotDirectionDraft,
  isCompletePlotDirectionDraft,
  plotDirectionDraftSchema,
  plotDirectionFromDraft,
  plotDirectionGenerationOutputSchema,
  plotDirectionPolishOutputSchema,
  plotDirectionSchema,
  plotDirectionToDraft,
} from "./plot-direction";

const valid = {
  opening: "停航通知贴出的早晨，女儿在旧船票上认出了父亲的笔迹。",
  trajectory: "她沿着票根追查父亲的最后一趟航程，从怀疑他弃家出走到查明他在救人时遇难。",
  ending: "她接受父亲已死的事实，接过船桨，送完最后一班客人。",
  keyFrames: ["票根上的日期晚于报案日。", "获救乘客交出父亲留下的救生哨，说明事故经过。"],
  constraints: [{ kind: "must_not" as const, text: "父亲复活" }],
};

describe("plotDirectionSchema", () => {
  test("完整五字段通过；文本 trim 且保留内部换行与数组顺序", () => {
    const parsed = plotDirectionSchema.parse({
      opening: "  第一行\n第二行  ",
      trajectory: " 主线 \n 因果 ",
      ending: "  收尾  ",
      keyFrames: ["  帧二  ", "帧一"],
      constraints: [{ kind: "must", text: "  出现旧船票  " }],
    });
    expect(parsed.opening).toBe("第一行\n第二行");
    expect(parsed.trajectory).toBe("主线 \n 因果");
    expect(parsed.ending).toBe("收尾");
    expect(parsed.keyFrames).toEqual(["帧二", "帧一"]);
    expect(parsed.constraints).toEqual([{ kind: "must", text: "出现旧船票" }]);
  });

  test("约束可省略，归一为 []", () => {
    const { constraints: _omit, ...withoutConstraints } = valid;
    expect(plotDirectionSchema.parse(withoutConstraints).constraints).toEqual([]);
  });

  test("三段文本纯空白与缺失被拒绝", () => {
    for (const key of ["opening", "trajectory", "ending"] as const) {
      expect(() => plotDirectionSchema.parse({ ...valid, [key]: "  \n " })).toThrow();
      const broken: Record<string, unknown> = { ...valid };
      delete broken[key];
      expect(() => plotDirectionSchema.parse(broken)).toThrow();
    }
  });

  test("关键帧零项、空项与纯空白项被拒绝", () => {
    expect(() => plotDirectionSchema.parse({ ...valid, keyFrames: [] })).toThrow("至少需要一个关键帧");
    expect(() => plotDirectionSchema.parse({ ...valid, keyFrames: ["ok", ""] })).toThrow();
    expect(() => plotDirectionSchema.parse({ ...valid, keyFrames: ["  "] })).toThrow();
  });

  test("单帧无约束可直接提交", () => {
    expect(
      plotDirectionSchema.parse({
        opening: "开端",
        trajectory: "走向",
        ending: "结局",
        keyFrames: ["唯一关键帧"],
      }),
    ).toMatchObject({ keyFrames: ["唯一关键帧"], constraints: [] });
  });

  test("非法约束方向、空内容、未识别字段被拒绝", () => {
    expect(() => plotDirectionSchema.parse({
      ...valid,
      constraints: [{ kind: "should", text: "x" }],
    })).toThrow();
    expect(() => plotDirectionSchema.parse({
      ...valid,
      constraints: [{ kind: "must", text: "   " }],
    })).toThrow("约束内容不能为空");
    expect(() => plotDirectionSchema.parse({ ...valid, extra: "未识别" })).toThrow();
    expect(() => plotDirectionSchema.parse({
      ...valid,
      constraints: [{ kind: "must", text: "x", extra: true }],
    })).toThrow();
  });

  test("同一文本同时要求出现与禁止出现被拒绝（trim 后比较）", () => {
    expect(() => plotDirectionSchema.parse({
      ...valid,
      constraints: [
        { kind: "must", text: "父亲复活" },
        { kind: "must_not", text: " 父亲复活 " },
      ],
    })).toThrow("不能同时要求出现和禁止出现");
    // 同方向重复与非相同文本的相反要求放行（语义冲突交作者复核）
    expect(plotDirectionSchema.parse({
      ...valid,
      constraints: [
        { kind: "must", text: "出现旧信" },
        { kind: "must", text: "出现旧信" },
        { kind: "must_not", text: "母亲死亡" },
      ],
    }).constraints).toHaveLength(3);
  });

  test("超长中文与多段换行完整保存", () => {
    const long = "长".repeat(20_000) + "\n\n" + "文".repeat(20_000);
    const parsed = plotDirectionSchema.parse({ ...valid, trajectory: long });
    expect(parsed.trajectory).toBe(long);
  });
});

describe("草稿与规范化", () => {
  test("空草稿合法（允许不完整），预检判定为不可提交", () => {
    const draft = emptyPlotDirectionDraft();
    expect(plotDirectionDraftSchema.parse(draft)).toEqual(draft);
    expect(isCompletePlotDirectionDraft(draft)).toBe(false);
    expect(isCompletePlotDirectionDraft({ ...draft, opening: "只写起始" })).toBe(false);
    expect(isCompletePlotDirectionDraft({
      opening: "开端",
      trajectory: "走向",
      ending: "结局",
      keyFrames: ["帧"],
      constraints: [],
    })).toBe(true);
  });

  test("草稿预检不通过空关键帧；提交路径统一 trim", () => {
    expect(isCompletePlotDirectionDraft({
      opening: "开端",
      trajectory: "走向",
      ending: "结局",
      keyFrames: [""],
      constraints: [],
    })).toBe(false);
    const submitted = plotDirectionFromDraft({
      opening: " 开端 ",
      trajectory: " 走向 ",
      ending: " 结局 ",
      keyFrames: [" 帧 "],
      constraints: [{ kind: "must", text: " 旧信 " }],
    });
    expect(submitted).toEqual({
      opening: "开端",
      trajectory: "走向",
      ending: "结局",
      keyFrames: ["帧"],
      constraints: [{ kind: "must", text: "旧信" }],
    });
  });

  test("正式值 → 草稿往返保持内容", () => {
    expect(plotDirectionToDraft(plotDirectionSchema.parse(valid))).toEqual(valid);
  });
});

describe("润色结果", () => {
  const original = plotDirectionSchema.parse(valid);

  test("按原序号返回一次，乱序自动重排，约束从原稿复制", () => {
    const output = plotDirectionPolishOutputSchema.parse({
      opening: " 润色后的开端 ",
      trajectory: "润色后的走向",
      ending: "润色后的结局",
      keyFrames: [
        { index: 2, text: " 润色后的帧二 " },
        { index: 1, text: "润色后的帧一" },
      ],
    });
    const merged = applyPlotDirectionPolish(original, output);
    expect(merged.opening).toBe("润色后的开端");
    expect(merged.keyFrames).toEqual(["润色后的帧一", "润色后的帧二"]);
    expect(merged.constraints).toEqual(original.constraints);
  });

  test("缺帧、重复序号、越界序号与数量不符均被拒绝", () => {
    const base = {
      opening: "开端",
      trajectory: "走向",
      ending: "结局",
    };
    expect(() => applyPlotDirectionPolish(original, plotDirectionPolishOutputSchema.parse({
      ...base,
      keyFrames: [{ index: 1, text: "只返回一帧" }],
    }))).toThrow("数量不符");
    expect(() => applyPlotDirectionPolish(original, plotDirectionPolishOutputSchema.parse({
      ...base,
      keyFrames: [{ index: 1, text: "a" }, { index: 1, text: "b" }],
    }))).toThrow("序号不连续");
    expect(() => applyPlotDirectionPolish(original, plotDirectionPolishOutputSchema.parse({
      ...base,
      keyFrames: [{ index: 1, text: "a" }, { index: 3, text: "b" }],
    }))).toThrow("序号不连续");
  });

  test("润色输出不能携带约束（只读字段）与空帧", () => {
    expect(() => plotDirectionPolishOutputSchema.parse({
      opening: "开端",
      trajectory: "走向",
      ending: "结局",
      keyFrames: [{ index: 1, text: "帧" }],
      constraints: [],
    })).toThrow();
    expect(() => plotDirectionPolishOutputSchema.parse({
      opening: "开端",
      trajectory: "走向",
      ending: "结局",
      keyFrames: [{ index: 1, text: "  " }],
    })).toThrow();
  });
});

describe("生成结果", () => {
  test("与正式值同构；缺关键帧与多余字段被拒绝", () => {
    expect(plotDirectionGenerationOutputSchema.parse(valid).constraints).toHaveLength(1);
    expect(() => plotDirectionGenerationOutputSchema.parse({ ...valid, keyFrames: [] })).toThrow();
    expect(() => plotDirectionGenerationOutputSchema.parse({ ...valid, tagline: "x" })).toThrow();
  });
});

describe("独立于小说信息编辑", () => {
  test("小说信息 patch 无法夹带剧情走向字段", () => {
    expect(() => novelCreationParamsPatchSchema.parse({ genre: "悬疑", plotDirection: valid })).toThrow();
    expect(novelCreationParamsPatchSchema.parse({ genre: "悬疑" })).toEqual({ genre: "悬疑" });
  });
});
