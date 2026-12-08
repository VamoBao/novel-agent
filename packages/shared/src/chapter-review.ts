import { z } from "zod";

export const chapterIssueKindSchema = z.enum([
  "text", "setting", "fact", "contradiction", "foreshadow-error", "foreshadow-missing",
]);
export const chapterIssueStatusSchema = z.enum([
  "pending", "awaitingVerification", "verificationFailed", "fixed", "dismissed", "closed",
]);
export const chapterTextAnchorSchema = z.object({
  documentId: z.string().min(1),
  revision: z.number().int().positive(),
  paragraphId: z.string().min(1),
  start: z.number().int().nonnegative().optional(),
  quote: z.string().min(1),
  prefix: z.string(),
  suffix: z.string(),
});
export const chapterIssueEvidenceSchema = z.discriminatedUnion("source", [
  z.object({ source: z.literal("prose"), anchor: chapterTextAnchorSchema }),
  z.object({ source: z.literal("reference"), recordId: z.string(), field: z.string(), quote: z.string().min(1) }),
]);
export const chapterEditTargetSchema = z.object({
  targetId: z.string(),
  anchor: chapterTextAnchorSchema,
  operation: z.enum(["replace", "insertBefore", "insertAfter"]),
});
export const chapterIssueAttemptSchema = z.object({
  round: z.number().int().positive(),
  proposal: z.enum(["patched", "dismiss", "unresolved"]),
  reason: z.string(),
  changes: z.array(z.object({ before: z.string(), after: z.string() })),
  outcome: z.enum(["fixed", "dismissed", "verificationFailed"]).optional(),
  verification: z.string().optional(),
  quotes: z.array(z.string()).optional(),
  citations: z.array(chapterTextAnchorSchema.pick({ paragraphId: true, quote: true, prefix: true, suffix: true })).optional(),
  changedParagraphIds: z.array(z.string()).optional(),
  recheck: z.literal(true).optional(),
  verifiedStep: z.number().int().nonnegative().optional(),
  verifiedRound: z.number().int().positive().optional(),
  observations: z.array(z.object({ quote: z.string().min(1), description: z.string().min(1) })).optional(),
});
export type ChapterIssueAttempt = z.infer<typeof chapterIssueAttemptSchema>;

export const chapterIssueSchema = z.object({
  id: z.string(),
  reviewRunId: z.string(),
  novelId: z.string(),
  chapterId: z.string(),
  kind: chapterIssueKindSchema,
  stage: z.enum(["basic", "logic"]),
  description: z.string().min(1),
  guidance: z.string().min(1),
  acceptance: z.string().min(1),
  evidence: z.array(chapterIssueEvidenceSchema).min(1),
  targets: z.array(chapterEditTargetSchema),
  repairType: z.enum(["replace", "insert", "edit"]),
  status: chapterIssueStatusSchema,
  attempts: z.number().int().nonnegative(),
  reason: z.string().optional(),
  history: z.array(chapterIssueAttemptSchema).optional(),
  closedRevision: z.number().int().positive().optional(),
});
export type ChapterIssue = z.infer<typeof chapterIssueSchema>;
export const DEFAULT_CHAPTER_REPAIR_ATTEMPTS = 3;

const editorIdentity = {
  novelId: z.string().min(1),
  baseId: z.string().min(1),
  sessionId: z.uuid(),
};
export const documentRevisionRequestSchema = z.discriminatedUnion("action", [
  z.object({ ...editorIdentity, action: z.literal("stage"), text: z.string().min(1) }),
  z.object({ ...editorIdentity, action: z.literal("commit"), revisionId: z.string().min(1), fixedIds: z.array(z.string()) }),
  z.object({ ...editorIdentity, action: z.literal("discard") }),
  z.object({ ...editorIdentity, action: z.literal("recover") }),
]);
export type DocumentRevisionRequest = z.infer<typeof documentRevisionRequestSchema>;

export const documentRevisionResultSchema = z.object({
  text: z.string().optional(),
  id: z.string(),
  revision: z.number().int().positive(),
}).nullable();
export type DocumentRevisionResult = z.infer<typeof documentRevisionResultSchema>;

export const chapterReviewSummarySchema = z.object({
  id: z.string(),
  chapterId: z.string(),
  active: z.boolean().optional(),
  stage: z.enum(["draft", "basic", "logic", "repair", "verify", "style", "finish", "complete"]),
  round: z.number().int().positive(),
  limit: z.number().int().positive(),
  documentId: z.string(),
  note: z.string().optional(),
  issues: z.array(chapterIssueSchema),
});
export type ChapterReviewSummary = z.infer<typeof chapterReviewSummarySchema>;

export const documentRevisionHistoryEntrySchema = z.object({
  id: z.string(),
  chapterId: z.string(),
  revision: z.number().int().positive(),
  isCurrent: z.boolean(),
  source: z.enum(["generated", "reviewed", "manual"]),
  createdAt: z.string(),
});
export type DocumentRevisionHistoryEntry = z.infer<typeof documentRevisionHistoryEntrySchema>;

export const documentHistoryRequestSchema = z.object({
  novelId: z.string().min(1),
  chapterId: z.string().min(1),
  documentId: z.string().min(1),
  expectedCurrent: z.string().min(1).optional(),
});
export type DocumentHistoryRequest = z.infer<typeof documentHistoryRequestSchema>;
