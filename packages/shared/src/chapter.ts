import { characterRefSchema, refKey } from "./identity";
import { z } from "zod";

/**
 * 章节规划：把一幕（act）拆解为若干章（chapter）的写作期计划。
 * 章节数量由模型按幕梗概与关键情节点的密度推荐（上限 12 防漂移），
 * 每章有章名、剧情概述与登场角色清单（库内 + 新角色全列——确认入库后
 * 编排层按确认声明建卡，并把全部登场角色 ID 绑定回章节点）。
 */
export const chapterPlanSchema = z
  .object({
    chapters: z
      .array(
        z.object({
          name: z.string().min(1).describe("章名，如：第一章·雨夜来客"),
          summary: z.string().min(1).describe("本章剧情概述"),
          characters: z
            .array(
              z.strictObject({
                characterRef: characterRefSchema,
                role: z.string().trim().min(1).describe("本章的行动或叙事作用"),
              }),
            )
            .min(1)
            .max(12)
            .describe("本章登场角色清单（库内已有与新角色均须列出）"),
        }),
      )
      .min(1)
      .max(12)
      .describe("章节规划：数量由模型按幕内容推荐（通常 3~8 章）"),
  })
  .refine((plan) => plan.chapters.every((c) => new Set(c.characters.map((x) => refKey(x.characterRef))).size === c.characters.length), {
    path: ["chapters"],
    message: "同一章的登场角色清单内身份不得重复",
  });

export type ChapterPlan = z.infer<typeof chapterPlanSchema>;
