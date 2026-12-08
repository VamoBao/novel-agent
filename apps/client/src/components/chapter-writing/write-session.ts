import type { AgentMessage, ChapterIssue, ChapterReviewSummary, ReviewReport, ReviewStageResult, WriteProgressPhase } from "@novel/shared";

export interface ChapterWriteProgress {
  round: number;
  totalRounds: number;
  phase: WriteProgressPhase;
  report?: ReviewReport;
  note?: string;
  stageResults: ReviewStageResult[];
  reviewRunId?: string | undefined;
  documentId?: string | undefined;
  revision?: number | undefined;
  issue?: ChapterIssue | undefined;
}

export interface ChapterWriteSession {
  novelId: string;
  chapterNodeId: string;
  status: "preparing" | "running" | "completed" | "failed" | "abandoned";
  replacing: boolean;
  startedAt: number;
  endedAt?: number;
  error?: string;
  progress: ChapterWriteProgress | null;
  reports: ReviewReport[];
  jointReview?: boolean;
  issues?: ChapterIssue[];
}

export function isWriting(session: ChapterWriteSession | null | undefined): boolean {
  return session?.status === "preparing" || session?.status === "running";
}

/** 同一次任务合并已落盘与实时问题。任务结束后由最终快照提供结算状态。 */
export function getWriteSessionIssues(session: ChapterWriteSession, review: ChapterReviewSummary | undefined): ChapterIssue[] {
  if (!review || review.id !== session.progress?.reviewRunId) return session.issues ?? [];
  if (session.status === "completed" && review.stage === "complete") return review.issues;
  const issues = new Map(review.issues.map(issue => [issue.id, issue]));
  for (const issue of session.issues ?? []) issues.set(issue.id, issue);
  return [...issues.values()];
}

/** 轮内分项累积、跨轮重置分项但保留报告。 */
export function advanceWriteSession(session: ChapterWriteSession, message: Extract<AgentMessage, { type: "write-progress" }>): ChapterWriteSession {
  if (message.chapterNodeId !== session.chapterNodeId || !isWriting(session)) return session;
  const previous = session.progress;
  if (previous?.reviewRunId && message.reviewRunId && previous.reviewRunId !== message.reviewRunId) return session;
  const stageResults = previous?.round === message.round ? previous.stageResults : [];
  return {
    ...session, status: "running",
    ...(message.issue ? { issues: [
      ...(session.issues ?? []).filter(issue => issue.id !== message.issue?.id), message.issue,
    ] } : {}),
    ...(message.phase === "reviewing" ? { jointReview: true } : {}),
    progress: {
      round: message.round, totalRounds: message.totalRounds, phase: message.phase,
      report: message.report ?? previous?.report,
      note: message.note,
      reviewRunId: message.reviewRunId ?? previous?.reviewRunId,
      documentId: message.documentId ?? previous?.documentId, revision: message.revision ?? previous?.revision,
      issue: message.issue,
      stageResults: message.stageResult
        ? [...stageResults.filter((item) => item.phase !== message.stageResult?.phase), message.stageResult]
        : stageResults,
    },
    reports: message.report
      ? [...session.reports.filter((report) => report.round !== message.report?.round), message.report].sort((a, b) => a.round - b.round)
      : session.reports,
  };
}
