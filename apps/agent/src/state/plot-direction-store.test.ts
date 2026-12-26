import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NovelStore } from "./novel-store";
import { PlotDirectionStore } from "./plot-direction-store";
import { WorkflowInstanceStore } from "./workflow-instance-store";
import { OutlineStore } from "./outline-store";
import { outlineTask, readOutlineBasis } from "./plot-task";

let tempDir: string;

/** Windows 上 SQLite 关闭后文件句柄偶尔延迟释放：带重试清理，仍被占用则不阻塞测试 */
async function removeDir(path: string): Promise<void> {
  try {
    rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EBUSY") throw error;
  }
}

afterAll(async () => {
  if (tempDir) await removeDir(tempDir);
});

const NOVEL_A = "11111111-2222-7333-8444-555566667777";
const NOVEL_B = "99999999-8888-7777-8666-555544443333";

const direction = {
  opening: "停航通知贴出的早晨，女儿在旧船票上认出了父亲的笔迹。",
  trajectory: "她沿着票根追查父亲最后一趟航程，从怀疑弃家出走到查明救人遇难。",
  ending: "她接受父亲已死，接过船桨，送完最后一班客人。",
  keyFrames: ["票根日期晚于报案日", "获救乘客交出救生哨"],
  constraints: [{ kind: "must_not" as const, text: "父亲复活" }],
};

/** 每张表只依赖 novels 行：先建两本小说，再打开剧情 store */
function setup(dbPath: string): PlotDirectionStore {
  const novelStore = NovelStore.open(dbPath);
  novelStore.createNovel({ id: NOVEL_A });
  novelStore.createNovel({ id: NOVEL_B });
  novelStore.close();
  return PlotDirectionStore.open(dbPath);
}

describe("PlotDirectionStore", () => {
  test("未采集返回 null；首次写入后按书读取规范化内容", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "novel-plot-db-"));
    const store = setup(join(tempDir, "test.db"));

    expect(store.get(NOVEL_A)).toBeNull();
    const saved = store.saveOnce(NOVEL_A, {
      ...direction,
      opening: `  ${direction.opening}  `,
    });
    expect(saved.direction.opening).toBe(direction.opening);
    expect(saved.direction.constraints).toEqual(direction.constraints);

    const loaded = store.get(NOVEL_A);
    expect(loaded?.direction).toEqual(direction);
    expect(loaded?.createdAt).toBe(saved.createdAt);
    store.close();
  });

  test("相同终稿重复提交幂等复用（创建时间不变）；不同内容拒绝覆盖", async () => {
    const dir = await mkdtemp(join(tmpdir(), "novel-plot-once-"));
    tempDir = tempDir || dir;
    const store = setup(join(dir, "test.db"));

    const first = store.saveOnce(NOVEL_A, direction);
    const again = store.saveOnce(NOVEL_A, { ...direction });
    expect(again.createdAt).toBe(first.createdAt);
    expect(again.direction).toEqual(direction);

    expect(() => store.saveOnce(NOVEL_A, {
      ...direction,
      ending: "改为：女儿把船桨交给学徒，离开渡口。",
    })).toThrow("禁止覆盖");
    // 失败写入不改变已有行
    expect(store.get(NOVEL_A)?.direction.ending).toBe(direction.ending);
    store.close();
  });

  test("跨书隔离", async () => {
    const dir = await mkdtemp(join(tmpdir(), "novel-plot-isolation-"));
    const store = setup(join(dir, "test.db"));

    store.saveOnce(NOVEL_A, direction);
    expect(store.get(NOVEL_B)).toBeNull();
    store.saveOnce(NOVEL_B, { ...direction, ending: "另一本书的结局" });
    expect(store.get(NOVEL_A)?.direction.ending).toBe(direction.ending);
    expect(store.get(NOVEL_B)?.direction.ending).toBe("另一本书的结局");
    store.close();
  });

  test("损坏 JSON 与结构不合法显式报错", async () => {
    const dir = await mkdtemp(join(tmpdir(), "novel-plot-corrupt-"));
    const store = setup(join(dir, "test.db"));
    store.saveOnce(NOVEL_A, direction);
    store.database.prepare("UPDATE plot_directions SET payload = ? WHERE novel_id = ?")
      .run("{不是 JSON", NOVEL_A);
    expect(() => store.get(NOVEL_A)).toThrow("数据损坏");

    store.database.prepare("UPDATE plot_directions SET payload = ? WHERE novel_id = ?")
      .run(JSON.stringify({ opening: "只有起始" }), NOVEL_A);
    expect(() => store.get(NOVEL_A)).toThrow("数据损坏");
    store.close();
  });

  test("外层事务抛错时写入整体回滚（无正式行）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "novel-plot-rollback-"));
    const store = setup(join(dir, "test.db"));

    expect(() => {
      store.database.transaction(() => {
        store.saveOnce(NOVEL_A, direction);
        throw new Error("阶段写入失败");
      }).immediate();
    }).toThrow("阶段写入失败");
    expect(store.get(NOVEL_A)).toBeNull();
    store.close();
  });

  test("整书删除清理剧情走向；外键级联同样生效", async () => {
    const dir = await mkdtemp(join(tmpdir(), "novel-plot-delete-"));
    const dbPath = join(dir, "test.db");
    const store = setup(dbPath);
    store.saveOnce(NOVEL_A, direction);
    store.close();

    const novelStore = NovelStore.open(dbPath);
    novelStore.deleteNovel(NOVEL_A);
    novelStore.close();

    const reopened = PlotDirectionStore.open(dbPath);
    expect(reopened.get(NOVEL_A)).toBeNull();
    // 直接删除 novels 行也由外键级联清掉正式记录
    reopened.saveOnce(NOVEL_B, direction);
    reopened.database.prepare("DELETE FROM novels WHERE id = ?").run(NOVEL_B);
    expect(reopened.get(NOVEL_B)).toBeNull();
    reopened.close();
  });
});

test("跨连接补填首版：核对大纲，保留原来源，旧请求不能覆盖或追加", async () => {
  const dir = await mkdtemp(join(tmpdir(), "plot-first-"));
  const path = join(dir, "test.db");
  const store = setup(path);
  const other = PlotDirectionStore.open(path);
  try {
    const request = { novelId: NOVEL_A, baseVersion: null, expectedOutlineVersion: null, acknowledged: true as const, direction };
    const outlines = new OutlineStore(store.database);
    outlines.addOutlineNode(NOVEL_A, { name: "第一部", type: "part", sort: 1 });
    const source = { origin: "none", plotVersion: null } as const;
    store.bind(NOVEL_A, 1, source);
    expect(() => other.append(request)).toThrow("版本已变更");
    expect(other.get(NOVEL_A)).toBeNull();
    const basis = readOutlineBasis(store.database, NOVEL_A);
    const workflows = new WorkflowInstanceStore(store.database);
    const root = workflows.createRoot({ kind: "regen-outline", novelId: NOVEL_A });
    const result = { load_context: { ...basis, plotDirection: null, plotVersion: null } };
    store.database.run("UPDATE workflow_instances SET result=? WHERE id=?", [JSON.stringify(result), root.id]);
    const task = () => outlineTask(workflows, workflows.require(root.id), store.get(NOVEL_A), basis);
    expect(task().action).toBe("resume");
    const firstRequest = { ...request, expectedOutlineVersion: 1 };
    const first = store.append(firstRequest).saved;
    expect(first.version).toBe(1);
    expect(other.get(NOVEL_A, 1)).toEqual(first);
    expect(() => other.append(firstRequest)).toThrow("版本已变更");
    expect(() => other.append({ ...firstRequest, direction: { ...direction, ending: "新结局" } })).toThrow("版本已变更");
    expect(other.history(NOVEL_A)).toHaveLength(1);
    expect(other.source(NOVEL_A, 1)).toEqual(source);
    expect(readOutlineBasis(store.database, NOVEL_A)).toEqual(basis);
    expect(task().action).toBe("replace");
    const child = workflows.findOrCreateChild({ parent: root, parentStage: "outline", callKey: "outline", kind: "outline" });
    store.database.run("UPDATE workflow_instances SET result=? WHERE id=?", [JSON.stringify({ save_tree: { nodes: [] } }), child.id]);
    expect(task().action).toBe("finish");
    outlines.addOutlineNode(NOVEL_B, { name: "历史大纲", type: "part", sort: 1 });
    expect(other.append({ ...firstRequest, novelId: NOVEL_B }).saved.version).toBe(1);
    expect(other.source(NOVEL_B, 1)).toEqual({ origin: "unknown", plotVersion: null });
    expect(() => other.append({ ...request, novelId: "missing" })).toThrow("小说不存在");
  } finally {
    other.close();
    store.close();
    await removeDir(dir);
  }
});

test("跨连接追加与回执丢失：版本唯一，旧基版不能重提，首版恢复不受影响", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "plot-versions-")), "test.db");
  const store = setup(path);
  const other = PlotDirectionStore.open(path);
  const first = store.saveOnce(NOVEL_A, direction);
  const input = { novelId: NOVEL_A, baseVersion: 1, expectedOutlineVersion: null, acknowledged: true as const, direction };
  expect(store.append(input).changed).toBe(false);
  const edit = { ...input, direction: { ...direction, ending: "离开" } };
  expect(() => store.database.transaction(() => {
    store.append(edit);
    throw new Error("中断");
  }).immediate()).toThrow("中断");
  expect(other.get(NOVEL_A)).toEqual(first);
  const second = store.append(edit).saved;
  store.close();
  expect(other.get(NOVEL_A, 2)).toEqual(second);
  expect(() => other.append(edit)).toThrow("版本已变更");
  expect(() => other.append({ ...input, baseVersion: 2, expectedOutlineVersion: 1 })).toThrow("版本已变更");
  expect(other.append({ ...input, baseVersion: 2 }).saved.version).toBe(3);
  expect(other.saveOnce(NOVEL_A, direction)).toEqual(first);
  expect(other.history(NOVEL_A).map(row => row.version)).toEqual([3, 2, 1]);
  expect(other.get(NOVEL_B, 2)).toBeNull();
  expect(() => other.bind(NOVEL_B, 1, { origin: "generated", plotVersion: 2 })).toThrow();
  other.bind(NOVEL_A, 3, { origin: "generated", plotVersion: 2 });
  new NovelStore(other.database).deleteNovel(NOVEL_A);
  expect(other.history(NOVEL_A)).toEqual([]);
  expect(other.database.query("SELECT * FROM outline_plot_sources").all()).toEqual([]);
  other.close();
});

test("v33 迁移保留历史大纲与原始时间，损坏回滚后可重开", async () => {
  const path = join(await mkdtemp(join(tmpdir(), "plot-v33-")), "test.db");
  const store = setup(path);
  const outlines = new OutlineStore(store.database);
  const firstPart = outlines.addOutlineNode(NOVEL_A, { name: "部", type: "part", sort: 1, isCurrentVersion: false });
  outlines.addOutlineNode(NOVEL_A, { name: "部", type: "part", sort: 1, version: 2 });
  store.database.exec(`
    DROP TABLE outline_plot_sources;
    DROP TABLE plot_directions;
    DROP INDEX idx_workflow_instances_root_target;
    ALTER TABLE workflow_instances DROP COLUMN superseded_at;
    CREATE TABLE plot_directions(novel_id TEXT PRIMARY KEY REFERENCES novels(id),payload TEXT NOT NULL,created_at TEXT NOT NULL);
    PRAGMA user_version=33;
  `);
  store.database.prepare("INSERT INTO plot_directions VALUES(?,'{}','original')").run(NOVEL_A);
  store.close();
  expect(() => PlotDirectionStore.open(path)).toThrow("升级已回滚");
  const { Database } = await import("bun:sqlite");
  const raw = new Database(path);
  expect(raw.query("PRAGMA user_version").get()).toEqual({ user_version: 33 });
  raw.prepare("UPDATE plot_directions SET payload=?").run(JSON.stringify(direction));
  const workflows = new WorkflowInstanceStore(raw);
  const run = workflows.createRoot({ kind: "create", novelId: NOVEL_A });
  const child = workflows.findOrCreateChild({ parent: run, parentStage: "outline", callKey: "outline", kind: "outline" });
  const updateResult = "UPDATE workflow_instances SET result=? WHERE id=?";
  raw.query(updateResult).run(JSON.stringify({ plot_direction: { novelId: NOVEL_B } }), run.id);
  raw.query(updateResult).run(JSON.stringify({ save_tree: [{ id: firstPart.id, type: "part", name: "部" }] }), child.id);
  raw.close();
  expect(() => PlotDirectionStore.open(path)).toThrow("引用其他小说");
  const rolledBack = new Database(path);
  expect(rolledBack.query("PRAGMA user_version").get()).toEqual({ user_version: 33 });
  expect(rolledBack.query("SELECT novel_id,created_at FROM plot_directions").all())
    .toEqual([{ novel_id: NOVEL_A, created_at: "original" }]);
  expect(rolledBack.query("SELECT name FROM sqlite_master WHERE name='outline_plot_sources'").get()).toBeNull();
  rolledBack.query(updateResult).run(JSON.stringify({ plot_direction: { novelId: NOVEL_A } }), run.id);
  rolledBack.close();
  for (let i = 0; i < 2; i++) {
    const migrated = PlotDirectionStore.open(path);
    expect(migrated.get(NOVEL_A)).toEqual({ version: 1, direction, createdAt: "original" });
    expect(migrated.source(NOVEL_A, 1)).toEqual({ origin: "generated", plotVersion: 1 });
    expect(migrated.source(NOVEL_A, 2)).toEqual({ origin: "baseline", plotVersion: 1 });
    expect(migrated.get(NOVEL_B)).toBeNull();
    migrated.close();
  }
});
