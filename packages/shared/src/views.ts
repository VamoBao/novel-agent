import { directorySchema } from "./identity";
import { z } from "zod";
import { characterSchema } from "./character";
import { chapterPlanSchema } from "./chapter";
import { coreConflictSchema } from "./conflict";
import {
  chapterNewForeshadowSchema,
  foreshadowBindingSchema,
  outlineNewForeshadowSchema,
} from "./foreshadow";
import { newCharacterSchema, outlineSchema } from "./outline";
import { newLocationSchema } from "./location";
import { plotDirectionSchema } from "./plot-direction";
import { worldviewSchema } from "./worldview";

/**
 * 结构化展示/确认视图：agent 侧组装、UI 侧渲染共用同一份 schema，
 * 杜绝两侧结构漂移。
 * - field-summary / character-card / outline(confirm) / chapter-plan / worldview：
 *   确认门视图，与提问原子绑定
 * - conflict / outline(full)：阶段性成果的独立展示
 */
export const fieldSummaryViewSchema = z.object({
  kind: z.literal("field-summary"),
  label: z.string().describe("字段标签（如「姓名」）"),
  summary: z.string().describe("该字段的概括总结"),
});

export const characterCardViewSchema = z.object({
  kind: z.literal("character-card"),
  character: characterSchema,
});

export const outlineViewSchema = z.object({
  kind: z.literal("outline"),
  /** confirm = 确认门简览（部/幕名称与概述）；full = 含关键情节点的全量展示 */
  detail: z.enum(["confirm", "full"]),
  outline: outlineSchema,
  /** 确认门携带的「新增角色清单」（名字+一句话定位）；full 展示与旧消息不带 */
  directory: directorySchema.optional(),
  newCharacters: z.array(newCharacterSchema).optional(),
  /** 确认门携带的伏笔清单；旧消息不带 */
  newForeshadows: z.array(outlineNewForeshadowSchema).optional(),
  /** 确认门携带的新增地点清单（名字+一句话定位）；旧消息不带 */
  newLocations: z.array(newLocationSchema).optional(),
});

/** 世界观修订的一处改动：响应哪几句反馈、改了哪个字段、旧值与新值（禁忌的更新/删除以原文区分条目） */
export const worldviewChangeSchema = z.object({
  /** 响应的反馈短句序号（从 1 起）；首轮提交不带 */
  sources: z.array(z.number().int().positive()).optional(),
  field: z.enum(["geography", "fantasyAttributes", "realWorldMapping", "taboos"]),
  op: z.enum(["set", "clear", "update", "remove", "add"]),
  /** 改动前的值；新增时缺省 */
  before: z.string().optional(),
  /** 改动后的值；删除与清除时缺省 */
  after: z.string().optional(),
});

/** 被标为无需修改的反馈短句及原因 */
export const worldviewIgnoredFeedbackSchema = z.object({
  index: z.number().int().positive(),
  text: z.string().min(1),
  reason: z.string().min(1),
});

/** 兜底确认卡上「仍未处理」的反馈短句（模型没改完就耗尽步数时出现） */
export const worldviewUnaddressedFeedbackSchema = z.object({
  index: z.number().int().positive(),
  text: z.string().min(1),
});

export const worldviewViewSchema = z.object({
  kind: z.literal("worldview"),
  worldview: worldviewSchema,
  /** 修订轮：自上一张确认卡以来的改动；首次提交与旧消息不带 */
  changes: z.array(worldviewChangeSchema).optional(),
  /** 兜底确认卡：已提交反馈里既未处理、也未标为无需修改的短句；普通确认卡不带 */
  unaddressed: z.array(worldviewUnaddressedFeedbackSchema).optional(),
  /** 修订轮：标为无需修改的反馈短句；首次提交与旧消息不带 */
  ignored: z.array(worldviewIgnoredFeedbackSchema).optional(),
});

/** 章节规划确认门：自包含（幕信息 + 规划全文），UI 渲染不依赖外部上下文 */
export const chapterPlanViewSchema = z.object({
  kind: z.literal("chapter-plan"),
  actName: z.string().describe("幕名（规划的拆解对象）"),
  actSummary: z.string().describe("幕梗概"),
  keyPlotPoints: z.array(z.string()).describe("幕关键情节点"),
  plan: chapterPlanSchema.describe("推荐的本幕章节规划（含逐章登场角色清单）"),
  /** 确认门携带的「新增角色清单」（名字+一句话定位）；旧消息不带 */
  directory: directorySchema.optional(),
  newCharacters: z.array(newCharacterSchema).optional(),
  /** 确认门携带的伏笔清单；旧消息不带 */
  newForeshadows: z.array(chapterNewForeshadowSchema).optional(),
  /** 确认门携带的伏笔绑定指令（既有伏笔→登场章）；旧消息不带 */
  foreshadowBindings: z.array(foreshadowBindingSchema).optional(),
  /** 确认门携带的伏笔回收绑定指令（既有伏笔→回收章，同 index 多条 = 多步回收）；旧消息不带 */
  foreshadowRecoverBindings: z.array(foreshadowBindingSchema).optional(),
  /** 确认门携带的新增地点清单（名字+一句话定位）；旧消息不带 */
  newLocations: z.array(newLocationSchema).optional(),
});

export const conflictViewSchema = z.object({
  kind: z.literal("conflict"),
  conflict: coreConflictSchema,
});

/** 剧情走向确认提交后的只读成果（创建流程展示一次；结构树独立节点另有展示） */
export const plotDirectionViewSchema = z.object({
  kind: z.literal("plot-direction"),
  direction: plotDirectionSchema,
});

export const novelBasicsViewSchema = z.object({
  kind: z.literal("novel-basics"),
  genre: z.string().min(1),
  narrativePov: z.string().min(1),
  audience: z.array(z.string().min(1)),
  supplement: z.string(),
});

export const viewSchema = z.discriminatedUnion("kind", [
  fieldSummaryViewSchema,
  characterCardViewSchema,
  outlineViewSchema,
  worldviewViewSchema,
  chapterPlanViewSchema,
  conflictViewSchema,
  plotDirectionViewSchema,
  novelBasicsViewSchema,
]);

export type FieldSummaryView = z.infer<typeof fieldSummaryViewSchema>;
export type CharacterCardView = z.infer<typeof characterCardViewSchema>;
export type OutlineView = z.infer<typeof outlineViewSchema>;
export type WorldviewView = z.infer<typeof worldviewViewSchema>;
export type WorldviewChange = z.infer<typeof worldviewChangeSchema>;
export type WorldviewIgnoredFeedback = z.infer<typeof worldviewIgnoredFeedbackSchema>;
export type WorldviewUnaddressedFeedback = z.infer<typeof worldviewUnaddressedFeedbackSchema>;
export type ChapterPlanView = z.infer<typeof chapterPlanViewSchema>;
export type ConflictView = z.infer<typeof conflictViewSchema>;
export type PlotDirectionView = z.infer<typeof plotDirectionViewSchema>;
export type View = z.infer<typeof viewSchema>;
