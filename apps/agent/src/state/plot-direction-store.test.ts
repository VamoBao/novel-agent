import { afterAll, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NovelStore } from "./novel-store";
import { PlotDirectionStore } from "./plot-direction-store";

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
