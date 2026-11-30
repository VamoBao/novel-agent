import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
