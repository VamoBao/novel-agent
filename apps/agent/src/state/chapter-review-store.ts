import type { Database } from "bun:sqlite";
import { chapterIssueSchema, type ChapterIssue, type ChapterIssueAttempt } from "@novel/shared";

export interface ReviewReference {
  key: string;
  recordId: string;
  field: string;
  content: string;
}

export interface ReviewParagraph {
  id: string;
  start: number;
  end: number;
}

export interface ReviewRunState {
  novelId: string;
  chapterId: string;
  expectedCurrent: string | null;
  initialId: string;
  documentId: string;
  stage: "draft" | "basic" | "logic" | "repair" | "verify" | "style" | "finish" | "complete";
  limit: number;
  round: number;
  workPath?: string;
  step: number;
  worker?: number;
  note?: string;
  outputDir?: string;
  references?: ReviewReference[];
  styleSamples?: { name: string; content: string }[];
  paragraphs?: ReviewParagraph[];
  checkpoint?: ReviewCheckpoint;
  nextDocumentId?: string;
}

export type ReviewRun = ReviewRunState & { id: string };
export type IssueAttempt = ChapterIssueAttempt;
export type StoredIssue = ChapterIssue & { history: IssueAttempt[]; executionAttempts?: number };
export interface ReviewCheckpoint {
  paragraphs: ReviewParagraph[];
  issues: Array<Pick<StoredIssue, "id" | "status" | "attempts" | "reason" | "executionAttempts"> & { historyLength: number }>;
}

function hasLiveWorker(run: ReviewRun | undefined): boolean {
  if (!run?.worker) return false;
  try {
    process.kill(run.worker, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

export class ChapterReviewStore {
  constructor(private readonly db: Database) {}

  active(chapterId: string): ReviewRun | undefined {
    const row = this.db.prepare("SELECT id, state FROM chapter_review_runs WHERE chapter_id = ? AND active = 1;")
      .get(chapterId) as { id: string; state: string } | null;
    return row ? { ...JSON.parse(row.state) as ReviewRunState, id: row.id } : undefined;
  }

  workPaths(novelId: string): string[] {
    const rows = this.db.prepare(`
      SELECT state FROM chapter_review_runs runs JOIN outlines ON outlines.id = runs.chapter_id
      WHERE outlines.novel_id = ?;
    `).all(novelId) as { state: string }[];
    return rows.flatMap(({ state }) => {
      const path = (JSON.parse(state) as ReviewRunState).workPath;
      return path ? [path] : [];
    });
  }

  latestForNovel(novelId: string) {
    const rows = this.db.prepare(`
      SELECT runs.id, runs.active, runs.state FROM chapter_review_runs runs
      JOIN outlines ON outlines.id = runs.chapter_id
      WHERE outlines.novel_id = ? AND runs.rowid = (
        SELECT MAX(rowid) FROM chapter_review_runs WHERE chapter_id = runs.chapter_id
      );
    `).all(novelId) as { id: string; active: number; state: string }[];
    return rows.map(({ id, active, state }) => {
      const { chapterId, stage, round, limit, documentId, note } = JSON.parse(state) as ReviewRunState;
      return { id, chapterId, active: active === 1, stage, round, limit, documentId, note, issues: this.issues(id) };
    });
  }

  claim(candidate: ReviewRun): ReviewRun {
    return this.db.transaction(() => {
      const current = this.active(candidate.chapterId);
      if (hasLiveWorker(current)) throw new Error("本章已有正文校审任务在运行");
      const run = current ?? candidate;
      run.worker = process.pid;
      if (current) this.saveRun(run);
      else this.db.prepare("INSERT INTO chapter_review_runs VALUES (?, ?, 1, ?);")
        .run(run.id, run.chapterId, JSON.stringify(run));
      return run;
    }).immediate();
  }

  saveRun(run: ReviewRun): void {
    const { changes } = this.db.prepare("UPDATE chapter_review_runs SET state = ?, active = ? WHERE id = ? AND active = 1;")
      .run(JSON.stringify(run), Number(run.stage !== "complete"), run.id);
    if (changes === 0) throw new Error("校审任务已结束，无法保存进度");
  }

  /** 放弃本章校审任务：任务行置为不活动（不再锁章），工作稿由调用方清理。
   *  已落盘的完整版本与问题清单保留（历史可查），旧当前版照常可读。 */
  abandon(chapterId: string, expectedRunId?: string): ReviewRun {
    return this.db.transaction(() => {
      const current = this.active(chapterId);
      if (!current) throw new Error("该章没有未完成的校审任务");
      if (expectedRunId !== undefined && current.id !== expectedRunId) throw new Error("校审任务已变化，请刷新后重试");
      if (hasLiveWorker(current)) throw new Error("本章已有正文校审任务在运行");
      this.db.prepare("UPDATE chapter_review_runs SET active = 0 WHERE id = ?;").run(current.id);
      return current;
    }).immediate();
  }

  issues(runId: string): StoredIssue[] {
    const rows = this.db.prepare("SELECT state FROM chapter_review_issues WHERE run_id = ? ORDER BY rowid;")
      .all(runId) as { state: string }[];
    return rows.map(({ state }) => JSON.parse(state) as StoredIssue);
  }

  saveIssue(issue: StoredIssue, closedDocumentId?: string): void {
    chapterIssueSchema.parse(issue);
    this.db.prepare(`
      INSERT INTO chapter_review_issues (id, run_id, state, closed_document_id) VALUES (?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET state = excluded.state,
        closed_document_id = COALESCE(excluded.closed_document_id, chapter_review_issues.closed_document_id);
    `).run(issue.id, issue.reviewRunId, JSON.stringify(issue), closedDocumentId ?? null);
  }

  saveIssueSnapshot(documentId: string, issueIds: string[]): void {
    for (const id of issueIds) {
      this.db.prepare("INSERT INTO document_review_issues VALUES (?, ?, 'closed');").run(documentId, id);
    }
  }

  documentIssues(documentId: string): ChapterIssue[] {
    const rows = this.db.prepare(`
      SELECT i.state, v.status FROM document_review_issues v
      JOIN chapter_review_issues i ON i.id = v.issue_id
      WHERE v.document_id = ? ORDER BY i.rowid;
    `).all(documentId) as { state: string; status: ChapterIssue["status"] }[];
    return rows.map(({ state, status }) => chapterIssueSchema.parse({ ...JSON.parse(state), status }));
  }

  transaction<T>(action: () => T): T {
    return this.db.transaction(action).immediate();
  }
}
