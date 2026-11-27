import { afterEach, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { modelMessageSchema } from "ai";
import { openDatabase } from "../state/db";
import { NovelStore } from "../state/novel-store";
import { WorkflowInstanceStore } from "../state/workflow-instance-store";

/**
 * react-loop 子实例与消息续跑（设计文档的「消息递归恢复」条款）。
 *
 * 每个 ReAct 调用一个 ReactLoopSession：消息与接纳凭据落在循环行上；
 * 恢复时提示词一致则续跑，提示词变化则换新上下文。
 */

type MockTool = { execute: (input: never, options: unknown) => Promise<unknown> };
/** 每次 generateText 调用消费一轮脚本；同时记录收到的 messages */
let script: { tool: string; args: unknown }[][] = [];
let seenMessages: string[] = [];

mock.module("ai", () => ({
  modelMessageSchema,
  tool: (spec: unknown) => spec,
  generateText: async ({ tools, messages }: { tools: Record<string, MockTool>; messages: { role: string; content: unknown }[] }) => {
    seenMessages.push(JSON.stringify(messages));
    // 一次调用内模拟 SDK 的完整 step 循环：脚本用到「终态工具」为止
    const stepMessages: unknown[] = [];
    let steps = 0;
    while (true) {
      const turns = script.shift() ?? [];
      if (turns.length === 0) break;
      steps += 1;
      for (const call of turns) {
        const t = tools[call.tool];
        if (!t) throw new Error(`脚本调用了未注册的工具：${call.tool}`);
        await t.execute(call.args as never, { toolCallId: `call_${steps}_${call.tool}`, messages: [] });
      }
      stepMessages.push(
        { role: "assistant", content: turns.map((call) => ({ type: "tool-call", toolCallId: `call_${steps}_${call.tool}`, toolName: call.tool, input: call.args })) },
        ...turns.map((call) => ({
          role: "tool",
          content: [{ type: "tool-result", toolCallId: `call_${steps}_${call.tool}`, toolName: call.tool, output: { type: "text", value: "ok" } }],
        })),
      );
    }
    return { text: "", steps: Array.from({ length: steps }, () => ({})), finishReason: "tool-calls", response: { messages: stepMessages } };
  },
  generateObject: async () => ({ object: undefined }),
  hasToolCall: () => () => false,
  stepCountIs: () => () => false,
}));

const { runWorkflow } = await import("./workflow-runner");
const { collectWorldview } = await import("../workflows/agents/worldview-agent");
const { FakeChannel } = await import("../ui/fake-channel");

const dirs: string[] = [];
const connections: Database[] = [];
afterEach(async () => {
  for (const db of connections.splice(0)) db.close();
  for (const dir of dirs.splice(0)) {
    for (let attempt = 1; ; attempt += 1) {
      try { rmSync(dir, { recursive: true, force: true }); break; }
      catch (error) { if (attempt >= 5) throw error; Bun.gc(true); await Bun.sleep(20); }
    }
  }
  script = [];
  seenMessages = [];
});

function fixture(): { novelId: string; store: WorkflowInstanceStore; db: Database } {
  const dir = mkdtempSync(join(tmpdir(), "react-loop-"));
  dirs.push(dir);
  const db = openDatabase(join(dir, "test.db"));
  connections.push(db);
  const novelId = new NovelStore(db).createNovel({ name: "循环恢复" }).id;
  return { db, novelId, store: new WorkflowInstanceStore(db) };
}

const channel = { notify: () => {}, stage: () => {} };
const worldview = { background: { geography: "九州大陆" }, taboos: ["不可出现现代科技"] };

/** 在世界观子实例里跑一次 collectWorldview。 */
async function runCollect(
  store: WorkflowInstanceStore, novelId: string, description: string, runId?: string,
): Promise<{ runId: string; worldview: unknown }> {
  let id = runId ?? "";
  const result = await runWorkflow(
    {
      store, novelId, kind: "create", channel,
      ...(runId === undefined ? {} : { resumeRunId: runId, resumeCompleted: true }),
      onRun: (run) => { id = run.id; },
    },
    async (context) => {
      // 每次恢复都从 create.worldview 进入世界观子实例（与真实编排一致）
      const found = await context.runStage("worldview", {}, () =>
        context.runChild({ callKey: "worldview", kind: "worldview" }, (child) =>
          child.runStage("collect", {}, () => collectWorldview(description, new FakeChannel([])))));
      return found;
    },
  );
  return { runId: id, worldview: result.result };
}

test("世界观循环落在 react-loop 子实例：消息与接纳凭据写在该行，业务节点行只留阶段产物", async () => {
  const { store, novelId } = fixture();
  script = [[{ tool: "submit_worldview", args: worldview }]];
  const { runId } = await runCollect(store, novelId, "九州大陆，灵脉断绝");
  const children = store.listChildren(runId);
  const worldviewChild = children.find((c) => c.kind === "worldview")!;
  const loop = store.listChildren(worldviewChild.id).find((c) => c.kind === "react-loop")!;
  expect(loop).toBeDefined();
  expect(loop.parentStage).toBe("collect");
  expect(loop.callKey).toBe("react-loop");
  expect(loop.messages.length).toBeGreaterThan(0);
  expect((loop.result as { __accepted?: unknown }).__accepted).toEqual(worldview);
  // 世界观子实例自身不承载模型消息与接纳凭据
  expect(worldviewChild.messages).toEqual([]);
  expect((worldviewChild.result as { __accepted?: unknown }).__accepted).toBeUndefined();
});

test("提示词未变时续跑已保存历史：第二次请求带上上一轮的助手消息与工具结果", async () => {
  const { store, novelId } = fixture();
  // 第一次：只调用 ask_user（未交终态）→ 循环结束但未达成终态，抛 ReactTerminalError，根记为失败
  script = [[{ tool: "ask_user", args: { question: "这个世界的禁忌是什么？" } }]];
  let runId = "";
  await expect(runWorkflow(
    { store, novelId, kind: "create", channel, onRun: (run) => { runId = run.id; } },
    async (context) => {
      await context.runStage("worldview", {}, () =>
        context.runChild({ callKey: "worldview", kind: "worldview" }, (child) =>
          child.runStage("collect", {}, () => collectWorldview("九州大陆", new FakeChannel(["不可出现现代科技"])))));
      return null;
    },
  )).rejects.toThrow("未能在");
  const worldviewChild = store.listChildren(runId).find((c) => c.kind === "worldview")!;
  const loopBefore = store.listChildren(worldviewChild.id).find((c) => c.kind === "react-loop")!;
  expect(loopBefore.messages.length).toBeGreaterThan(1);

  // 第二次：同一提示词 → 首个请求即带上已保存历史（会话续跑，而不是从零重问）
  seenMessages = [];
  script = [[{ tool: "submit_worldview", args: worldview }]];
  // 失败根由调度器显式重试（客户端「继续上次创作」走同一路径）
  await runWorkflow(
    { store, novelId, kind: "create", channel, resumeRunId: runId, resumeCompleted: true },
    async (context) => {
      await context.runStage("worldview", {}, () =>
        context.runChild({ callKey: "worldview", kind: "worldview" }, (child) =>
          child.runStage("collect", {}, () => collectWorldview("九州大陆", new FakeChannel(["不可出现现代科技", "不可修仙"])))));
      return null;
    },
  );
  expect(seenMessages.length).toBeGreaterThan(0);
  expect(seenMessages[0]).toContain("这个世界的禁忌是什么？");
  expect(seenMessages[0]).toContain("tool-result");
});

test("提示词变化时换新上下文：不沿用旧清单继续", async () => {
  const { store, novelId } = fixture();
  script = [[{ tool: "ask_user", args: { question: "旧清单的问题？" } }]];
  let runId = "";
  await expect(runWorkflow(
    { store, novelId, kind: "create", channel, onRun: (run) => { runId = run.id; } },
    async (context) => {
      await context.runStage("worldview", {}, () =>
        context.runChild({ callKey: "worldview", kind: "worldview" }, (child) =>
          child.runStage("collect", {}, () => collectWorldview("旧的世界观描述", new FakeChannel(["旧回答"])))));
      return null;
    },
  )).rejects.toThrow("未能在");

  // 描述变了（提示词不同）：新请求不得包含旧历史
  seenMessages = [];
  script = [[{ tool: "submit_worldview", args: worldview }]];
  await runWorkflow(
    { store, novelId, kind: "create", channel, resumeRunId: runId, resumeCompleted: true },
    async (context) => {
      await context.runStage("worldview", {}, () =>
        context.runChild({ callKey: "worldview", kind: "worldview" }, (child) =>
          child.runStage("collect", {}, () => collectWorldview("新的世界观描述", new FakeChannel(["新回答"])))));
      return null;
    },
  );
  expect(seenMessages).toHaveLength(1);
  expect(seenMessages[0]).toContain("新的世界观描述");
  expect(seenMessages[0]).not.toContain("旧清单的问题？");
});
