import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../state/db";
import { NovelStore } from "../state/novel-store";
import { WorkflowInstanceStore } from "../state/workflow-instance-store";
import { SessionCancellation } from "./cancellation";
import { runWorkflow } from "./workflow-runner";
import { UserAbortedError } from "../ui/aborted";

/**
 * 中断矩阵（设计文档「中断验收矩阵」的自动化部分）。
 *
 * 每个断点以「关闭原连接 → 另起连接打开同一临时库」为准，
 * 断言恢复后的问题次数、模型调用次数与业务行 ID/条数。
 */

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDb(): { path: string; open: () => Database; novelId: string } {
  const dir = mkdtempSync(join(tmpdir(), "workflow-interrupt-"));
  dirs.push(dir);
  const path = join(dir, "test.db");
  const db = openDatabase(path);
  const novelId = new NovelStore(db).createNovel({ name: "中断矩阵" }).id;
  db.close();
  return { path, open: () => openDatabase(path), novelId };
}

const channel = { notify: () => {}, stage: () => {} } as {
  notify(text: string): void;
  stage(stage: never): void;
};

describe("跨连接恢复", () => {
  test("阶段边界断点：已完成阶段跨连接直接复用，之前的阶段不再重跑", async () => {
    const { open, novelId } = tempDb();
    let runId = "";
    const calls: string[] = [];

    const first = open();
    await runWorkflow({ store: new WorkflowInstanceStore(first), novelId, kind: "create", channel, onRun: (r) => { runId = r.id; } }, async (context) => {
      await context.runStage("name", {}, async () => {
        calls.push("name");
        return { novelName: null };
      });
      await context.runStage("type", {}, async () => {
        calls.push("type");
        return "玄幻";
      });
      throw new Error("模拟进程中断");
    }).catch(() => undefined);
    first.close();

    // 另起连接：已提交的 name/type 结果必须仍在
    const second = open();
    const store = new WorkflowInstanceStore(second);
    expect(store.require(runId).result).toMatchObject({ name: { novelName: null }, type: "玄幻" });
    expect(store.require(runId).status).toBe("failure");
    expect(store.require(runId).ownerToken).toBeNull();

    const result = await runWorkflow({ store, novelId, kind: "create", channel, resumeRunId: runId, resumeCompleted: true }, async (context) => {
      await context.runStage("name", {}, async () => {
        calls.push("name-again");
        return { novelName: null };
      });
      await context.runStage("type", {}, async () => {
        calls.push("type-again");
        return "重复";
      });
      const pov = await context.runStage("pov", {}, async () => {
        calls.push("pov");
        return "第一人称";
      });
      return { pov };
    });
    second.close();

    // 只有未完成的 pov 真正执行过；name/type 未重复
    expect(calls).toEqual(["name", "type", "pov"]);
    expect(result.result).toEqual({ pov: "第一人称" });
  });

  test("子节点已 complete 而父未推进：恢复直接消费子结果，模型调用为零", async () => {
    const { open, novelId } = tempDb();
    let runId = "";
    const first = open();
    await runWorkflow({ store: new WorkflowInstanceStore(first), novelId, kind: "create", channel, onRun: (r) => { runId = r.id; } }, async (context) => {
      await context.runStage("worldview", {}, async () => ({}));
      await context.runChild({ callKey: "worldview", kind: "worldview" }, async (child) =>
        child.runStage("collect", {}, async (): Promise<Record<string, unknown>> =>
          ({ geography: "大陆", taboos: ["禁忌"] })));
      throw new Error("父子之间断电");
    }).catch(() => undefined);
    first.close();

    let invocations = 0;
    const second = open();
    const store = new WorkflowInstanceStore(second);
    const child = store.listChildren(runId).find((c) => c.kind === "worldview")!;
    expect(child.status).toBe("complete");

    const result = await runWorkflow({ store, novelId, kind: "create", channel, resumeRunId: runId, resumeCompleted: true }, async (context) => {
      await context.runStage("worldview", {}, async () => ({}));
      return context.runChild({ callKey: "worldview", kind: "worldview" }, async (childContext) => {
        invocations += 1;
        return childContext.runStage<Record<string, unknown>>("collect", {}, async () => ({ geography: "重跑" }));
      });
    });
    second.close();

    expect(invocations).toBe(0);
    expect(result.result).toEqual({ geography: "大陆", taboos: ["禁忌"] });
  });

  test("同一父阶段同一调用位置跨连接只有一个子行", async () => {
    const { open, novelId } = tempDb();
    let runId = "";
    const first = open();
    await runWorkflow({ store: new WorkflowInstanceStore(first), novelId, kind: "create", channel, onRun: (r) => { runId = r.id; } }, async (context) => {
      await context.runStage("character", {}, async () => ({}));
      await context.runChild({ callKey: "c0", kind: "character" }, async (child) =>
        child.runStage("build_card", {}, async () => ({ basicInfo: { name: "A" } })));
      throw new Error("中断");
    }).catch(() => undefined);
    first.close();

    const second = open();
    const store = new WorkflowInstanceStore(second);
    await runWorkflow({ store, novelId, kind: "create", channel, resumeRunId: runId, resumeCompleted: true }, async (context) => {
      await context.runStage("character", {}, async () => ({}));
      for (const key of ["c0", "c0"]) {
        await context.runChild({ callKey: key, kind: "character" }, async (child) =>
          child.runStage("build_card", {}, async () => ({ basicInfo: { name: "重复" } })));
      }
      return {};
    });
    const children = store.listChildren(runId).filter((c) => c.kind === "character");
    second.close();
    expect(children).toHaveLength(1);
    expect(children[0]!.callKey).toBe("c0");
  });

  test("优雅停止：活动链保持 pending、reason 为空、锁已释放，可再次恢复", async () => {
    const { open, novelId } = tempDb();
    let runId = "";
    const first = open();
    const cancellation = new SessionCancellation();
    await runWorkflow(
      { store: new WorkflowInstanceStore(first), novelId, kind: "create", channel, cancellation, onRun: (r) => { runId = r.id; } },
      async (context) => {
        await context.runStage("type", {}, async () => "玄幻");
        cancellation.cancel();
        throw new UserAbortedError();
      },
    ).catch(() => undefined);
    first.close();

    const second = open();
    const store = new WorkflowInstanceStore(second);
    const row = store.require(runId);
    expect(row.status).toBe("pending");
    expect(row.reason).toBeNull();
    expect(row.ownerToken).toBeNull();
    expect(row.result).toMatchObject({ type: "玄幻" });

    // 死锁主接管：可再次领取并续跑
    const token = store.acquireRoot(runId);
    expect(token.token).toBeTruthy();
    store.releaseRoot(runId, token.token);
    second.close();
  });

  test("SIGKILL 场景：owner_pid 是已死进程，新进程可接管", async () => {
    const { open, novelId } = tempDb();
    const first = open();
    const store = new WorkflowInstanceStore(first);
    const root = store.createRoot({ kind: "create", novelId });
    store.acquireRoot(root.id);
    // 伪造「进程已被强杀、无退出回调」：pid 指向不存在的进程
    first.prepare("UPDATE workflow_instances SET owner_pid = ? WHERE id = ?").run(2147483646, root.id);
    first.close();

    const second = open();
    const reopened = new WorkflowInstanceStore(second);
    expect(() => reopened.acquireRoot(root.id)).not.toThrow();
    expect(reopened.require(root.id).status).toBe("pending");
    second.close();
  });

  test("过期 token 无法写入：另一进程接管后旧持有者被拒", async () => {
    const { open, novelId } = tempDb();
    const first = open();
    const store = new WorkflowInstanceStore(first);
    const root = store.createRoot({ kind: "create", novelId });
    const stale = store.acquireRoot(root.id);
    // 模拟接管：清占用后另一进程重新领取
    first.prepare("UPDATE workflow_instances SET owner_pid = NULL, owner_token = NULL WHERE id = ?").run(root.id);
    const fresh = store.acquireRoot(root.id);
    expect(() => store.update(stale, { stage: "type" })).toThrow("执行权已失效");
    expect(() => store.update(fresh, { stage: "type" })).not.toThrow();
    first.close();
  });

  test("活进程占用时第二个执行者被拒", () => {
    const { open, novelId } = tempDb();
    const db = open();
    const store = new WorkflowInstanceStore(db);
    const root = store.createRoot({ kind: "plan-chapters", novelId, targetId: "act-1" });
    store.acquireRoot(root.id);
    expect(() => store.acquireRoot(root.id)).toThrow("仍被活进程占用");
    db.close();
  });

  test("确定性入库重跑不产生重复行：阶段结果跨连接复用", async () => {
    const { open, novelId } = tempDb();
    const first = open();
    const store = new WorkflowInstanceStore(first);
    let runId = "";
    await runWorkflow({ store, novelId, kind: "create", channel, onRun: (r) => { runId = r.id; } }, async (context) => {
      await context.runStage("type", {}, async () => "玄幻", () => {
        first.prepare("INSERT INTO style_references (id, novel_id, name, content, enabled, created_at, updated_at) VALUES (?, ?, '文风', '内容', 1, ?, ?)")
          .run("style-1", novelId, new Date().toISOString(), new Date().toISOString());
      });
      throw new Error("中断");
    }).catch(() => undefined);
    first.close();

    const second = open();
    const reopened = new WorkflowInstanceStore(second);
    await runWorkflow({ store: reopened, novelId, kind: "create", channel, resumeRunId: runId, resumeCompleted: true }, async (context) => {
      // 缓存命中：commit 不再执行，行数保持 1
      await context.runStage("type", {}, async () => "重复", () => { throw new Error("不应执行"); });
      return {};
    });
    const count = second.query("SELECT count(*) AS count FROM style_references").get();
    second.close();
    expect(count).toEqual({ count: 1 });
  });

  test("数据库业务写失败：阶段回滚、不产生半批数据", async () => {
    const { open, novelId } = tempDb();
    const db = open();
    const store = new WorkflowInstanceStore(db);
    let runId = "";
    await runWorkflow({ store, novelId, kind: "create", channel, onRun: (r) => { runId = r.id; } }, async (context) => {
      // 副作用放在 commit 回调里：与阶段结果同事务，抛错即整块回滚
      await context.runStage("type", {}, () => ({ done: true }), () => {
        db.prepare("INSERT INTO style_references (id, novel_id, name, content, enabled, created_at, updated_at) VALUES (?, ?, '半批', '内容', 1, ?, ?)")
          .run("style-half", novelId, new Date().toISOString(), new Date().toISOString());
        throw new Error("第二条写入失败");
      });
      return {};
    }).catch(() => undefined);

    expect(db.query("SELECT count(*) AS count FROM style_references").get()).toEqual({ count: 0 });
    expect(store.require(runId).status).toBe("failure");
    expect(store.require(runId).reason).toBe("workflow error");
    expect((store.require(runId).result as Record<string, unknown> | null)?.type).toBeUndefined();
    db.close();
  });

  test("运行列表只返回根，子节点不进入恢复入口", async () => {
    const { open, novelId } = tempDb();
    const db = open();
    const store = new WorkflowInstanceStore(db);
    const root = store.createRoot({ kind: "create", novelId });
    store.findOrCreateChild({ parent: root, parentStage: "worldview", callKey: "worldview", kind: "worldview" });
    const roots = store.listPendingRoots(novelId);
    expect(roots.map((r) => r.id)).toEqual([root.id]);
    expect(roots.every((r) => r.kind === "create")).toBe(true);
    db.close();
  });
});
