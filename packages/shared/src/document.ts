import { z } from "zod";

export const documentStatusSchema = z.enum(["draft", "final", "published"]);
export type DocumentStatus = z.infer<typeof documentStatusSchema>;

/**
 * 章节正文（document）：一章一份，挂 outlines 表 chapter 节点。
 * 正文由写作模型（providers/writing-model，按 WRITING_MODEL_PROVIDER 所选接口类型调用对应官方 SDK）按章节剧情概述生成，
 * 正文文件位于 `<output>/<小说ID>/<部名>/<章名>.md`。库内保存路径、字数和作者标记的状态。
 * 入库时同时回填章节点 document_id 并将章节点置为 completed。
 */
export const documentSchema = z.object({
  id: z.string().min(1).describe("documents 表主键（UUIDv7）"),
  novelId: z.string().min(1).describe("所属小说创作 ID"),
  chapterId: z
    .string()
    .min(1)
    .describe("所属章（outlines 表 chapter 节点）ID，唯一——一章一份正文"),
  filePath: z
    .string()
    .min(1)
    .describe("正文文件绝对路径，历史记录也可能使用相对路径"),
  wordCount: z.number().int().min(0).describe("正文字数（不含空白字符，入库时计算）"),
  status: documentStatusSchema.default("draft").describe("作者标记的正文状态"),
  createdAt: z.string().describe("生成时间（ISO 8601）"),
  updatedAt: z.string().describe("最近更新时间（ISO 8601）"),
});
export type Document = z.infer<typeof documentSchema>;
