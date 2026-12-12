import type { CoreConflict, PlotDirection, PlotDirectionDraft, Worldview } from "@novel/shared";

/** 生成/润色时使用的同书创作条件快照（四项：类型、受众、核心冲突、世界观） */
export interface PlotDirectionCreationSnapshot {
  genre: string | null;
  audience: string[] | null;
  coreConflict: CoreConflict;
  worldview: Worldview;
}

/** 把创作条件整理成模型输入；缺失项明确标「未提供」，不臆造 */
function snapshotJson(snapshot: PlotDirectionCreationSnapshot): string {
  return JSON.stringify(
    {
      小说类型: snapshot.genre ?? "未提供",
      目标受众: (snapshot.audience ?? []).length > 0 ? snapshot.audience : [],
      核心冲突: snapshot.coreConflict,
      世界观: snapshot.worldview,
    },
    null,
    2,
  );
}

export const GENERATE_SYSTEM_PROMPT = `你是一名资深小说策划编辑，负责把作者的剧情构想整理为可执行的全书剧情走向。

要求：
1. 以作者描述为准：明确的开局、结局、事件顺序以及「必须出现 / 绝对不能出现」的内容必须遵守，不得改写或反转为相反含义。
2. 补齐关键转折、因果与过渡，使整体走向连贯、可落地；不要引入与已确认设定（类型、受众、核心冲突、世界观及禁忌）冲突的内容。
3. 只提取作者明确表达的剧情约束，不要把你自己的建议升级为硬性限制；没有明确约束时 constraints 返回空数组。
4. keyFrames 按故事发生顺序排列，每项是一个重大转折、揭露或事件；不要求一帧一幕。
5. constraints.kind 只能是 "must"（必须出现）或 "must_not"（绝对不能出现）。
6. opening / trajectory / ending 均为必填中文文本；ending 可以是开放式结局，但必须说明收尾状态。
7. 不要输出 JSON 之外的说明文字；结构化输出由程序校验。`;

export const POLISH_SYSTEM_PROMPT = `你是一名小说编辑，负责在不改变作者原意的前提下润色剧情走向。

只允许：
- 改善表达、节奏与措辞；
- 补足局部动机与过渡，使因果更清楚。

不得改动：
- 全书主线与人物命运；
- 收尾含义（开放式结局仍是开放式结局）；
- 关键帧的顺序与数量。

输出要求：
1. opening / trajectory / ending 为润色后的完整文本。
2. keyFrames 按原关键帧序号逐项返回：index 为原序号（从 1 起），每个序号恰好出现一次，text 为润色后的内容；不得增加、删除、调换或合并关键帧。
3. 严格遵守原稿的只读约束 constraints。must 表示必须出现，must_not 表示绝对不能出现。不得补写与约束冲突的情节，不要在输出中返回约束列表。
4. 不要输出 JSON 之外的说明文字。`;

/** 根据描述生成的模型输入（用户文本与系统规则分开传入） */
export function generationPrompt(
  description: string,
  currentForm: PlotDirectionDraft,
  snapshot: PlotDirectionCreationSnapshot,
): string {
  return [
    "作者描述（以此为准）：",
    `<<<${description}>>>`,
    "",
    "作者当前表单（可能不完整，可参考其已写内容；与描述冲突时以描述为准）：",
    JSON.stringify(currentForm, null, 2),
    "",
    "已确认的创作设定（JSON）：",
    snapshotJson(snapshot),
  ].join("\n");
}

/** 润色的模型输入：完整原稿 + 创作设定（约束在程序侧只读保留，不交给模型改动） */
export function polishPrompt(
  original: PlotDirection,
  snapshot: PlotDirectionCreationSnapshot,
): string {
  return [
    "原稿（润色基准，必须保留主线、人物命运、收尾含义与关键帧顺序/数量）：",
    JSON.stringify(
      {
        opening: original.opening,
        trajectory: original.trajectory,
        ending: original.ending,
        constraints: original.constraints,
        keyFrames: original.keyFrames.map((text, index) => ({ index: index + 1, text })),
      },
      null,
      2,
    ),
    "",
    "已确认的创作设定（JSON，用于消歧，不得据此改动原稿走向）：",
    snapshotJson(snapshot),
  ].join("\n");
}
