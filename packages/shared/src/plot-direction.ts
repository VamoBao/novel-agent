import { z } from "zod";

/**
 * 剧情走向（全书五字段）的双端契约。
 *
 * 新建小说在核心冲突与大纲之间收集：起始、整体走向、结局、关键帧与约束限制。
 * 表单草稿允许不完整（`plotDirectionDraftSchema`）；模型结果、提交、库内读取与
 * 大纲输入统一使用规范化后的 `PlotDirection`（`plotDirectionSchema`）。
 *
 * 规范化规则：所有文本去除首尾空白、保留内部换行；必填文本与关键帧项拒绝纯空白；
 * 约束可省略并归一为 []；同一文本不能同时要求出现与禁止出现。
 */

/** 进入剧情走向步骤时的两种方式：手动填写 / 根据描述生成 */
export const plotDirectionModeSchema = z.enum(["manual", "generate"]);
export type PlotDirectionMode = z.infer<typeof plotDirectionModeSchema>;

/** 方式的中文标签（初选复用 askSelect，存库与协议使用枚举值） */
export const PLOT_DIRECTION_MODE_LABELS: Record<PlotDirectionMode, string> = {
  manual: "手动填写",
  generate: "根据描述生成",
};

export function plotDirectionModeFromLabel(label: string): PlotDirectionMode | undefined {
  return (Object.entries(PLOT_DIRECTION_MODE_LABELS) as Array<[PlotDirectionMode, string]>)
    .find(([, text]) => text === label)?.[0];
}

/** 约束方向：必须出现 / 绝对不能出现 */
export const plotDirectionConstraintKindSchema = z.enum(["must", "must_not"]);
export type PlotDirectionConstraintKind = z.infer<typeof plotDirectionConstraintKindSchema>;

export const PLOT_DIRECTION_CONSTRAINT_KIND_LABELS: Record<PlotDirectionConstraintKind, string> = {
  must: "必须出现",
  must_not: "绝对不能出现",
};

/** 一个约束项：合法方向 + 非空文本（整体校验时 trim） */
export const plotDirectionConstraintSchema = z.strictObject({
  kind: plotDirectionConstraintKindSchema,
  text: z.string().trim().min(1, "约束内容不能为空"),
});
export type PlotDirectionConstraint = z.infer<typeof plotDirectionConstraintSchema>;

const openingSchema = z.string().trim().min(1, "起始不能为空");
const trajectorySchema = z.string().trim().min(1, "整体走向不能为空");
const endingSchema = z.string().trim().min(1, "结局不能为空");

/** 完整的剧情走向（模型结果、提交、库内读取与大纲输入共用） */
export const plotDirectionSchema = z
  .strictObject({
    opening: openingSchema.describe("故事开头的状态或事件"),
    trajectory: trajectorySchema.describe("全书主线、推进顺序与因果"),
    ending: endingSchema.describe("收尾状态（可明确写开放式结局）"),
    keyFrames: z
      .array(z.string().trim().min(1, "关键帧不能为空"))
      .min(1, "至少需要一个关键帧")
      .describe("有序的关键帧：重大转折、揭露或事件"),
    constraints: z
      .array(plotDirectionConstraintSchema)
      .default([])
      .describe("约束限制（可省略，归一为 []）：必须出现 / 绝对不能出现"),
  })
  .superRefine((value, ctx) => {
    const must = new Set(
      value.constraints.filter((item) => item.kind === "must").map((item) => item.text),
    );
    for (const item of value.constraints) {
      if (item.kind !== "must_not") continue;
      if (!must.has(item.text)) continue;
      ctx.addIssue({
        code: "custom",
        path: ["constraints"],
        message: `约束「${item.text}」不能同时要求出现和禁止出现`,
      });
    }
  });
export type PlotDirection = z.infer<typeof plotDirectionSchema>;

/**
 * 表单草稿：允许空文本与不完整关键帧，提交前统一走 `plotDirectionSchema`。
 * 约束方向在表单里始终是合法枚举，文本可以先空着。
 */
export const plotDirectionDraftSchema = z.strictObject({
  opening: z.string(),
  trajectory: z.string(),
  ending: z.string(),
  keyFrames: z.array(z.string()),
  constraints: z
    .array(z.strictObject({ kind: plotDirectionConstraintKindSchema, text: z.string() }))
    .default([]),
});
export type PlotDirectionDraft = z.infer<typeof plotDirectionDraftSchema>;

/** 空草稿（新建表单 / 无快照恢复时的起点） */
export function emptyPlotDirectionDraft(): PlotDirectionDraft {
  return { opening: "", trajectory: "", ending: "", keyFrames: [""], constraints: [] };
}

/** 完整草稿的全部字段是否已可直接提交（不抛错，供表单预检与按钮可用态） */
export function isCompletePlotDirectionDraft(draft: PlotDirectionDraft): boolean {
  return plotDirectionSchema.safeParse(draft).success;
}

/** 完整剧情走向 → 可编辑草稿（AI 回填与服务端快照恢复共用） */
export function plotDirectionToDraft(direction: PlotDirection): PlotDirectionDraft {
  return {
    opening: direction.opening,
    trajectory: direction.trajectory,
    ending: direction.ending,
    keyFrames: [...direction.keyFrames],
    constraints: direction.constraints.map((item) => ({ ...item })),
  };
}

/** 草稿 → 完整剧情走向：trim、去空项校验与矛盾约束拒绝都在这里统一执行 */
export function plotDirectionFromDraft(draft: PlotDirectionDraft): PlotDirection {
  return plotDirectionSchema.parse(draft);
}

/**
 * 生成结果：完整五字段（约束没有明确条目时为空数组）。
 * 模型只提取作者明确表达的剧情约束，不把建议升级为限制。
 */
export const plotDirectionGenerationOutputSchema = plotDirectionSchema;
export type PlotDirectionGenerationOutput = z.infer<typeof plotDirectionGenerationOutputSchema>;

/**
 * 润色结果：三个整段 + 按原序号返回的关键帧。
 * 约束是只读输入，由程序从请求前快照原样带回，模型不返回也不得增删/反转。
 */
export const plotDirectionPolishKeyFrameSchema = z.strictObject({
  index: z.number().int().positive().describe("原关键帧序号（从 1 起）"),
  text: z.string().trim().min(1, "润色后的关键帧不能为空"),
});
export type PlotDirectionPolishKeyFrame = z.infer<typeof plotDirectionPolishKeyFrameSchema>;

export const plotDirectionPolishOutputSchema = z.strictObject({
  opening: openingSchema,
  trajectory: trajectorySchema,
  ending: endingSchema,
  keyFrames: z.array(plotDirectionPolishKeyFrameSchema).min(1, "至少需要一个关键帧"),
});
export type PlotDirectionPolishOutput = z.infer<typeof plotDirectionPolishOutputSchema>;

/**
 * 把润色结果合回原稿：程序校验序号恰好覆盖 1..n 且各出现一次，按序号重排；
 * 约束从原稿原样复制（模型无权改动）。结构不符抛错，原稿不变。
 */
export function applyPlotDirectionPolish(
  original: PlotDirection,
  output: PlotDirectionPolishOutput,
): PlotDirection {
  const expected = original.keyFrames.length;
  if (output.keyFrames.length !== expected) {
    throw new Error(
      `润色结果的关键帧数量不符：原稿 ${expected} 帧，返回 ${output.keyFrames.length} 帧`,
    );
  }
  const frames = [...output.keyFrames].sort((a, b) => a.index - b.index);
  frames.forEach((frame, index) => {
    if (frame.index !== index + 1) {
      throw new Error(`润色结果的关键帧序号不连续：期望 ${index + 1}，收到 ${frame.index}`);
    }
  });
  return plotDirectionSchema.parse({
    opening: output.opening,
    trajectory: output.trajectory,
    ending: output.ending,
    keyFrames: frames.map((frame) => frame.text),
    constraints: original.constraints,
  });
}
