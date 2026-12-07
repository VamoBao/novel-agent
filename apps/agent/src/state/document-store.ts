import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Database } from "bun:sqlite";
import {
  documentSavedSchema,
  documentSchema,
  documentStatusSchema,
  type Document,
  type DocumentSaved,
  type DocumentStatus,
  type DocumentRevisionRequest,
  type DocumentRevisionResult,
  type DocumentHistoryRequest,
  documentRevisionHistoryEntrySchema,
} from "@novel/shared";
import { DEFAULT_DB_PATH, getDefaultDatabase, openDatabase } from "./db";
import { generateUuidV7 } from "./id";
import { OUTPUT_DIR } from "../output/outline-writer";
import { countWords, readDocumentArtifact, removeDocumentArtifact, sanitizePathSegment, writeFileAtomically, type ChapterDocumentPathInput } from "../output/document-writer";

/** outlines 表行中与章节点绑定相关的列（保存正文时同事务回写） */
interface ChapterRow {
  novel_id: string;
  type: string;
  name: string;
}

/** documents 表行结构（列名蛇形；file_path 为正文文件绝对路径，内容不进库；
 *  style_score 为审校时的参考文风评分，NULL=未配置文风 / 依据不足 / 正文被手动改写过） */
interface DocumentRow {
  id: string;
  novel_id: string;
  chapter_id: string;
  file_path: string;
  word_count: number;
  style_score: number | null;
  status: string | null;
  created_at: string;
  updated_at: string;
  revision: number;
  is_current: number;
  parent_document_id: string | null;
  owner_id: string | null;
  source: string;
}

const COLUMNS = "id, novel_id, chapter_id, file_path, word_count, style_score, created_at, updated_at";

const SELECT_SQL = `
  SELECT documents.*, document_statuses.status FROM documents
  LEFT JOIN document_statuses ON document_statuses.document_id = documents.id
`;

/** 列值经 schema 还原（库内数据完整性兜底，与其他 store 的读侧校验一致） */
function rowToDocument(row: DocumentRow): Document {
  return documentSchema.parse({
    id: row.id,
    novelId: row.novel_id,
    chapterId: row.chapter_id,
    filePath: row.file_path,
    wordCount: row.word_count,
    status: row.status ?? undefined,
    styleScore: row.style_score,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revision: row.revision,
    isCurrent: row.is_current === 1,
    parentDocumentId: row.parent_document_id,
  });
}

interface NewRevision {
  id: string;
  novelId: string;
  chapterId: string;
  parentId: string | null;
  source: "generated" | "reviewed" | "manual";
  ownerId: string;
  content: string;
  outputDir: string;
  path: ChapterDocumentPathInput;
  currentFrom?: string | null;
  completed?: boolean;
}

/** 正文文件元数据、当前版切换和人工编辑会话。 */
export class DocumentStore {
  /** 共享数据库连接构造（与其他 store 同库不同表） */
  constructor(private readonly db: Database) {}

  static open(path: string = DEFAULT_DB_PATH): DocumentStore {
    return new DocumentStore(openDatabase(path));
  }

  getDocument(id: string): Document | undefined {
    const row = this.getRow(id);
    return row ? rowToDocument(row) : undefined;
  }

  private getRow(id: string) {
    return this.db.prepare(`${SELECT_SQL} WHERE documents.id = ?;`).get(id) as DocumentRow | null;
  }

  /** 文件先准备，库事务同时提交版本与调用方的阶段结果。 */
  createRevision(input: NewRevision, commit?: (document: Document) => void): Document {
    const previous = this.getDocument(input.id);
    if (previous) return previous;
    const part = sanitizePathSegment(input.path.partName, "未分部");
    const chapterName = sanitizePathSegment(input.path.chapterName, "未命名章节").slice(0, 40);
    const filePath = resolve(input.outputDir, input.novelId, part, `${chapterName}-${input.id}.md`);
    let prepared = false;
    try {
      return this.db.transaction(() => {
        const saved = this.getDocument(input.id);
        if (saved) return saved;
        this.requireChapter(input.novelId, input.chapterId);
        const parent = input.parentId ? this.getRow(input.parentId) : null;
        if (input.parentId && parent?.chapter_id !== input.chapterId) throw new Error("修订基版不存在");
        const revision = this.nextRevision(input.chapterId);
        const wordCount = countWords(input.content);
        if (!wordCount) throw new Error("正文不能为空。");
        mkdirSync(dirname(filePath), { recursive: true });
        writeFileAtomically(filePath, input.content);
        prepared = true;
        const now = new Date().toISOString();
        const generatedAt = input.source === "manual" && parent ? parent.updated_at : now;
        this.db.prepare(`
          INSERT INTO documents (${COLUMNS}, revision, is_current, parent_document_id, source, owner_id)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?);
        `).run(input.id, input.novelId, input.chapterId, filePath, wordCount, null, now,
          generatedAt, revision, input.parentId, input.source, input.ownerId);
        if (input.source === "manual" && parent) {
          const parentContent = readDocumentArtifact(parent.file_path, input.outputDir);
          if (parentContent === null) throw new Error("正文文件不存在或无法读取。");
          this.db.prepare("UPDATE documents SET style_score = ? WHERE id = ?;")
            .run(parentContent === input.content ? parent.style_score : null, input.id);
          if (parent.status) this.db.prepare("INSERT INTO document_statuses VALUES (?, ?);")
            .run(input.id, parent.status);
        }
        if (input.currentFrom !== undefined) {
          this.promote(input.novelId, input.chapterId, input.id, input.currentFrom, input.completed ?? false, input.outputDir);
        }
        const document = this.getDocument(input.id)!;
        commit?.(document);
        return document;
      }).immediate();
    } catch (error) {
      if (prepared && !this.getDocument(input.id)) removeDocumentArtifact(filePath);
      throw error;
    }
  }

  promote(novelId: string, chapterId: string, id: string, expected: string | null, completed = true, outputDir = OUTPUT_DIR): void {
    this.db.transaction(() => {
      const document = this.getDocument(id);
      if (!document || document.novelId !== novelId || document.chapterId !== chapterId ||
          readDocumentArtifact(document.filePath, outputDir) === null) throw new Error("目标正文版本不可用");
      const current = this.getDocumentByChapter(chapterId)?.id ?? null;
      if (current !== id && current !== expected) throw new Error("当前正文版本已变化，请刷新后重试");
      this.db.prepare("UPDATE documents SET is_current = 0 WHERE chapter_id = ? AND is_current = 1;").run(chapterId);
      this.db.prepare("UPDATE documents SET is_current = 1 WHERE id = ?;").run(id);
      this.db.prepare(`
        UPDATE outlines SET document_id = ?, status = CASE WHEN ? THEN 'completed' ELSE status END WHERE id = ?;
      `).run(id, Number(completed), chapterId);
    }).immediate();
  }

  setStyleScore(id: string, score: number | null): void {
    this.db.prepare("UPDATE documents SET style_score = ? WHERE id = ?;").run(score, id);
  }

  private nextRevision(chapterId: string): number {
    const row = this.db.prepare(`
      INSERT INTO chapter_revision_counters (chapter_id, revision)
      VALUES (?, (SELECT COALESCE(MAX(revision), 0) + 1 FROM documents WHERE chapter_id = ?))
      ON CONFLICT(chapter_id) DO UPDATE SET revision = max(excluded.revision, chapter_revision_counters.revision + 1)
      RETURNING revision;
    `).get(chapterId, chapterId) as { revision: number };
    return row.revision;
  }

  stagedSession(baseId: string): string | undefined {
    const row = this.db.prepare(`
      SELECT s.id FROM document_edit_sessions s JOIN documents d ON d.owner_id = s.id AND d.source = 'manual'
      WHERE s.base_id = ? AND s.status = 'editing' ORDER BY d.revision DESC LIMIT 1;
    `).get(baseId) as { id: string } | null;
    return row?.id;
  }

  editRevision(request: DocumentRevisionRequest, outputDir = OUTPUT_DIR): DocumentRevisionResult {
    const base = this.getRow(request.baseId);
    if (!base || base.novel_id !== request.novelId) throw new Error("找不到修订基版");
    const chapterId = base.chapter_id;
    let discarded: string[] = [];
    const result = this.db.transaction(() => {
      const session = this.db.prepare("SELECT chapter_id, base_id, status FROM document_edit_sessions WHERE id = ?;")
        .get(request.sessionId) as { chapter_id: string; base_id: string; status: string } | null;
      if (session && (session.chapter_id !== chapterId || session.base_id !== base.id)) throw new Error("编辑会话不匹配");
      const latest = this.db.prepare(`${SELECT_SQL} WHERE owner_id = ? AND source = 'manual' ORDER BY revision DESC LIMIT 1;`)
        .get(request.sessionId) as DocumentRow | null;
      if (request.action === "discard") {
        if (session?.status === "committed") throw new Error("修订已经提交");
        this.db.prepare(`
          INSERT INTO document_edit_sessions VALUES (?, ?, ?, 'discarded')
          ON CONFLICT(id) DO UPDATE SET status = 'discarded';
        `).run(request.sessionId, chapterId, base.id);
        const rows = this.db.prepare("SELECT file_path FROM documents WHERE owner_id = ? AND source = 'manual' AND is_current = 0;")
          .all(request.sessionId) as { file_path: string }[];
        discarded = rows.map(row => row.file_path);
        this.db.prepare("DELETE FROM documents WHERE owner_id = ? AND source = 'manual' AND is_current = 0;").run(request.sessionId);
        return null;
      }
      if (session?.status === "committed" && request.action === "commit" && latest?.id === request.revisionId) {
        return { id: latest.id, revision: latest.revision };
      }
      if (session && session.status !== "editing") throw new Error("编辑会话已结束");
      this.requireEditable(request.novelId, base.id);
      if (this.db.prepare("SELECT 1 FROM chapter_review_runs WHERE chapter_id = ? AND active = 1;").get(chapterId)) {
        throw new Error("本章校审尚未结束，请先完成校审");
      }
      if (request.action === "recover") {
        const text = latest ? readDocumentArtifact(latest.file_path, outputDir) : null;
        if (!session || !latest || text === null) throw new Error("暂存文件已不存在");
        return { id: latest.id, revision: latest.revision, text };
      }
      if (request.action === "stage") {
        if (latest && readDocumentArtifact(latest.file_path, outputDir) === request.text) {
          return { id: latest.id, revision: latest.revision };
        }
        this.db.prepare("INSERT OR IGNORE INTO document_edit_sessions VALUES (?, ?, ?, 'editing');")
          .run(request.sessionId, chapterId, base.id);
        const chapter = this.requireChapter(request.novelId, chapterId);
        const part = this.db.prepare(`
          SELECT part.name FROM outlines chapter JOIN outlines act ON act.id = chapter.parent_id
          JOIN outlines part ON part.id = act.parent_id WHERE chapter.id = ?;
        `).get(chapterId) as { name: string } | null;
        const document = this.createRevision({
          id: generateUuidV7(), novelId: request.novelId, chapterId, parentId: base.id, source: "manual",
          ownerId: request.sessionId, content: request.text, outputDir,
          path: { novelId: request.novelId, partName: part?.name ?? "未分部", chapterName: chapter.name },
        });
        return { id: document.id, revision: document.revision };
      }
      if (!latest || latest.id !== request.revisionId) throw new Error("请选择本次编辑最新的暂存版本");
      const tracked = this.db.prepare("SELECT issue_id, status FROM document_review_issues WHERE document_id = ?;")
        .all(base.id) as { issue_id: string; status: string }[];
      const fixed = new Set(request.fixedIds);
      if ([...fixed].some(id => !tracked.some(issue => issue.issue_id === id && issue.status === "closed"))) {
        throw new Error("标记的问题并不属于当前修订");
      }
      // 作者状态可能在暂存之后被改过（例如从草稿暂存，随后把基版标为定稿）：
      // 暂存行沿用开暂存时的状态，提交时以基版**当前**状态为准继承，避免把已定稿的章
      // 降回草稿。目标版本还没有状态行时才写入，已有则不覆盖（历史版本切回保留自身状态）。
      const currentStatus = (this.db.prepare("SELECT status FROM document_statuses WHERE document_id = ?;")
        .get(base.id) as { status: string } | null)?.status;
      if (currentStatus) {
        this.db.prepare(`
          INSERT INTO document_statuses (document_id, status) VALUES (?, ?)
          ON CONFLICT (document_id) DO NOTHING;
        `).run(latest.id, currentStatus);
      }
      this.promote(request.novelId, chapterId, latest.id, base.id);
      const insert = this.db.prepare("INSERT INTO document_review_issues VALUES (?, ?, ?);");
      for (const issue of tracked) insert.run(latest.id, issue.issue_id, fixed.has(issue.issue_id) ? "fixed" : issue.status);
      this.db.prepare("UPDATE document_edit_sessions SET status = 'committed' WHERE id = ?;").run(request.sessionId);
      return { id: latest.id, revision: latest.revision };
    }).immediate();
    for (const path of discarded) removeDocumentArtifact(path, outputDir);
    return result;
  }

  history(novelId: string) {
    const rows = this.db.prepare(`
      SELECT id, chapter_id, revision, is_current, source, created_at FROM documents
      WHERE novel_id = ? AND (source != 'manual' OR is_current = 1 OR EXISTS (
        SELECT 1 FROM document_edit_sessions s WHERE s.id = owner_id AND s.status = 'committed'
        AND revision = (SELECT MAX(d.revision) FROM documents d WHERE d.owner_id = s.id AND d.source = 'manual')
      )) ORDER BY chapter_id, revision DESC;
    `).all(novelId) as Pick<DocumentRow, "id" | "chapter_id" | "revision" | "is_current" | "source" | "created_at">[];
    return rows.map(row => documentRevisionHistoryEntrySchema.parse({
      id: row.id, chapterId: row.chapter_id, revision: row.revision, isCurrent: row.is_current === 1,
      source: row.source, createdAt: row.created_at,
    }));
  }

  readHistory(request: DocumentHistoryRequest, outputDir = OUTPUT_DIR): Document {
    return this.db.transaction(() => {
      const document = this.getDocument(request.documentId);
      if (!document || document.chapterId !== request.chapterId || document.novelId !== request.novelId ||
          !this.history(request.novelId).some(entry => entry.id === document.id)) {
        throw new Error("找不到该正文版本");
      }
      if (request.expectedCurrent !== undefined) {
        const base = this.requireEditable(request.novelId, request.expectedCurrent);
        if (base.chapter_id !== request.chapterId) throw new Error("正文基版与章节不匹配");
        if (readDocumentArtifact(document.filePath, outputDir) === null) throw new Error("历史正文文件缺失");
        if (this.db.prepare("SELECT 1 FROM chapter_review_runs WHERE chapter_id = ? AND active = 1;").get(request.chapterId)) {
          throw new Error("本章校审尚未结束");
        }
        this.promote(request.novelId, request.chapterId, document.id, base.id, true, outputDir);
      }
      return this.getDocument(document.id)!;
    }).immediate();
  }

  get database(): Database {
    return this.db;
  }

  /**
   * 登记章正文元数据并绑定章节点（事务原子）：校验目标为该小说的 chapter 节点、
   * 尚无正文（一章一份）且 filePath 非空；
   * 同事务 UPDATE outlines 回写 document_id + status='completed'。
   */
  saveChapterDocument(
    novelId: string,
    chapterNodeId: string,
    filePath: string,
    wordCount: number,
    styleScore: number | null = null,
  ): Document {
    const chapter = this.requireChapter(novelId, chapterNodeId);
    if (
      this.db.prepare("SELECT 1 FROM documents WHERE chapter_id = ? AND is_current = 1;").get(chapterNodeId)
    ) {
      throw new Error(`章「${chapter.name}」已有正文，请走重新生成`);
    }
    const validated = this.validatePayload(filePath, wordCount, styleScore);
    const insert = this.db.transaction(() => {
      this.insertDocumentRow(novelId, chapterNodeId, validated);
      this.bindChapterNode(chapterNodeId);
    });
    insert();
    return this.getDocumentByChapterOrThrow(chapterNodeId);
  }

  /**
   * 已有调用方的当前版替换（事务原子）：保留旧行 → 插新行 →
   * 同事务 UPDATE outlines 回写 document_id + status='completed'；
   * 无旧行时等同首次保存。目标校验同 save（不拒已有正文）。
   * 文件由调用方先写。本方法保证库行原子切换。
   */
  replaceChapterDocument(
    novelId: string,
    chapterNodeId: string,
    filePath: string,
    wordCount: number,
    styleScore: number | null = null,
  ): Document {
    this.requireChapter(novelId, chapterNodeId);
    const validated = this.validatePayload(filePath, wordCount, styleScore);
    const replace = this.db.transaction(() => {
      this.db.prepare("UPDATE documents SET is_current = 0 WHERE chapter_id = ? AND is_current = 1;").run(chapterNodeId);
      this.insertDocumentRow(novelId, chapterNodeId, validated);
      this.bindChapterNode(chapterNodeId);
    });
    replace();
    return this.getDocumentByChapterOrThrow(chapterNodeId);
  }

  /** 按正文 ID 保存手动状态。重生成会替换 ID，迟到的请求无法应用到新稿。 */
  setDocumentStatus(novelId: string, documentId: string, status: DocumentStatus): DocumentStatus {
    const value = documentStatusSchema.parse(status);
    const { changes } = this.db.prepare(`
      INSERT INTO document_statuses (document_id, status)
      SELECT id, ? FROM documents WHERE novel_id = ? AND id = ? AND is_current = 1
      ON CONFLICT (document_id) DO UPDATE SET status = excluded.status;
    `).run(value, novelId, documentId);
    if (changes === 0) throw new Error("找不到要更新的正文，可能已被替换。请刷新后重试。");
    return value;
  }

  /**
   * 手动编辑保存（草稿 / 定稿可编辑；历史兼容入口）：与作者修订提交共用同一事务语义，
   * **不改写已登记的正文版本**——新建一个人工修订版本并提升为当前版，旧版正文、引文与
   * 问题快照保持可回溯（原地覆盖会让审校引文指向已变更的文本，原稿从历史里消失）。
   * 本章校审进行中同样拒绝保存（校审写锁），避免校审期间正文被改写。
   *
   * 新版本沿用基版的草稿 / 定稿状态与生成时间（`updated_at` 的语义是「正文生成时间」，
   * 章卡「迁移计划已更新」提示以它为基准，手动改字不应清掉提示）；文风评分置 NULL——
   * 正文已被改写，审校时的分数不再代表当前内容。内容与当前版完全一致时不建新版本。
   *
   * 返回保存后的当前正文 ID 与修订号：内容有变化时 ID 是新版本的 ID。
   *
   * immediate 事务内「校验正文行 + 校审写锁 → 新建版本文件与库行 → 提升当前版 +
   * 继承问题快照」一起提交：与其他进程的写入串行，任一环节失败整体回滚并清理新文件。
   */
  updateDocumentContent(
    novelId: string,
    documentId: string,
    content: string,
    outputDir: string = OUTPUT_DIR,
  ): DocumentSaved {
    if (content.trim().length === 0) {
      throw new Error("正文不能为空。");
    }
    const wordCount = documentSchema.shape.wordCount.parse(countWords(content));
    const created: { filePath?: string } = {};
    try {
      const saved = this.db.transaction(() => {
        const base = this.requireEditable(novelId, documentId);
        if (this.db.prepare("SELECT 1 FROM chapter_review_runs WHERE chapter_id = ? AND active = 1;").get(base.chapter_id)) {
          throw new Error("本章校审尚未结束，请先完成校审");
        }
        const current = readDocumentArtifact(base.file_path, outputDir);
        if (current === null) throw new Error("正文文件不存在或无法读取。");
        if (current === content) {
          return { id: base.id, wordCount, revision: base.revision };
        }
        // 与 editRevision 的 stage + commit 共用同一套版本语义：新版本作为暂存行，
        // 提升为当前版后连同问题快照（未勾选任何修复）一起生效
        const sessionId = generateUuidV7();
        const chapter = this.requireChapter(novelId, base.chapter_id);
        const part = this.db.prepare(`
          SELECT part.name FROM outlines chapter JOIN outlines act ON act.id = chapter.parent_id
          JOIN outlines part ON part.id = act.parent_id WHERE chapter.id = ?;
        `).get(base.chapter_id) as { name: string } | null;
        const document = this.createRevision({
          id: generateUuidV7(), novelId, chapterId: base.chapter_id, parentId: base.id, source: "manual",
          ownerId: sessionId, content, outputDir,
          path: { novelId, partName: part?.name ?? "未分部", chapterName: chapter.name },
        });
        created.filePath = document.filePath;
        this.db.prepare("INSERT INTO document_edit_sessions VALUES (?, ?, ?, 'committed');")
          .run(sessionId, base.chapter_id, base.id);
        this.promote(novelId, base.chapter_id, document.id, base.id, false, outputDir);
        const tracked = this.db.prepare("SELECT issue_id, status FROM document_review_issues WHERE document_id = ?;")
          .all(base.id) as { issue_id: string; status: string }[];
        const insert = this.db.prepare("INSERT INTO document_review_issues VALUES (?, ?, ?);");
        for (const issue of tracked) insert.run(document.id, issue.issue_id, issue.status);
        return { id: document.id, wordCount: document.wordCount, revision: document.revision };
      }).immediate();
      return documentSavedSchema.parse(saved);
    } catch (error) {
      // 事务已回滚而新文件已落盘（同事务后续步骤失败）：清理，避免留下无主版本文件
      if (created.filePath !== undefined && !this.getDocumentByPath(created.filePath)) {
        removeDocumentArtifact(created.filePath, outputDir);
      }
      throw error;
    }
  }

  /** 按登记路径判断版本行是否仍在（失败清理时用） */
  private getDocumentByPath(filePath: string): string | undefined {
    const row = this.db.prepare("SELECT id FROM documents WHERE file_path = ?;").get(filePath) as { id: string } | null;
    return row?.id;
  }

  /** 编辑保存的目标校验（调用方在写锁内调用）：正文存在且属于该小说、状态不是已发布；
   *  返回行供取登记的 file_path */
  private requireEditable(novelId: string, documentId: string): DocumentRow {
    const row = this.db
      .prepare(`${SELECT_SQL} WHERE documents.id = ?;`)
      .get(documentId) as DocumentRow | null;
    if (!row || row.novel_id !== novelId || row.is_current !== 1) {
      throw new Error("找不到要编辑的正文，可能已被替换。请刷新后重试。");
    }
    if ((row.status ?? "draft") === "published") {
      throw new Error("已发布的正文不可编辑，请先把正文状态改为草稿或定稿。");
    }
    return row;
  }

  /** 章节点存在性 / 归属 / 类型校验（save 与 replace 共用），返回行供错误文案取章名 */
  private requireChapter(novelId: string, chapterNodeId: string): ChapterRow {
    const chapter = this.db
      .prepare("SELECT novel_id, type, name FROM outlines WHERE id = ?;")
      .get(chapterNodeId) as ChapterRow | null;
    if (!chapter || chapter.novel_id !== novelId) {
      throw new Error(`章节节点不存在或不属于该小说：${chapterNodeId}`);
    }
    if (chapter.type !== "chapter") {
      throw new Error(`所选节点不是章（类型为 ${chapter.type}），无法保存正文：${chapter.name}`);
    }
    return chapter;
  }

  /** filePath 非空、字数与文风评分经 schema 校验（save 与 replace 共用） */
  private validatePayload(filePath: string, wordCount: number, styleScore: number | null) {
    return documentSchema.pick({ filePath: true, wordCount: true, styleScore: true }).parse({
      filePath,
      wordCount,
      styleScore,
    });
  }

  private insertDocumentRow(
    novelId: string,
    chapterNodeId: string,
    validated: { filePath: string; wordCount: number; styleScore: number | null },
  ): void {
    const id = generateUuidV7();
    const now = new Date().toISOString();
    this.db
      .prepare(`INSERT INTO documents (${COLUMNS}, revision, is_current, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'generated');`)
      .run(
        id,
        novelId,
        chapterNodeId,
        validated.filePath,
        validated.wordCount,
        validated.styleScore,
        now,
        now,
        this.nextRevision(chapterNodeId),
      );
  }

  private bindChapterNode(chapterNodeId: string): void {
    this.db
      .prepare(
        "UPDATE outlines SET document_id = (SELECT id FROM documents WHERE chapter_id = ? AND is_current = 1), status = 'completed', updated_at = ? WHERE id = ?;",
      )
      .run(chapterNodeId, new Date().toISOString(), chapterNodeId);
  }

  /** 按章节点取正文元数据；无记录返回 undefined */
  getDocumentByChapter(chapterNodeId: string): Document | undefined {
    const row = this.db
      .prepare(`${SELECT_SQL} WHERE documents.chapter_id = ? AND is_current = 1;`)
      .get(chapterNodeId) as DocumentRow | null;
    return row ? rowToDocument(row) : undefined;
  }

  /** 某本小说的全部正文元数据（章节点预览按 chapterId 取用，内容由查询层读文件） */
  listDocuments(novelId: string, includeHistory = false): Document[] {
    const rows = this.db.prepare(`${SELECT_SQL} WHERE documents.novel_id = ? AND (? OR is_current = 1) ORDER BY documents.chapter_id, revision;`)
      .all(novelId, Number(includeHistory)) as DocumentRow[];
    return rows.map(rowToDocument);
  }

  close(): void {
    this.db.close();
  }

  private getDocumentByChapterOrThrow(chapterNodeId: string): Document {
    const document = this.getDocumentByChapter(chapterNodeId);
    if (!document) {
      throw new Error(`正文写入后读取失败（章节点 ${chapterNodeId}）`);
    }
    return document;
  }
}

let defaultStore: DocumentStore | undefined;

/** 默认全局 store（懒加载，与其他 store 共享默认数据库连接） */
export function getDefaultDocumentStore(): DocumentStore {
  defaultStore ??= new DocumentStore(getDefaultDatabase());
  return defaultStore;
}
