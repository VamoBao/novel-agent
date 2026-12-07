import { z } from "zod";

export const documentStatusSchema = z.enum(["draft", "final", "published"]);
export type DocumentStatus = z.infer<typeof documentStatusSchema>;

/** 章节正文的文件元数据。当前修订与章节点绑定。 */
export const documentSchema = z.object({
  id: z.string().min(1).describe("documents 表主键（UUIDv7）"),
  novelId: z.string().min(1).describe("所属小说创作 ID"),
  chapterId: z
    .string()
    .min(1)
    .describe("所属章（outlines 表 chapter 节点）ID，同一章可有多个修订"),
  filePath: z
    .string()
    .min(1)
    .describe("正文文件绝对路径，历史记录也可能使用相对路径"),
  wordCount: z.number().int().min(0).describe("正文字数（不含空白字符，入库时计算）"),
  status: documentStatusSchema.default("draft").describe("作者标记的正文状态"),
  styleScore: z
    .number()
    .int()
    .min(0)
    .max(100)
    .nullable()
    .default(null)
    .describe(
      "审校时的参考文风评分（0-100）；未配置文风、依据不足或正文被手动编辑后为 null（不展示）",
    ),
  revision: z.number().int().positive().default(1),
  isCurrent: z.boolean().default(true),
  parentDocumentId: z.string().nullable().default(null),
  createdAt: z.string().describe("生成时间（ISO 8601）"),
  updatedAt: z.string().describe("最近更新时间（ISO 8601）"),
});
export type Document = z.infer<typeof documentSchema>;

/** 正文字数：不含任何空白字符（中文正文以汉字计的近似口径）。
 *  入库字数与编辑器实时字数共用同一口径，agent 与客户端同源。 */
export function countDocumentWords(content: string): number {
  return content.replace(/\s+/g, "").length;
}

/**
 * 正文手动编辑的自动保存间隔（分钟）。纯客户端行为（编辑器定时保存），不注入 agent；
 * 边界与默认值放 shared 只为让主进程设置层与渲染层（设置页表单、编辑器回落）共用同一来源。
 */
export const AUTOSAVE_INTERVAL_MINUTES_MIN = 1;
export const AUTOSAVE_INTERVAL_MINUTES_MAX = 60;
/** 内置默认：旧 settings.json 无此项、或手改文件写了非法值时的回落值 */
export const DEFAULT_AUTOSAVE_INTERVAL_MINUTES = 2;

export const autosaveIntervalMinutesSchema = z
  .number()
  .int()
  .min(AUTOSAVE_INTERVAL_MINUTES_MIN)
  .max(AUTOSAVE_INTERVAL_MINUTES_MAX)
  .describe(
    `正文编辑自动保存间隔（分钟，${AUTOSAVE_INTERVAL_MINUTES_MIN}~${AUTOSAVE_INTERVAL_MINUTES_MAX} 的整数）`,
  );
