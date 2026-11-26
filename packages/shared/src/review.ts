import { z } from "zod";

/** 审校报告通过 write-progress 展示，仅在本次会话内使用。 */

/**
 * 问题类别：worldview 违背世界观 / foreshadow 伏笔未体现或误点破 / summary 偏离章节概述 /
 * character 角色变化未按迁移计划（过早改变、缺少过渡、未保留应保留特征）/ consistency 前后矛盾
 */
export const reviewIssueKindSchema = z.enum([
  "worldview",
  "foreshadow",
  "summary",
  "character",
  "consistency",
]);
export type ReviewIssueKind = z.infer<typeof reviewIssueKindSchema>;

export const reviewEvidenceSchema = z.object({
  paragraph: z.number().int().positive(),
  quote: z.string().trim().min(1).max(160),
});

/** 单条问题：描述（引用正文依据）+ 改进建议 */
export const reviewIssueSchema = z.object({
  kind: reviewIssueKindSchema,
  description: z.string().min(1).describe("问题描述，引用正文依据"),
  suggestion: z.string().min(1).describe("改进建议"),
  acceptance: z.string().min(1).optional(),
  evidence: z.array(reviewEvidenceSchema).optional(),
});
export type ReviewIssue = z.infer<typeof reviewIssueSchema>;

/** 未启用样本时跳过，启用但各维都缺乏依据时 score 为 null。 */
export const styleReviewSchema = z.discriminatedUnion("skipped", [
  z.object({ skipped: z.literal(true) }),
  z.object({
    skipped: z.literal(false),
    score: z.number().int().min(0).max(100).nullable().describe("文风评分（0–100），null 表示依据不足"),
    rationale: z.string().describe("评分依据"),
    suggestions: z.array(z.string()).describe("未达标时的具体改进建议，达标可为空"),
    issues: z.array(reviewIssueSchema.omit({ kind: true })).optional(),
    dimensions: z.array(z.object({
      label: z.string(),
      score: z.number().int().min(0).max(100).nullable(),
      rationale: z.string(),
      evidence: reviewEvidenceSchema.nullable(),
      sampleName: z.string().nullable(),
      sampleQuote: z.string().nullable(),
    })).optional(),
  }),
]);
export type StyleReview = z.infer<typeof styleReviewSchema>;

/** 整改报告：round 为产生该报告的生成轮次（1 起始）；passed 由编排层按判定规则回填（LLM 不自评） */
export const reviewReportSchema = z.object({
  round: z.number().int().min(1),
  passed: z.boolean(),
  rejected: z.boolean().optional(),
  content: z.object({ issues: z.array(reviewIssueSchema) }),
  style: styleReviewSchema,
  consistency: z.object({ issues: z.array(reviewIssueSchema) }),
});
export type ReviewReport = z.infer<typeof reviewReportSchema>;

/** 单项校验结束即回传的结果；完整报告仍在修订 / 保存阶段回传。 */
export const reviewStageResultSchema = z.discriminatedUnion("phase", [
  z.object({ phase: z.literal("review-content"), result: reviewReportSchema.shape.content }),
  z.object({ phase: z.literal("review-style"), result: styleReviewSchema }),
  z.object({ phase: z.literal("review-consistency"), result: reviewReportSchema.shape.consistency }),
]);
export type ReviewStageResult = z.infer<typeof reviewStageResultSchema>;
