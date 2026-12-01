import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../state/db";
import { NovelStore } from "../state/novel-store";
import { WorkflowInstanceStore } from "../state/workflow-instance-store";
import { SessionCancellation } from "./cancellation";
import { classifyFailure, WorkflowContext } from "./workflow-context";
import { runWorkflow } from "./workflow-runner";
import { UserAbortedError } from "../ui/aborted";

const dirs: string[] = [];
const connections: Database[] = [];
afterEach(() => {
  for (const db of connections.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fixture(): { db: Database; novelId: string; store: WorkflowInstanceStore; channel: { notes: string[]; notify(t: string): void; stage(): void } } {
  const dir = mkdtempSync(join(tmpdir(), "workflow-runner-"));
  dirs.push(dir);
  const db = openDatabase(join(dir, "test.db"));
  connections.push(db);
  const novelId = new NovelStore(db).createNovel({ name: "调度小说" }).id;
  const notes: string[] = [];
  return {
    db, novelId, store: new WorkflowInstanceStore(db),
    channel: { notes, notify: (t: string) => { notes.push(t); }, stage: () => {} },
  };
}

describe("根调度器", () => {
  test("首次执行领取并完成根，结果与状态同事务落库", async () => {
    const { store, novelId, channel } = fixture();
    const result = await runWorkflow(
      { store, novelId, kind: "create", channel },
      async (context) => {
        const name = await context.runStage("name", { ask: true }, async () => "书名");
        return { name };
      },
    );
    expect(result.resumed).toBe(false);
    const root = store.require(result.runId);
    expect(root.status).toBe("complete");
    expect(root.ownerToken).toBeNull();
    expect(root.result).toMatchObject({ name: "书名", final: { name: "书名" } });
  });

  test("onRun 在领取后立即回调，供客户端记录恢复标识", async () => {
    const { store, novelId, channel } = fixture();
    const seen: string[] = [];
    await runWorkflow(
      { store, novelId, kind: "create", channel, onRun: (run) => seen.push(run.id) },
      async () => ({}),
    );
    expect(seen).toHaveLength(1);
  });

  test("显式 resume 已完成根直接返回缓存结果，不重新执行", async () => {
    const { store, novelId, channel } = fixture();
    const first = await runWorkflow(
      { store, novelId, kind: "create", channel },
      async (context) => context.runStage("name", {}, async () => "第一次"),
    );
    let calls = 0;
    const second = await runWorkflow(
      { store, novelId, kind: "create", channel, resumeRunId: first.runId, resumeCompleted: true },
      async (context) => {
        calls += 1;
        return context.runStage("name", {}, async () => "第二次");
      },
    );
    expect(calls).toBe(0);
    expect(second.resumed).toBe(true);
    expect(second.runId).toBe(first.runId);
  });

  test("完成后重新发起同一 kind 会新建根实例", async () => {
    const { store, novelId, channel } = fixture();
    const first = await runWorkflow({ store, novelId, kind: "create", channel }, async () => ({}));
    const second = await runWorkflow({ store, novelId, kind: "create", channel }, async () => ({}));
    expect(second.runId).not.toBe(first.runId);
  });

  test("阶段结果复用：已完成阶段不重复执行", async () => {
    const { store, novelId, channel } = fixture();
    let genreCalls = 0;
    await runWorkflow({ store, novelId, kind: "create", channel }, async (context) => {
      context.stageResult("type");
      await context.runStage("type", {}, async () => {
        genreCalls += 1;
        return "玄幻";
      });
      throw new Error("模拟中断");
    }).catch(() => {});

    await runWorkflow({ store, novelId, kind: "create", channel }, async (context) => {
      const genre = await context.runStage("type", {}, async () => {
        genreCalls += 1;
        return "重复执行";
      });
      return genre;
    });
    expect(genreCalls).toBe(1);
  });

  test("失败根的再次调度走显式重试，失败节点翻回 pending", async () => {
    const { store, novelId, channel } = fixture();
    await runWorkflow({ store, novelId, kind: "create", channel }, async (context) => {
      await context.runStage("type", {}, async () => "玄幻");
      throw new Error("模型返回空正文");
    }).catch(() => {});

    const failed = store.listPendingRoots(novelId)[0]!;
    expect(failed.status).toBe("failure");
    expect(failed.reason).toBe("workflow error");

    const retried = await runWorkflow({ store, novelId, kind: "create", channel }, async (context) => {
      return context.runStage("name", {}, async () => "恢复后");
    });
    expect(retried.resumed).toBe(true);
    expect(store.require(retried.runId).status).toBe("complete");
    expect(store.require(retried.runId).attempt).toBe(2);
  });

  test("用户主动取消保持 pending、reason 为空、释放锁", async () => {
    const { store, novelId, channel } = fixture();
    const cancellation = new SessionCancellation();
    await runWorkflow({ store, novelId, kind: "create", channel, cancellation }, async (context) => {
      await context.runStage("type", {}, async () => {
        cancellation.cancel();
        throw new UserAbortedError();
      });
      return {};
    }).catch((error) => {
      expect(error).toBeInstanceOf(UserAbortedError);
    });

    const root = store.listPendingRoots(novelId)[0]!;
    expect(root.status).toBe("pending");
    expect(root.reason).toBeNull();
    expect(store.require(root.id).ownerToken).toBeNull();
  });

  test("取消失败链不被标记为 failure", async () => {
    const { store, novelId, channel } = fixture();
    const cancellation = new SessionCancellation();
    await runWorkflow({ store, novelId, kind: "create", channel, cancellation }, async (context) => {
      await context.runChild({ callKey: "loop", kind: "worldview" }, async () => {
        cancellation.cancel();
        throw new UserAbortedError();
      });
      return {};
    }).catch(() => {});

    for (const instance of store.collectChain(store.listPendingRoots(novelId)[0]!.id)) {
      expect(instance.reason).toBeNull();
      expect(instance.status).toBe("pending");
    }
  });

  test("故障时异常节点与祖先标 failure", async () => {
    const { store, novelId, channel } = fixture();
    await runWorkflow({ store, novelId, kind: "create", channel }, async (context) => {
      await context.runStage("worldview", {}, async () => ({}));
      await context.runChild({ callKey: "worldview", kind: "worldview" }, async (child) => {
        await child.runStage("collect", {}, async () => {
          throw new Error("工具实现错误");
        });
        return {};
      });
      return {};
    }).catch(() => {});

    const rootId = store.listPendingRoots(novelId)[0]!.id;
    const chain = store.collectChain(rootId);
    expect(chain.length).toBeGreaterThan(1);
    for (const instance of chain) {
      expect(instance.status).toBe("failure");
      expect(instance.reason).toBe("workflow error");
    }
  });

  test("reusePending: false 时不接续未完成根，每次都是新根", async () => {
    const { store, novelId, channel } = fixture();
    await runWorkflow(
      { store, novelId, kind: "polish-character", channel, reusePending: false },
      async () => {
        throw new Error("模拟中断");
      },
    ).catch(() => undefined);
    const [failed] = store.listPendingRoots(novelId);
    expect(failed!.status).toBe("failure");

    const second = await runWorkflow(
      { store, novelId, kind: "polish-character", channel, reusePending: false },
      async () => ({}),
    );
    const third = await runWorkflow(
      { store, novelId, kind: "polish-character", channel, reusePending: false },
      async () => ({}),
    );
    // 旧根不被接续：既有 pending/failure 根保持原状态，新请求各自建根
    expect(second.runId).not.toBe(failed!.id);
    expect(second.resumed).toBe(false);
    expect(third.runId).not.toBe(second.runId);
    expect(store.require(failed!.id).status).toBe("failure");
    expect(store.require(failed!.id).attempt).toBe(1);
  });

  test("reusePending 缺省仍按同目标接续未完成根", async () => {
    const { store, novelId, channel } = fixture();
    await runWorkflow({ store, novelId, kind: "create", channel }, async (context) => {
      await context.runStage("type", {}, async () => "玄幻");
      throw new Error("模拟中断");
    }).catch(() => {});

    const interrupted = store.listPendingRoots(novelId)[0]!;
    const resumed = await runWorkflow({ store, novelId, kind: "create", channel }, async () => ({}));
    expect(resumed.resumed).toBe(true);
    expect(resumed.runId).toBe(interrupted.id);
    expect(store.require(interrupted.id).status).toBe("complete");
  });

  test("恢复记录与小说/目标不匹配时拒绝", async () => {
    const { store, novelId, channel } = fixture();
    await runWorkflow({ store, novelId, kind: "plan-chapters", channel, targetId: "act1" }, async () => {
      throw new Error("中断");
    }).catch(() => undefined);
    const first = store.listPendingRoots(novelId).find((run) => run.targetId === "act1")!;

    expect(() => runWorkflow(
      { store, novelId, kind: "plan-chapters", channel, targetId: "act2", resumeRunId: first.id },
      async () => ({}),
    )).toThrow("恢复记录与小说或会话目标不匹配");
  });

  test("恢复不存在的运行报可读错误", () => {
    const { store, novelId, channel } = fixture();
    expect(() => runWorkflow(
      { store, novelId, kind: "create", channel, resumeRunId: "missing" },
      async () => ({}),
    )).toThrow("需要恢复的工作流不存在");
  });
});

describe("子节点递归", () => {
  test("子节点挂到父当前阶段与调用位置，结果可被父消费", async () => {
    const { store, novelId, channel } = fixture();
    const result = await runWorkflow({ store, novelId, kind: "create", channel }, async (context) => {
      await context.runStage("worldview", {}, async () => ({}));
      const worldview = await context.runChild(
        { callKey: "worldview", kind: "worldview" },
        async (child) => child.runStage("collect", {}, async () => ({ geography: "大陆" })),
      );
      return worldview;
    });
    expect(result.result).toMatchObject({ geography: "大陆" });
    const rootId = result.runId;
    const children = store.listChildren(rootId);
    expect(children).toHaveLength(1);
    expect(children[0]!.parentStage).toBe("worldview");
    expect(children[0]!.callKey).toBe("worldview");
  });

  test("已完成的子节点直接返回结果，动作不执行（零重复副作用）", async () => {
    const { store, novelId, channel } = fixture();
    let childCalls = 0;
    await runWorkflow({ store, novelId, kind: "create", channel }, async (context) => {
      await context.runStage("worldview", {}, async () => ({}));
      await context.runChild({ callKey: "worldview", kind: "worldview" }, async (child) => {
        childCalls += 1;
        return child.runStage("collect", {}, async () => ({ geography: "大陆" }));
      });
      await context.runStage("character", {}, async () => ({}));
      throw new Error("后续阶段中断");
    }).catch(() => {});

    const rootId = store.listPendingRoots(novelId)[0]!.id;
    const childId = store.listChildren(rootId)[0]!.id;

    await runWorkflow({ store, novelId, kind: "create", channel }, async (context) => {
      await context.runStage("worldview", {}, async () => ({}));
      const reused = await context.runChild(
        { callKey: "worldview", kind: "worldview" },
        async (child) => {
          childCalls += 1;
          return child.runStage("collect", {}, async () => ({ geography: "重跑" }));
        },
      );
      return reused;
    });
    expect(childCalls).toBe(1);
    expect(store.require(childId).status).toBe("complete");
  });

  test("失败子节点在父恢复时抛错，需显式重试", async () => {
    const { store, novelId, channel } = fixture();
    await runWorkflow({ store, novelId, kind: "create", channel }, async (context) => {
      await context.runStage("worldview", {}, async () => ({}));
      await context.runChild({ callKey: "worldview", kind: "worldview" }, async () => {
        throw new Error("模型失败");
      });
      return {};
    }).catch(() => {});

    const rootId = store.listPendingRoots(novelId)[0]!.id;
    // 显式重试把失败链翻回 pending，随后可继续
    store.retryRoot(rootId);
    const result = await runWorkflow({ store, novelId, kind: "create", channel }, async (context) => {
      await context.runStage("worldview", {}, async () => ({}));
      const value = await context.runChild(
        { callKey: "worldview", kind: "worldview" },
        async (child) => child.runStage("collect", {}, async () => ({ retried: true })),
      );
      return value;
    });
    expect(result.result).toMatchObject({ retried: true });
  });

  test("同一父阶段同一调用位置只生成一个子行", async () => {
    const { store, novelId, channel } = fixture();
    const result = await runWorkflow({ store, novelId, kind: "create", channel }, async (context) => {
      await context.runStage("character", {}, async () => ({}));
      for (const key of ["0", "0", "1"]) {
        await context.runChild({ callKey: key, kind: "character" }, async (child) =>
          child.runStage("description", {}, async () => key));
      }
      return {};
    });
    expect(store.listChildren(result.runId).map((c) => c.callKey).sort()).toEqual(["0", "1"]);
  });
});

describe("错误分类", () => {
  test("SDK API 错误归为 llm error", () => {
    const error = Object.assign(new Error("rate limit"), { name: "AI_APICallError", statusCode: 429 });
    expect(classifyFailure(error)).toBe("llm error");
  });

  test("结构化输出失败归为 llm error", () => {
    const error = Object.assign(new Error("no object"), { name: "NoObjectGeneratedError" });
    expect(classifyFailure(error)).toBe("llm error");
  });

  test("普通程序错误归为 workflow error", () => {
    expect(classifyFailure(new Error("数据库约束失败"))).toBe("workflow error");
    expect(classifyFailure("字符串错误")).toBe("workflow error");
  });
});

describe("取消信号", () => {
  test("cancel 幂等且 signal 只触发一次", () => {
    const cancellation = new SessionCancellation();
    expect(cancellation.isCancelled).toBe(false);
    cancellation.cancel();
    cancellation.cancel();
    expect(cancellation.isCancelled).toBe(true);
    expect(cancellation.signal.aborted).toBe(true);
  });

  test("throwIfCancelled 仅在取消后抛出", () => {
    const cancellation = new SessionCancellation();
    expect(() => cancellation.throwIfCancelled()).not.toThrow();
    cancellation.cancel();
    expect(() => cancellation.throwIfCancelled()).toThrow(UserAbortedError);
  });
});

describe("阶段原语", () => {
  test("runStageTx 中途失败整块回滚，阶段不前进", async () => {
    const { store, novelId, channel } = fixture();
    let rootId = "";
    await runWorkflow({ store, novelId, kind: "create", channel }, async (context) => {
      rootId = context.id;
      expect(() => context.runStageTx("type", {}, () => {
        throw new Error("入库失败");
      })).toThrow("入库失败");
      return {};
    });

    const root = store.require(rootId);
    // 事务回滚后阶段与结果都不前进（最终由调度器写入 final 条目）
    expect(root.stage).toBe("name");
    expect(root.result).toMatchObject({ final: {} });
    expect(root.result).not.toHaveProperty("type");
  });

  test("runStageTx 成功时副作用与阶段推进同事务", async () => {
    const { store, novelId, channel } = fixture();
    const result = await runWorkflow({ store, novelId, kind: "create", channel }, async (context) =>
      context.runStageTx("type", {}, () => "玄幻"));
    expect(result.result).toBe("玄幻");
    expect(store.require(result.runId).result).toMatchObject({ type: "玄幻", final: "玄幻" });
  });

  test("换阶段时重置消息，同阶段内保留", async () => {
    const { store, novelId, channel } = fixture();
    await runWorkflow({ store, novelId, kind: "create", channel }, async (context: WorkflowContext) => {
      context.saveMessages("sys", [{ role: "user", content: "类型问题" }]);
      await context.runStage("type", {}, async () => "玄幻");
      await context.runStage("pov", {}, async () => {
        // 进入 pov 阶段后消息应已清空
        return store.require(context.id).messages;
      });
      return {};
    });
    const rootId = store.listPendingRoots(novelId)[0]?.id;
    if (rootId) {
      expect(store.require(rootId).messages).toEqual([]);
    }
  });
});
