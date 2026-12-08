import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { countWords } from "../output/document-writer";
import { openDatabase } from "./db";
import { DocumentStore } from "./document-store";
import { NovelStore } from "./novel-store";
import { OutlineStore } from "./outline-store";

/**
 * DocumentStore 单元测试（元数据形态：正文内容存文件、库内只留 file_path 与字数）：
 * 临时目录 SQLite 上验证保存绑定事务（元数据入库 + 章节点 document_id 回写 +
 * status=completed）、一章一份 / 节点类型 / 归属校验、路径批量更新与整本删除级联。
 */

const NOVEL_ID = "aaaaaaaa-0000-7000-8000-0000000000a0";
const OTHER_NOVEL_ID = "aaaaaaaa-0000-7000-8000-0000000000a1";

interface TestContext {
  novelStore: NovelStore;
  outlineStore: OutlineStore;
  documentStore: DocumentStore;
  actNodeId: string;
  chapterNodeId: string;
  secondChapterNodeId: string;
  partNodeId: string;
  close: () => string;
}

async function setupDb(): Promise<TestContext> {
  const dir = await mkdtemp(join(tmpdir(), "novel-document-"));
  const db = openDatabase(join(dir, "test.db"));
  const novelStore = new NovelStore(db);
  const outlineStore = new OutlineStore(db);
  const documentStore = new DocumentStore(db);
  novelStore.createNovel({ id: NOVEL_ID, name: "灵脉拾遗" });
  novelStore.createNovel({ id: OTHER_NOVEL_ID });
  const [part, act] = outlineStore.saveOutlineTree(NOVEL_ID, [
    {
      name: "第一部",
      summary: "灵脉断绝，少年拾遗",
      acts: [{ name: "第一幕", summary: "市集风波", keyPlotPoints: ["拾得灵脉碎片"] }],
    },
  ]);
  const chapters = outlineStore.saveChapters(NOVEL_ID, act!.id, [
    { name: "第一章", summary: "少年在市集拾得碎片" },
    { name: "第二章", summary: "宗门来人追查" },
  ]);
  return {
    novelStore,
    outlineStore,
    documentStore,
    partNodeId: part!.id,
    actNodeId: act!.id,
    chapterNodeId: chapters[0]!.id,
    secondChapterNodeId: chapters[1]!.id,
    close: () => {
      db.close();
      return dir;
    },
  };
}

describe("DocumentStore", () => {
  const closeFixtures: (() => string)[] = [];
  afterAll(async () => {
    const dirs = closeFixtures.splice(0).map((close) => close());
    Bun.gc(true);
    for (const dir of dirs) await rm(dir, { recursive: true, force: true });
  });

  test("保存元数据：单事务入库 + 章节点绑定 document_id 并置 completed", async () => {
    const ctx = await setupDb();
    closeFixtures.push(ctx.close);

    const filePath = join("灵脉拾遗", "第一部", "第一章.md");
    const document = ctx.documentStore.saveChapterDocument(
      NOVEL_ID,
      ctx.chapterNodeId,
      filePath,
      24,
    );

    expect(document.novelId).toBe(NOVEL_ID);
    expect(document.chapterId).toBe(ctx.chapterNodeId);
    expect(document.filePath).toBe(filePath);
    expect(document.wordCount).toBe(24);
    expect(document.status).toBe("draft");

    // 章节点回写：document_id 指向正文主键、状态计划中 → 写作完成
    const chapter = ctx.outlineStore.getOutlineNode(ctx.chapterNodeId)!;
    expect(chapter.node.documentId).toBe(document.id);
    expect(chapter.node.status).toBe("completed");

    // getDocumentByChapter / listDocuments 读回一致
    expect(ctx.documentStore.getDocumentByChapter(ctx.chapterNodeId)?.id).toBe(document.id);
    expect(ctx.documentStore.listDocuments(NOVEL_ID)).toHaveLength(1);
  });

  test("一章一份：同章重复保存被拒绝（可读错误）", async () => {
    const ctx = await setupDb();
    closeFixtures.push(ctx.close);
    ctx.documentStore.saveChapterDocument(NOVEL_ID, ctx.chapterNodeId, "a/b/c.md", 9);
    expect(() =>
      ctx.documentStore.saveChapterDocument(NOVEL_ID, ctx.chapterNodeId, "a/b/c-2.md", 9),
    ).toThrow("已有正文");
  });

  test("目标校验：不存在 / 异小说 / 非章节点（幕与部）均报可读错误", async () => {
    const ctx = await setupDb();
    closeFixtures.push(ctx.close);

    expect(() =>
      ctx.documentStore.saveChapterDocument(NOVEL_ID, "ffffffff-0000-7000-8000-0000000000f1", "a.md", 1),
    ).toThrow("章节节点不存在或不属于该小说");

    expect(() =>
      ctx.documentStore.saveChapterDocument(OTHER_NOVEL_ID, ctx.chapterNodeId, "a.md", 1),
    ).toThrow("章节节点不存在或不属于该小说");

    expect(() =>
      ctx.documentStore.saveChapterDocument(NOVEL_ID, ctx.actNodeId, "a.md", 1),
    ).toThrow("不是章");
    expect(() =>
      ctx.documentStore.saveChapterDocument(NOVEL_ID, ctx.partNodeId, "a.md", 1),
    ).toThrow("不是章");
  });

  test("空路径被 schema 拒绝（file_path 必须非空）", async () => {
    const ctx = await setupDb();
    closeFixtures.push(ctx.close);
    expect(() => ctx.documentStore.saveChapterDocument(NOVEL_ID, ctx.chapterNodeId, "", 1)).toThrow();
    // 失败后章节点不残留绑定
    const chapter = ctx.outlineStore.getOutlineNode(ctx.chapterNodeId)!;
    expect(chapter.node.documentId).toBeNull();
    expect(ctx.documentStore.listDocuments(NOVEL_ID)).toHaveLength(0);
  });

  test("另一章可独立保存（幕下多章各自一份正文）", async () => {
    const ctx = await setupDb();
    closeFixtures.push(ctx.close);
    ctx.documentStore.saveChapterDocument(NOVEL_ID, ctx.chapterNodeId, "n/p/1.md", 6);
    const second = ctx.documentStore.saveChapterDocument(
      NOVEL_ID,
      ctx.secondChapterNodeId,
      "n/p/2.md",
      6,
    );
    expect(second.chapterId).toBe(ctx.secondChapterNodeId);
    expect(ctx.documentStore.listDocuments(NOVEL_ID)).toHaveLength(2);
  });

  test("file_path 落库为传入原值（绝对路径语义由调用方保证），空路径被拒绝", async () => {
    const ctx = await setupDb();
    closeFixtures.push(ctx.close);
    const absolute = join(tmpdir(), "novel-docs", "novel-id", "部", "章.md");
    const saved = ctx.documentStore.saveChapterDocument(NOVEL_ID, ctx.chapterNodeId, absolute, 6);
    expect(saved.filePath).toBe(absolute);
    expect(ctx.documentStore.getDocumentByChapter(ctx.chapterNodeId)!.filePath).toBe(absolute);

    expect(() =>
      ctx.documentStore.saveChapterDocument(NOVEL_ID, ctx.secondChapterNodeId, "", 6),
    ).toThrow();
  });

  test("整本删除级联清理正文元数据（deleteNovel 单事务）", async () => {
    const ctx = await setupDb();
    closeFixtures.push(ctx.close);
    ctx.documentStore.saveChapterDocument(NOVEL_ID, ctx.chapterNodeId, "n/p/章.md", 8);
    ctx.novelStore.deleteNovel(NOVEL_ID);
    expect(ctx.documentStore.listDocuments(NOVEL_ID)).toHaveLength(0);
  });

  test("replaceChapterDocument：覆盖替换旧行（行数仍 1、章节点绑定新行）", async () => {
    const ctx = await setupDb();
    closeFixtures.push(ctx.close);
    const old = ctx.documentStore.saveChapterDocument(NOVEL_ID, ctx.chapterNodeId, "n/p/第一章.md", 30);
    const other = ctx.documentStore.saveChapterDocument(NOVEL_ID, ctx.secondChapterNodeId, "n/p/第二章.md", 20);

    expect(() => ctx.documentStore.setDocumentStatus(OTHER_NOVEL_ID, old.id, "final")).toThrow("找不到");
    expect(ctx.documentStore.setDocumentStatus(NOVEL_ID, old.id, "final")).toBe("final");
    expect(ctx.documentStore.getDocumentByChapter(ctx.chapterNodeId)).toEqual({ ...old, status: "final" });
    expect(ctx.documentStore.setDocumentStatus(NOVEL_ID, old.id, "published")).toBe("published");
    expect(ctx.documentStore.getDocumentByChapter(ctx.chapterNodeId)).toEqual({ ...old, status: "published" });
    expect(ctx.documentStore.getDocumentByChapter(ctx.secondChapterNodeId)).toEqual(other);

    const replaced = ctx.documentStore.replaceChapterDocument(
      NOVEL_ID,
      ctx.chapterNodeId,
      "n/p/第一章-2.md",
      42,
    );

    // 原章正文换成新记录，另一章仍独立存在。
    expect(replaced.id).not.toBe(old.id);
    expect(replaced.filePath).toBe("n/p/第一章-2.md");
    expect(replaced.wordCount).toBe(42);
    expect(replaced.status).toBe("draft");
    expect(() => ctx.documentStore.setDocumentStatus(NOVEL_ID, old.id, "published")).toThrow("找不到");
    expect(ctx.documentStore.listDocuments(NOVEL_ID)).toHaveLength(2);
    expect(ctx.documentStore.getDocumentByChapter(ctx.chapterNodeId)!.id).toBe(replaced.id);
    // 章节点绑定指向新行、状态保持 completed
    const chapter = ctx.outlineStore.getOutlineNode(ctx.chapterNodeId)!;
    expect(chapter.node.documentId).toBe(replaced.id);
    expect(chapter.node.status).toBe("completed");
  });

  test("replaceChapterDocument：无旧行时等同首次保存", async () => {
    const ctx = await setupDb();
    closeFixtures.push(ctx.close);
    const saved = ctx.documentStore.replaceChapterDocument(
      NOVEL_ID,
      ctx.chapterNodeId,
      "n/p/第一章.md",
      20,
    );
    expect(ctx.documentStore.listDocuments(NOVEL_ID)).toHaveLength(1);
    const chapter = ctx.outlineStore.getOutlineNode(ctx.chapterNodeId)!;
    expect(chapter.node.documentId).toBe(saved.id);
    expect(chapter.node.status).toBe("completed");
  });

  test("replaceChapterDocument：目标校验同 save（不存在 / 异小说 / 非章节点 / 空路径）", async () => {
    const ctx = await setupDb();
    closeFixtures.push(ctx.close);
    ctx.documentStore.saveChapterDocument(NOVEL_ID, ctx.chapterNodeId, "n/p/第一章.md", 30);

    expect(() =>
      ctx.documentStore.replaceChapterDocument(NOVEL_ID, "ffffffff-0000-7000-8000-0000000000f9", "a.md", 1),
    ).toThrow("章节节点不存在或不属于该小说");
    expect(() =>
      ctx.documentStore.replaceChapterDocument(OTHER_NOVEL_ID, ctx.chapterNodeId, "a.md", 1),
    ).toThrow("章节节点不存在或不属于该小说");
    expect(() =>
      ctx.documentStore.replaceChapterDocument(NOVEL_ID, ctx.actNodeId, "a.md", 1),
    ).toThrow("不是章");
    expect(() =>
      ctx.documentStore.replaceChapterDocument(NOVEL_ID, ctx.chapterNodeId, "", 1),
    ).toThrow();

    // 校验失败不破坏既有正文行与绑定
    expect(ctx.documentStore.getDocumentByChapter(ctx.chapterNodeId)!.filePath).toBe("n/p/第一章.md");
    const chapter = ctx.outlineStore.getOutlineNode(ctx.chapterNodeId)!;
    expect(chapter.node.status).toBe("completed");
  });
});

describe("DocumentStore.updateDocumentContent（手动编辑保存）", () => {
  const tempDirs: string[] = [];
  afterAll(async () => {
    Bun.gc(true);
    for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
  });

  const ORIGINAL = "旧正文第一段。\n\n旧正文第二段。";

  /** 临时库 + 输出目录 + 一份已生成的草稿正文（登记绝对路径）；库句柄可在用例内关闭重开 */
  async function editableFixture(): Promise<{
    filePath: string;
    outputDir: string;
    document: { id: string; wordCount: number };
    chapterNodeId: string;
    store: () => DocumentStore;
    raw: () => ReturnType<typeof openDatabase>;
    reopen: () => DocumentStore;
    close: () => void;
  }> {
    const dir = await mkdtemp(join(tmpdir(), "novel-document-edit-"));
    tempDirs.push(dir);
    const dbPath = join(dir, "test.db");
    const outputDir = join(dir, "output");
    let db = openDatabase(dbPath);
    const outlineStore = new OutlineStore(db);
    new NovelStore(db).createNovel({ id: NOVEL_ID });
    const [, act] = outlineStore.saveOutlineTree(NOVEL_ID, [
      { name: "第一部", summary: "灵脉断绝", acts: [{ name: "第一幕", summary: "市集风波", keyPlotPoints: ["拾得灵脉碎片"] }] },
    ]);
    const chapters = outlineStore.saveChapters(NOVEL_ID, act!.id, [
      { name: "第一章", summary: "少年在市集拾得碎片" },
      { name: "第二章", summary: "宗门来人追查" },
    ]);
    const filePath = join(outputDir, "第一章.md");
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, ORIGINAL);
    const document = new DocumentStore(db).saveChapterDocument(
      NOVEL_ID,
      chapters[0]!.id,
      filePath,
      countWords(ORIGINAL),
    );
    return {
      filePath,
      outputDir,
      document: { id: document.id, wordCount: document.wordCount },
      chapterNodeId: chapters[0]!.id,
      store: () => new DocumentStore(db),
      raw: () => db,
      // 关闭并以新连接重新打开库：断点后据此断言真正落盘的状态
      reopen: () => {
        db.close();
        db = openDatabase(dbPath);
        return new DocumentStore(db);
      },
      close: () => db.close(),
    };
  }

  test("保存成功：新建人工修订版并提升为当前，旧版保留可回溯；状态与生成时间沿用", async () => {
    const f = await editableFixture();
    const before = f.store().getDocumentByChapter(f.chapterNodeId)!;
    const edited = "新正文第一段。\n\n新正文第二段。";
    const reopened = f.reopen();
    const saved = reopened.updateDocumentContent(NOVEL_ID, f.document.id, edited, f.outputDir);
    // 返回保存后的当前正文：新版本 ID 与修订号
    expect(saved.id).not.toBe(f.document.id);
    expect(saved).toEqual({ id: saved.id, revision: before.revision + 1, wordCount: countWords(edited) });
    const current = reopened.getDocumentByChapter(f.chapterNodeId)!;
    expect(current.id).toBe(saved.id);
    expect(current.revision).toBe(before.revision + 1);
    // 新版本沿用基版的作者状态与生成时间；旧版正文文件与行都保留
    expect(current).toMatchObject({ status: before.status, updatedAt: before.updatedAt, styleScore: null });
    expect(readFileSync(current.filePath, "utf8")).toBe(edited);
    expect(readFileSync(before.filePath, "utf8")).toBe(ORIGINAL);
    expect(reopened.getDocument(before.id)).toMatchObject({ revision: before.revision, isCurrent: false });

    reopened.setDocumentStatus(NOVEL_ID, saved.id, "final");
    const next = reopened.updateDocumentContent(NOVEL_ID, saved.id, "定稿后的修改", f.outputDir);
    expect(next.id).not.toBe(saved.id);
    expect(reopened.getDocumentByChapter(f.chapterNodeId)).toMatchObject({
      status: "final",
      wordCount: countWords("定稿后的修改"),
      updatedAt: before.updatedAt,
    });
    f.close();
  });

  test("内容与当前版一致：不建新版本，返回当前正文 ID 与修订号", async () => {
    const f = await editableFixture();
    const before = f.store().getDocumentByChapter(f.chapterNodeId)!;
    expect(f.store().updateDocumentContent(NOVEL_ID, before.id, ORIGINAL, f.outputDir)).toEqual({
      id: before.id,
      revision: before.revision,
      wordCount: countWords(ORIGINAL),
    });
    expect(f.store().listDocuments(NOVEL_ID, true)).toHaveLength(1);
    f.close();
  });

  test("校审进行中拒绝保存（与修订提交共用校审写锁）", async () => {
    const f = await editableFixture();
    f.raw().exec(`
      INSERT INTO chapter_review_runs (id, chapter_id, active, state)
      VALUES ('active-run', '${f.chapterNodeId}', 1, '{}');
    `);
    expect(() => f.store().updateDocumentContent(NOVEL_ID, f.document.id, "校审中改写", f.outputDir)).toThrow(
      "本章校审尚未结束",
    );
    expect(readFileSync(f.filePath, "utf8")).toBe(ORIGINAL);
    expect(f.store().listDocuments(NOVEL_ID, true)).toHaveLength(1);
    f.close();
  });

  test("保存成功：审校评分一并清空（正文已被改写，旧分数不再代表当前内容）", async () => {
    const f = await editableFixture();
    // 先造一份带评分的正文（模拟生成时启用参考文风、审校给出 83 分）
    f.store().replaceChapterDocument(NOVEL_ID, f.chapterNodeId, f.filePath, f.document.wordCount, 83);
    const scored = f.store().getDocumentByChapter(f.chapterNodeId)!;
    expect(scored.styleScore).toBe(83);

    const edited = "手动改写后的正文。";
    f.store().updateDocumentContent(NOVEL_ID, scored.id, edited, f.outputDir);
    // 库内评分置 NULL（章卡据 null 不展示），字数随新正文更新
    expect(f.store().getDocumentByChapter(f.chapterNodeId)).toMatchObject({
      styleScore: null,
      wordCount: countWords(edited),
    });
    f.close();
  });

  test("校验拒绝：已发布 / 不存在 / 异小说 / 纯空白 / 文件缺失——均零写入", async () => {
    const f = await editableFixture();
    const expectUntouched = () => {
      expect(readFileSync(f.filePath, "utf8")).toBe(ORIGINAL);
      expect(f.store().getDocumentByChapter(f.chapterNodeId)!.wordCount).toBe(f.document.wordCount);
    };
    f.store().setDocumentStatus(NOVEL_ID, f.document.id, "published");
    expect(() => f.store().updateDocumentContent(NOVEL_ID, f.document.id, "改动", f.outputDir)).toThrow(
      "已发布的正文不可编辑",
    );
    expectUntouched();
    f.store().setDocumentStatus(NOVEL_ID, f.document.id, "draft");
    expect(() => f.store().updateDocumentContent(NOVEL_ID, "no-such-document", "改动", f.outputDir)).toThrow(
      "找不到要编辑的正文",
    );
    expect(() => f.store().updateDocumentContent(OTHER_NOVEL_ID, f.document.id, "改动", f.outputDir)).toThrow(
      "找不到要编辑的正文",
    );
    for (const blank of ["", "   ", "\n\n\t"]) {
      expect(() => f.store().updateDocumentContent(NOVEL_ID, f.document.id, blank, f.outputDir)).toThrow(
        "正文不能为空",
      );
    }
    expectUntouched();
    // 正文文件被移走：不在登记路径重建，库行不动
    rmSync(f.filePath);
    expect(() => f.store().updateDocumentContent(NOVEL_ID, f.document.id, "改动", f.outputDir)).toThrow(
      "正文文件不存在或无法读取",
    );
    expect(readdirSync(dirname(f.filePath))).toEqual([]);
    expect(f.store().getDocumentByChapter(f.chapterNodeId)!.wordCount).toBe(f.document.wordCount);
    f.close();
  });

  test.skipIf(process.platform === "win32")(
    "断点：文件写入失败 → 事务回滚；重新打开库断言库行与文件均为旧正文",
    async () => {
      const f = await editableFixture();
      const folder = dirname(f.filePath);
      chmodSync(folder, 0o500);
      let failure: unknown;
      try {
        f.store().updateDocumentContent(NOVEL_ID, f.document.id, "新正文", f.outputDir);
      } catch (error) {
        failure = error;
      }
      chmodSync(folder, 0o700);
      expect(failure).toBeInstanceOf(Error);
      const reopened = f.reopen();
      expect(reopened.getDocumentByChapter(f.chapterNodeId)!.id).toBe(f.document.id);
      expect(readFileSync(f.filePath, "utf8")).toBe(ORIGINAL);
      expect(readdirSync(folder)).toEqual(["第一章.md"]);
      // 目录恢复可写后重试成功：新建版本文件，旧版文件保持原样
      const saved = reopened.updateDocumentContent(NOVEL_ID, f.document.id, "新正文", f.outputDir);
      expect(readFileSync(reopened.getDocument(saved.id)!.filePath, "utf8")).toBe("新正文");
      expect(readFileSync(f.filePath, "utf8")).toBe(ORIGINAL);
      f.close();
    },
  );

  test.each([
    ["默认草稿 → 定稿", null, "final"], ["草稿 → 定稿", "draft", "final"], ["定稿 → 草稿", "final", "draft"],
  ] as const)("%s：提交继承基版最新状态", async (_transition, initialStatus, currentStatus) => {
    const f = await editableFixture();
    const base = f.store().getDocumentByChapter(f.chapterNodeId)!;
    const identity = { novelId: NOVEL_ID, baseId: base.id, sessionId: crypto.randomUUID() };
    try {
      if (initialStatus) f.store().setDocumentStatus(NOVEL_ID, base.id, initialStatus);
      const staged = f.store().editRevision({ ...identity, action: "stage", text: "暂存时的正文。" }, f.outputDir)!;
      expect(f.store().getDocument(staged.id)?.status).toBe(initialStatus ?? "draft");
      f.store().setDocumentStatus(NOVEL_ID, base.id, currentStatus);
      f.store().editRevision({ ...identity, action: "commit", revisionId: staged.id, fixedIds: [] }, f.outputDir);
      expect(f.store().getDocumentByChapter(f.chapterNodeId)).toMatchObject({ id: staged.id, status: currentStatus });
      expect(f.store().getDocument(base.id)).toMatchObject({ status: currentStatus, isCurrent: false });
    } finally {
      f.close();
    }
  });

  test("暂存后基版变为已发布：拒绝提交并保留当前版与暂存", async () => {
    const f = await editableFixture();
    const identity = { novelId: NOVEL_ID, baseId: f.document.id, sessionId: crypto.randomUUID() };
    try {
      const staged = f.store().editRevision({ ...identity, action: "stage", text: "暂存正文。" }, f.outputDir)!;
      expect(f.store().getDocument(staged.id)?.status).toBe("draft");
      f.store().setDocumentStatus(NOVEL_ID, f.document.id, "published");
      expect(() => f.store().editRevision({ ...identity, action: "commit", revisionId: staged.id, fixedIds: [] }, f.outputDir))
        .toThrow("已发布的正文不可编辑");
      expect(f.store().getDocumentByChapter(f.chapterNodeId)).toMatchObject({ id: f.document.id, status: "published" });
      expect(f.store().stagedSession(f.document.id)).toBe(identity.sessionId);
    } finally {
      f.close();
    }
  });

  test("断点：提升当前版失败 → 事务回滚、新版本行与文件均不残留", async () => {
    const f = await editableFixture();
    f.raw().exec(`
      CREATE TRIGGER reject_current BEFORE UPDATE OF is_current ON documents
      WHEN NEW.is_current = 1 BEGIN SELECT RAISE(ABORT, '注入的提升失败'); END;
    `);
    expect(() => f.store().updateDocumentContent(NOVEL_ID, f.document.id, "新正文", f.outputDir)).toThrow(
      "注入的提升失败",
    );
    f.raw().exec("DROP TRIGGER reject_current;");
    const reopened = f.reopen();
    expect(reopened.getDocumentByChapter(f.chapterNodeId)!.id).toBe(f.document.id);
    expect(reopened.listDocuments(NOVEL_ID, true)).toHaveLength(1);
    expect(readFileSync(f.filePath, "utf8")).toBe(ORIGINAL);
    // 新版本文件已清理（版本文件按 <小说>/<部>/<章>-<ID>.md 落盘，只余自动建的目录）
    const created = readdirSync(join(f.outputDir, NOVEL_ID, "第一部"));
    expect(created).toEqual([]);
    const saved = reopened.updateDocumentContent(NOVEL_ID, f.document.id, "新正文", f.outputDir);
    expect(reopened.getDocumentByChapter(f.chapterNodeId)!.id).toBe(saved.id);
    expect(readFileSync(reopened.getDocument(saved.id)!.filePath, "utf8")).toBe("新正文");
    f.close();
  });
});
