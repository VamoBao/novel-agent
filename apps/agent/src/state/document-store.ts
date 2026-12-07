import type { Database } from "bun:sqlite";
import {
  documentSavedSchema,
  documentSchema,
  documentStatusSchema,
  type Document,
  type DocumentSaved,
  type DocumentStatus,
} from "@novel/shared";
import { DEFAULT_DB_PATH, getDefaultDatabase, openDatabase } from "./db";
import { generateUuidV7 } from "./id";
import { OUTPUT_DIR } from "../output/outline-writer";
import { countWords, overwriteDocumentArtifact } from "../output/document-writer";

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
  });
}

/**
 * 章节正文持久化（元数据）：documents 表一章一份（chapter_id 唯一索引保证），
 * **正文内容存文件系统**（output/document-writer 写 `<output>/<小说ID>/<部名>/<章名>.md`），
 * 库内保存 file_path、字数和作者手动标记的状态，历史相对路径由读取层兼容。
 * `saveChapterDocument` 单事务完成「插入元数据 + 章节点回写 document_id 并置
 * status=completed」——文件先写、库后入（由工作流编排，库失败时回滚删除文件），
 * 两处指向同一份文件。手动编辑经 `updateDocumentContent` 原地覆盖文件并更新字数
 * （正文 ID、状态与生成时间不变，文件与库行一起成功或一起保持原样）。
 */
export class DocumentStore {
  /** 共享数据库连接构造（与其他 store 同库不同表） */
  constructor(private readonly db: Database) {}

  static open(path: string = DEFAULT_DB_PATH): DocumentStore {
    return new DocumentStore(openDatabase(path));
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
      this.db.prepare("SELECT 1 FROM documents WHERE chapter_id = ?;").get(chapterNodeId)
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
   * 重新生成场景的覆盖替换（事务原子）：删旧 documents 行 → 插新行 →
   * 同事务 UPDATE outlines 回写 document_id + status='completed'；
   * 无旧行时等同首次保存。目标校验同 save（不拒已有正文）。
   * 新旧文件的清理时序由调用方编排（新文件先写、事务提交后删旧文件、
   * 失败回滚删新文件——本方法只保证库行原子切换）。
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
      this.db.prepare("DELETE FROM documents WHERE chapter_id = ?;").run(chapterNodeId);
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
      SELECT id, ? FROM documents WHERE novel_id = ? AND id = ?
      ON CONFLICT (document_id) DO UPDATE SET status = excluded.status;
    `).run(value, novelId, documentId);
    if (changes === 0) throw new Error("找不到要更新的正文，可能已被替换。请刷新后重试。");
    return value;
  }

  /**
   * 手动编辑保存（草稿 / 定稿可编辑）：原地覆盖正文文件并更新字数。正文 ID、作者标记的
   * 状态与 `updated_at` 均不变——`updated_at` 的语义是「正文生成时间」，章卡「迁移计划
   * 已更新」提示以它为基准，手动改字不应清掉提示。
   * 文风评分一并清空（style_score = NULL）：正文已被改写，审校时的分数不再代表当前内容，
   * 章卡据 NULL 不再展示；重新生成会写入与新正文匹配的分数。
   *
   * 校验（任一失败抛可读错误、零写入）：正文存在且属于该小说、状态不是已发布、内容不是
   * 纯空白、正文文件仍在登记的位置。
   *
   * immediate 事务内「校验正文行 → 覆盖文件 → 更新字数」一起提交：行校验落在写锁内，
   * 与其他进程的写入（如重新生成删旧行插新行）串行——轮到本事务时行要么仍在、要么
   * 已被替换而拒绝。文件写入失败则事务回滚、原文件不动；库更新失败则事务回滚并把
   * 文件还原为保存前内容——任一环节失败，旧正文的文件与库行都保持原样。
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
    /** 文件已被换成新内容的凭据：失败时据此判断是否需要还原 */
    const replaced: { filePath?: string; previous?: string } = {};
    try {
      // transaction(fn).immediate() 即「以 BEGIN IMMEDIATE 执行」，不是配置后再调用
      this.db.transaction(() => {
        const document = this.requireEditable(novelId, documentId);
        replaced.previous = overwriteDocumentArtifact(document.file_path, content, outputDir);
        replaced.filePath = document.file_path;
        this.db
          .prepare("UPDATE documents SET word_count = ?, style_score = NULL WHERE id = ?;")
          .run(wordCount, documentId);
      }).immediate();
    } catch (error) {
      if (replaced.filePath !== undefined && replaced.previous !== undefined) {
        // 文件已换成新内容而库行回滚：还原旧正文，保持文件与库行一致
        try {
          overwriteDocumentArtifact(replaced.filePath, replaced.previous, outputDir);
        } catch (restoreError) {
          const reason = error instanceof Error ? error.message : String(error);
          throw new Error(`保存失败（${reason}），且旧正文还原未成功——请先备份正文文件再重试`, {
            cause: restoreError,
          });
        }
      }
      throw error;
    }
    return documentSavedSchema.parse({ id: documentId, wordCount });
  }

  /** 编辑保存的目标校验（调用方在写锁内调用）：正文存在且属于该小说、状态不是已发布；
   *  返回行供取登记的 file_path */
  private requireEditable(novelId: string, documentId: string): DocumentRow {
    const row = this.db
      .prepare(`${SELECT_SQL} WHERE documents.id = ?;`)
      .get(documentId) as DocumentRow | null;
    if (!row || row.novel_id !== novelId) {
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
      .prepare(`INSERT INTO documents (${COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?);`)
      .run(
        id,
        novelId,
        chapterNodeId,
        validated.filePath,
        validated.wordCount,
        validated.styleScore,
        now,
        now,
      );
  }

  private bindChapterNode(chapterNodeId: string): void {
    this.db
      .prepare(
        "UPDATE outlines SET document_id = (SELECT id FROM documents WHERE chapter_id = ?), status = 'completed', updated_at = ? WHERE id = ?;",
      )
      .run(chapterNodeId, new Date().toISOString(), chapterNodeId);
  }

  /** 按章节点取正文元数据；无记录返回 undefined */
  getDocumentByChapter(chapterNodeId: string): Document | undefined {
    const row = this.db
      .prepare(`${SELECT_SQL} WHERE documents.chapter_id = ?;`)
      .get(chapterNodeId) as DocumentRow | null;
    return row ? rowToDocument(row) : undefined;
  }

  /** 某本小说的全部正文元数据（章节点预览按 chapterId 取用，内容由查询层读文件） */
  listDocuments(novelId: string): Document[] {
    const rows = this.db.prepare(`${SELECT_SQL} WHERE documents.novel_id = ? ORDER BY documents.chapter_id;`)
      .all(novelId) as DocumentRow[];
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
