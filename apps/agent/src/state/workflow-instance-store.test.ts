import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelMessage } from "ai";
import { openDatabase } from "./db";
import { NovelStore } from "./novel-store";
import { WorkflowInstanceStore } from "./workflow-instance-store";

const dirs: string[] = [];
const connections: Database[] = [];
afterEach(async () => {
  // 关闭后不留本地引用，GC 才能回收 SQLite 句柄（Windows 上可避免临时目录 EBUSY）
  const closing = connections.splice(0);
  for (const db of closing) db.close();
  closing.length = 0;
  for (const dir of dirs.splice(0)) {
    for (let attempt = 1; ; attempt += 1) {
      try { rmSync(dir, { recursive: true, force: true }); break; }
      catch (error) { if (attempt >= 5) throw error; Bun.gc(true); await Bun.sleep(20); }
    }
  }
});

function fixture(): { db: Database; novelId: string; store: WorkflowInstanceStore } {
  const dir = mkdtempSync(join(tmpdir(), "workflow-instance-"));
  dirs.push(dir);
  const db = openDatabase(join(dir, "test.db"));
  connections.push(db);
  const novelId = new NovelStore(db).createNovel({ name: "实例小说" }).id;
  return { db, novelId, store: new WorkflowInstanceStore(db) };
}

const messages: ModelMessage[] = [
  { role: "user", content: "开始" },
  {
    role: "assistant",
    content: [
      { type: "reasoning", text: "需要查询", providerOptions: { test: { signature: "signed" } } },
      { type: "tool-call", toolCallId: "c1", toolName: "ask_user", input: { question: "?" } },
    ],
  },
  { role: "tool", content: [{ type: "tool-result", toolCallId: "c1", toolName: "ask_user", output: { type: "text", value: "答" } }] },
];

describe("运行实例契约", () => {
  test("可写根、子、孙三层并沿 parent_id 找回根", () => {
    const { store, novelId } = fixture();
    const root = store.createRoot({ kind: "create", novelId });
    expect(root.stage).toBe("name");
    expect(root.parentId).toBeNull();
    expect(root.status).toBe("pending");

    const child = store.findOrCreateChild({
      parent: root, parentStage: "worldview", callKey: "worldview", kind: "worldview",
    });
    expect(child.parentStage).toBe("worldview");
    expect(child.callKey).toBe("worldview");

    const grandchild = store.findOrCreateChild({
      parent: child, parentStage: "collect", callKey: "react-loop", kind: "react-loop",
    });
    expect(store.findRoot(grandchild).id).toBe(root.id);
  });

  test("同一调用位置重复调用返回原行，不新建", () => {
    const { store, novelId } = fixture();
    const root = store.createRoot({ kind: "create", novelId });
    const first = store.findOrCreateChild({
      parent: root, parentStage: "character", callKey: "0", kind: "character",
    });
    const second = store.findOrCreateChild({
      parent: root, parentStage: "character", callKey: "0", kind: "character",
    });
    expect(second.id).toBe(first.id);
    expect(store.listChildren(root.id)).toHaveLength(1);
  });

  test("同一调用位置换 kind 被拒绝", () => {
    const { store, novelId } = fixture();
    const root = store.createRoot({ kind: "create", novelId });
    store.findOrCreateChild({ parent: root, parentStage: "character", callKey: "0", kind: "character" });
    expect(() => store.findOrCreateChild({
      parent: root, parentStage: "character", callKey: "0", kind: "worldview",
    })).toThrow("已登记为 character");
  });

  test("非法阶段被拒绝", () => {
    const { store, novelId } = fixture();
    const root = store.createRoot({ kind: "create", novelId });
    expect(() => store.createRoot({ kind: "create", novelId, stage: "nonexistent" }))
      .toThrow("不属于运行类型 create");
    expect(() => store.findOrCreateChild({
      parent: root, parentStage: "nonexistent", callKey: "x", kind: "worldview",
    })).toThrow("不属于运行类型");
  });

  test("跨小说挂接被拒绝", () => {
    const { db, store, novelId } = fixture();
    const otherNovelId = new NovelStore(db).createNovel({ name: "另一本" }).id;
    const root = store.createRoot({ kind: "create", novelId });
    // 父行与小说不匹配：直接构造一个 novelId 不同的父快照，模拟跨小说挂接尝试
    const forged = { ...root, novelId: otherNovelId };
    expect(() => store.findOrCreateChild({
      parent: forged, parentStage: "worldview", callKey: "worldview", kind: "worldview",
    })).toThrow();
  });

  test("父子边不合规被拒绝", () => {
    const { store, novelId } = fixture();
    const root = store.createRoot({ kind: "create", novelId });
    expect(() => store.findOrCreateChild({
      parent: root, parentStage: "worldview", callKey: "chapter-plan", kind: "chapter-plan",
    })).toThrow("不允许包含子类型 chapter-plan");
  });

  test("子实例不能再创建子实例的类型被拒绝", () => {
    const { store, novelId } = fixture();
    const root = store.createRoot({ kind: "polish-character", novelId });
    expect(() => store.findOrCreateChild({
      parent: root, parentStage: "polish", callKey: "x", kind: "react-loop",
    })).toThrow("不允许包含子类型 react-loop");
  });

  test("非 failure 状态不能带 reason；failure 必须带 reason", () => {
    const { store, novelId } = fixture();
    const root = store.createRoot({ kind: "create", novelId });
    const token = store.acquireRoot(root.id);
    expect(() => store.update(token, { status: "pending", reason: "llm error" }))
      .toThrow("非失败状态不能携带原因");
    expect(() => store.update(token, { status: "failure" }))
      .toThrow("失败状态必须给出原因");
    expect(store.fail(token, "llm error").reason).toBe("llm error");
  });

  test("数据库 CHECK 拒绝非法状态与原因组合", () => {
    const { db, store, novelId } = fixture();
    const root = store.createRoot({ kind: "create", novelId });
    expect(() => db.prepare("UPDATE workflow_instances SET status = 'bogus' WHERE id = ?").run(root.id))
      .toThrow();
    expect(() => db.prepare("UPDATE workflow_instances SET status = 'failure' WHERE id = ?").run(root.id))
      .toThrow();
    expect(() => db.prepare("UPDATE workflow_instances SET reason = 'llm error' WHERE id = ?").run(root.id))
      .toThrow();
  });

  test("过期 token 更新被拒绝", () => {
    const { store, novelId } = fixture();
    const root = store.createRoot({ kind: "create", novelId });
    const stale = store.acquireRoot(root.id);
    // 释放后重新领取，旧 token 失效
    store.releaseRoot(root.id, stale.token);
    store.acquireRoot(root.id);
    expect(() => store.update(stale, { stage: "type" })).toThrow("执行权已失效");
  });

  test("活进程占用时拒绝第二个执行者，死进程可接管", () => {
    const { db, store, novelId } = fixture();
    const root = store.createRoot({ kind: "create", novelId });
    store.acquireRoot(root.id);
    expect(() => store.acquireRoot(root.id)).toThrow("仍被活进程占用");
    // 伪造一个已退出的 PID（SIGKILL 后无退出回调的场景）
    db.prepare("UPDATE workflow_instances SET owner_pid = ? WHERE id = ?").run(2147483646, root.id);
    expect(() => store.acquireRoot(root.id)).not.toThrow();
  });

  test("已完成的根不能再次领取", () => {
    const { store, novelId } = fixture();
    const root = store.createRoot({ kind: "create", novelId });
    const token = store.acquireRoot(root.id);
    store.complete(token, { id: novelId });
    expect(() => store.acquireRoot(root.id)).toThrow("运行已完成");
  });

  test("只有根可领取执行权", () => {
    const { store, novelId } = fixture();
    const root = store.createRoot({ kind: "create", novelId });
    const child = store.findOrCreateChild({
      parent: root, parentStage: "worldview", callKey: "worldview", kind: "worldview",
    });
    expect(() => store.acquireRoot(child.id)).toThrow("只有根实例可领取执行权");
  });

  test("消息经 SDK schema 校验后保存，保留 provider 元信息", () => {
    const { store, novelId } = fixture();
    const root = store.createRoot({ kind: "create", novelId });
    const token = store.acquireRoot(root.id);
    store.update(token, { messages, system: "系统提示" });
    const reloaded = store.require(root.id);
    expect(reloaded.messages).toEqual(messages);
    expect(reloaded.system).toBe("系统提示");
  });

  test("载荷拒绝非普通 JSON（循环引用）", () => {
    const { store, novelId } = fixture();
    const root = store.createRoot({ kind: "create", novelId });
    const token = store.acquireRoot(root.id);
    const cyclic: Record<string, unknown> = {};
    cyclic.self = cyclic;
    expect(() => store.update(token, { checkpoint: cyclic })).toThrow("循环引用");
  });

  test("同一小说+kind+目标下未完成根唯一（索引约束）", () => {
    const { store, novelId } = fixture();
    store.createRoot({ kind: "plan-chapters", novelId, targetId: "act1" });
    expect(() => store.createRoot({ kind: "plan-chapters", novelId, targetId: "act1" })).toThrow();
    // 不同目标可并存
    expect(() => store.createRoot({ kind: "plan-chapters", novelId, targetId: "act2" })).not.toThrow();
  });

  test("listPendingRoots 只返回未完成根，可按小说过滤", () => {
    const { db, store, novelId } = fixture();
    const otherNovelId = new NovelStore(db).createNovel({ name: "另一本" }).id;
    const pending = store.createRoot({ kind: "create", novelId });
    const done = store.createRoot({ kind: "regen-outline", novelId });
    const token = store.acquireRoot(done.id);
    store.complete(token);
    store.createRoot({ kind: "create", novelId: otherNovelId });

    const mine = store.listPendingRoots(novelId);
    expect(mine.map((run) => run.id)).toEqual([pending.id]);
    expect(mine[0]).toMatchObject({ kind: "create", status: "pending", reason: null });
    expect(store.listPendingRoots()).toHaveLength(2);
  });

  test("失败根的摘要带原因，重试后清空并递增 attempt", () => {
    const { store, novelId } = fixture();
    const root = store.createRoot({ kind: "create", novelId });
    const token = store.acquireRoot(root.id);
    store.fail(token, "workflow error");

    const summary = store.listPendingRoots(novelId)[0]!;
    expect(summary.status).toBe("failure");
    expect(summary.reason).toBe("workflow error");

    store.retryRoot(root.id);
    const after = store.require(root.id);
    expect(after.status).toBe("pending");
    expect(after.reason).toBeNull();
    expect(after.attempt).toBe(2);
    // 重试只翻转状态并释放占用，执行权由随后的 acquireRoot 领取
    expect(after.ownerToken).toBeNull();
    expect(store.acquireRoot(root.id).token).toBeTruthy();
  });

  test("重试只翻转失败节点，已完成子节点保留", () => {
    const { store, novelId } = fixture();
    const root = store.createRoot({ kind: "create", novelId });
    const token = store.acquireRoot(root.id);
    const outline = store.findOrCreateChild({
      parent: root, parentStage: "outline", callKey: "outline", kind: "outline",
    });
    const doneChild = store.findOrCreateChild({
      parent: outline, parentStage: "auto_characters", callKey: "auto", kind: "auto-characters",
    });
    const failedChild = store.findOrCreateChild({
      parent: outline, parentStage: "propose", callKey: "loop", kind: "react-loop",
    });
    store.complete({ id: doneChild.id, token: token.token });
    store.fail({ id: failedChild.id, token: token.token }, "llm error");
    store.fail(token, "workflow error");

    store.retryRoot(root.id);
    expect(store.require(doneChild.id).status).toBe("complete");
    const retried = store.require(failedChild.id);
    expect(retried.status).toBe("pending");
    expect(retried.attempt).toBe(2);
    expect(retried.messages).toEqual([]);
  });

  test("删除小说级联清除运行实例", () => {
    const { db, store, novelId } = fixture();
    const root = store.createRoot({ kind: "create", novelId });
    store.findOrCreateChild({ parent: root, parentStage: "worldview", callKey: "worldview", kind: "worldview" });
    new NovelStore(db).deleteNovel(novelId);
    expect(db.query("SELECT count(*) AS count FROM workflow_instances").get()).toEqual({ count: 0 });
  });

  test("collectChain 返回本根全部后代", () => {
    const { store, novelId } = fixture();
    const root = store.createRoot({ kind: "create", novelId });
    const worldview = store.findOrCreateChild({
      parent: root, parentStage: "worldview", callKey: "worldview", kind: "worldview",
    });
    store.findOrCreateChild({ parent: worldview, parentStage: "collect", callKey: "loop", kind: "react-loop" });
    const char0 = store.findOrCreateChild({
      parent: root, parentStage: "character", callKey: "0", kind: "character",
    });
    store.findOrCreateChild({ parent: char0, parentStage: "build_card", callKey: "loop", kind: "react-loop" });
    expect(store.collectChain(root.id)).toHaveLength(5);
  });
});

describe("失败链异常摘要", () => {
  test("failChain 把原始异常摘要写入 result.__error，重试后清除", () => {
    const { store, novelId } = fixture();
    const root = store.createRoot({ kind: "create", novelId });
    store.acquireRoot(root.id);
    const worldview = store.findOrCreateChild({
      parent: root, parentStage: "worldview", callKey: "worldview", kind: "worldview",
    });
    const child = store.findOrCreateChild({
      parent: worldview, parentStage: "collect", callKey: "loop", kind: "react-loop",
    });
    store.failChain([root, child], "workflow error", new Error("模拟：SQLITE_IOERR"));
    void worldview;
    const failed = store.require(root.id);
    expect(failed.status).toBe("failure");
    expect(failed.reason).toBe("workflow error");
    expect((failed.result as { __error?: { message: string } }).__error?.message)
      .toContain("模拟：SQLITE_IOERR");
    expect((store.require(child.id).result as { __error?: { message: string } }).__error?.message)
      .toContain("模拟：SQLITE_IOERR");

    // 重试只翻转状态，失败摘要不残留
    store.retryRoot(root.id);
    expect(store.require(root.id).status).toBe("pending");
    expect((store.require(root.id).result as { __error?: unknown }).__error).toBeUndefined();
  });

  test("未达终态归为 llm error，程序错误归为 workflow error", async () => {
    const { classifyFailure, ReactTerminalError } = await import("../agents/workflow-context");
    expect(classifyFailure(new ReactTerminalError("世界观的终态没交出来"))).toBe("llm error");
    expect(classifyFailure(new Error("数据库写失败"))).toBe("workflow error");
  });
});
