import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../../state/db";
import { NovelStore } from "../../../state/novel-store";
import { CharacterStore } from "../../../state/character-store";
import { OutlineStore } from "../../../state/outline-store";
import { WorkflowInstanceStore } from "../../../state/workflow-instance-store";
import { resolver, confirmIdentities, directory, identityError } from "../../identity";
import { FakeChannel } from "../../../ui/fake-channel";

const { bindChapterCasts } = await import("./chapter-cast-intake");

const NOVEL = "n-cast-1";
let tempDir: string;
afterAll(async () => { if (tempDir) await rm(tempDir, { recursive: true, force: true }); });

function makeCharacter(name: string) {
  return {
    basicInfo: { name },
    core: { desire: `${name}的渴望`, fear: "身份暴露", narrativeRole: "配角" },
    background: "北境边军旧部",
    creationPurpose: "登场角色绑定测试用角色",
    endingDirection: "结局未定",
  };
}

/** 建库 + 1 部 1 幕 + 指定章名的章节点（返回 store 与章节点列表） */
function setupWithChapters(dbPath: string, chapterNames: string[]) {
  const db = openDatabase(dbPath);
  new NovelStore(db).createNovel({ id: NOVEL });
  const outlineStore = new OutlineStore(db);
  const tree = outlineStore.saveOutlineTree(NOVEL, [
    { name: "第一部", summary: "部梗概", acts: [{ name: "第一幕", summary: "幕梗概", keyPlotPoints: ["情节点1"] }] },
  ]);
  const actNode = tree.find((n) => n.node.type === "act")!;
  const chapterNodes = outlineStore.saveChapters(
    NOVEL,
    actNode.id,
    chapterNames.map((name) => ({ name, summary: `${name}的概述` })),
  );
  return { db, outlineStore, chapterNodes };
}

describe("角色身份与登场绑定", () => {
  test("归并重审同章作用，所有伏笔复用身份，跨章作用独立", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "cast-"));
    const path = join(tempDir, "cast.db");
    const { db, outlineStore, chapterNodes } = setupWithChapters(path, ["来信", "真相"]);
    const store = new CharacterStore(db);
    const lin = store.addCharacter(NOVEL, makeCharacter("林衡"));
    const root = new WorkflowInstanceStore(db).createRoot({ kind: "plan-chapters", novelId: NOVEL, targetId: chapterNodes[0]!.node.parentId });
    const alias = { kind: "new" as const, tempId: "N2" };
    const existing = { kind: "existing" as const, characterId: lin.id };
    const shen = { kind: "new" as const, tempId: "N1" };
    const proposal = {
      newCharacters: [{ tempId: "N1", name: "沈砚", description: "送信人" }, { tempId: "N2", name: "林掌门", description: "掌门" }],
      plan: { chapters: [
        { name: "来信", summary: "蒙面", characters: [{ characterRef: alias, role: "蒙面" }, { characterRef: existing, role: "试探" }, { characterRef: shen, role: "送信" }] },
        { name: "真相", summary: "揭晓", characters: [{ characterRef: shen, role: "承认伪造" }] },
      ] },
      newForeshadows: [{ characterRefs: [shen, alias, existing] }],
    };
    const rows = directory(store, NOVEL);
    expect(identityError(proposal, rows)).toBeUndefined();
    expect(identityError(proposal, [])).toContain("未知角色");
    expect(identityError({ ...proposal, newCharacters: [] }, rows)).toContain("未知角色");
    const channel = new FakeChannel([false, "归并「林掌门」", "1. 林衡 · 配角", "蒙面试探", true]);
    await confirmIdentities(channel, proposal, rows, () => ({ kind: "chapter-plan", actName: "幕", actSummary: "梗概", keyPlotPoints: ["信"], plan: proposal.plan }));
    expect(proposal.newForeshadows[0]?.characterRefs).toEqual([shen, existing]);
    expect(proposal.newCharacters).toHaveLength(1);
    db.exec("CREATE TRIGGER reject_mapping BEFORE INSERT ON planned_characters BEGIN SELECT RAISE(ABORT,'中断'); END");
    const commit = () => store.commitPlanned(NOVEL, root.id, "N1", makeCharacter("沈砚"), () => {});
    expect(commit).toThrow("中断");
    expect(store.listCharacters(NOVEL)).toHaveLength(1);
    db.exec("DROP TRIGGER reject_mapping");
    const saved = commit();
    expect(commit().id).toBe(saved.id);
    const second = new WorkflowInstanceStore(db).createRoot({ kind: "regen-outline", novelId: NOVEL });
    expect(store.planned(NOVEL, second.id, "N1")).toBeNull();
    expect(() => store.commitPlanned(NOVEL, second.id, "N1", makeCharacter("沈砚"), () => {})).toThrow("已有角色");
    const another = store.commitPlanned(NOVEL, second.id, "N1", makeCharacter("沈安"), () => {});
    expect(another.id).not.toBe(saved.id);
    const resolve = resolver(store, NOVEL, root.id);
    const actNodeId = chapterNodes[0]!.node.parentId!;
    bindChapterCasts({ novelId: NOVEL, actNodeId, chapters: proposal.plan.chapters, resolve, outlineStore,
      chapterNodes: chapterNodes.map(c => ({ id: c.id, name: c.node.name })) });
    db.close();
    const reopened = OutlineStore.open(path);
    expect(reopened.getOutlineNode(chapterNodes[0]!.id)?.node.cast).toEqual([
      { characterId: lin.id, name: "林衡", role: "蒙面试探" }, { characterId: saved.id, name: "沈砚", role: "送信" },
    ]);
    expect(reopened.getOutlineNode(chapterNodes[1]!.id)?.node.cast?.[0]?.role).toBe("承认伪造");
    reopened.close();
  });

  test("中间章缺失、错书、空作用和重复均回滚全批", () => {
    const { db, outlineStore, chapterNodes } = setupWithChapters(":memory:", ["甲", "乙", "丙"]);
    const store = new CharacterStore(db);
    const characterId = store.addCharacter(NOVEL, makeCharacter("林衡")).id;
    new NovelStore(db).createNovel({ id: "other" });
    const other = store.addCharacter("other", makeCharacter("林衡")).id;
    const entries = chapterNodes.map(c => ({ chapterId: c.id, characters: [{ characterId, role: "试探" }] }));
    const actId = chapterNodes[0]!.node.parentId!;
    for (const characters of [[], [{ characterId: other, role: "试探" }], [{ characterId, role: "　" }], [...entries[0]!.characters, ...entries[0]!.characters]]) {
      expect(() => outlineStore.setChapterCharacters(NOVEL, actId, [entries[0]!, { ...entries[1]!, characters }])).toThrow();
      expect(db.query("SELECT * FROM chapter_characters").all()).toEqual([]);
    }
    db.query("DELETE FROM outlines WHERE id=?").run(entries[1]!.chapterId);
    expect(() => outlineStore.setChapterCharacters(NOVEL, actId, entries)).toThrow("章不存在");
    expect(db.query("SELECT * FROM chapter_characters").all()).toEqual([]);
    db.close();
  });
});
