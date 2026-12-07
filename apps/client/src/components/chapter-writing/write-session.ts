import type { AgentMessage, ChapterIssue, ReviewReport, ReviewStageResult, WriteProgressPhase } from "@novel/shared";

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
  status: "preparing" | "running" | "completed" | "failed";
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
      reviewRunId: message.reviewRunId, documentId: message.documentId, revision: message.revision, issue: message.issue,
      stageResults: message.stageResult
        ? [...stageResults.filter((item) => item.phase !== message.stageResult?.phase), message.stageResult]
        : stageResults,
    },
    reports: message.report
      ? [...session.reports.filter((report) => report.round !== message.report?.round), message.report].sort((a, b) => a.round - b.round)
      : session.reports,
  };
}
