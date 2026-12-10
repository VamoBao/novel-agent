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
  generateText: async ({ tools, messages, onStepEnd }: {
    tools: Record<string, MockTool>;
    messages: { role: string; content: unknown }[];
    onStepEnd?: (step: { usage?: unknown; response: { messages: unknown[] } }) => void;
  }) => {
    seenMessages.push(JSON.stringify(messages));
    // 一次调用内模拟 SDK 的完整 step 循环：每步结束回报 onStepEnd（断点落库与真实 SDK 一致）
    const stepMessages: unknown[] = [];
    let steps = 0;
    while (true) {
      const turns = script.shift() ?? [];
      if (turns.length === 0) break;
      steps += 1;
      const outputs: unknown[] = [];
      for (const [index, call] of turns.entries()) {
        const t = tools[call.tool];
        if (!t) throw new Error(`脚本调用了未注册的工具：${call.tool}`);
        // 工具真实返回值进 tool-result：确认门的工具结果携带草稿快照，恢复时据此重建
        outputs.push(await t.execute(call.args as never, { toolCallId: `call_${steps}_${index}`, messages: [] }));
      }
      const current: unknown[] = [
        { role: "assistant", content: turns.map((call, index) => ({ type: "tool-call", toolCallId: `call_${steps}_${index}`, toolName: call.tool, input: call.args })) },
        ...turns.map((call, index) => ({
          role: "tool",
          content: [{ type: "tool-result", toolCallId: `call_${steps}_${index}`, toolName: call.tool, output: { type: "json", value: outputs[index] } }],
        })),
      ];
      stepMessages.push(...current);
      onStepEnd?.({ usage: undefined, response: { messages: current } });
    }
    return { text: "", steps: Array.from({ length: steps }, () => ({})), finishReason: "tool-calls", response: { messages: stepMessages } };
  },
  generateObject: async () => ({ object: undefined }),
  hasToolCall: () => () => false,
  stepCountIs: () => () => false,
}));

const { runWorkflow } = await import("./workflow-runner");
const { collectWorldview, ACCEPTED_WORLDVIEW_FORMAT } = await import("../workflows/agents/worldview-agent");
const { FakeChannel } = await import("../ui/fake-channel");
const { UserAbortedError } = await import("../ui/aborted");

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
/** 首次提交入参：两个可选字段必须显式给出 */
const worldviewSubmission = {
  background: { geography: "九州大陆", fantasyAttributes: null, realWorldMapping: null },
  taboos: ["不可出现现代科技"],
};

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
          child.runStage("collect", {}, () => collectWorldview(description, new FakeChannel([true])))));
      return found;
    },
  );
  return { runId: id, worldview: result.result };
}

test("世界观循环落在 react-loop 子实例：消息与接纳凭据写在该行，业务节点行只留阶段产物", async () => {
  const { store, novelId } = fixture();
  script = [[{ tool: "submit_worldview", args: { worldview: worldviewSubmission } }]];
  const { runId } = await runCollect(store, novelId, "九州大陆，灵脉断绝");
  const children = store.listChildren(runId);
  const worldviewChild = children.find((c) => c.kind === "worldview")!;
  const loop = store.listChildren(worldviewChild.id).find((c) => c.kind === "react-loop")!;
  expect(loop).toBeDefined();
  expect(loop.parentStage).toBe("collect");
  expect(loop.callKey).toBe("react-loop");
  expect(loop.messages.length).toBeGreaterThan(0);
  expect((loop.result as { __accepted?: unknown }).__accepted)
    .toEqual({ format: ACCEPTED_WORLDVIEW_FORMAT, worldview });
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
  script = [[{ tool: "submit_worldview", args: { worldview: worldviewSubmission } }]];
  // 失败根由调度器显式重试（客户端「继续上次创作」走同一路径）
  await runWorkflow(
    { store, novelId, kind: "create", channel, resumeRunId: runId, resumeCompleted: true },
    async (context) => {
      await context.runStage("worldview", {}, () =>
        context.runChild({ callKey: "worldview", kind: "worldview" }, (child) =>
          child.runStage("collect", {}, () => collectWorldview("九州大陆", new FakeChannel([true])))));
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
  script = [[{ tool: "submit_worldview", args: { worldview: worldviewSubmission } }]];
  await runWorkflow(
    { store, novelId, kind: "create", channel, resumeRunId: runId, resumeCompleted: true },
    async (context) => {
      await context.runStage("worldview", {}, () =>
        context.runChild({ callKey: "worldview", kind: "worldview" }, (child) =>
          child.runStage("collect", {}, () => collectWorldview("新的世界观描述", new FakeChannel([true])))));
      return null;
    },
  );
  expect(seenMessages).toHaveLength(1);
  expect(seenMessages[0]).toContain("新的世界观描述");
  expect(seenMessages[0]).not.toContain("旧清单的问题？");
});

/** 用脚本化通道跑一次世界观收集（首次或恢复）；返回根 ID 与交付结果。 */
async function gateRun(
  store: WorkflowInstanceStore, novelId: string, description: string,
  channel: InstanceType<typeof FakeChannel>,
  opts: { runId?: string; onRun?: (id: string) => void } = {},
): Promise<{ runId: string; result: unknown }> {
  let id = opts.runId ?? "";
  const result = await runWorkflow(
    {
      store, novelId, kind: "create", channel,
      ...(opts.runId === undefined ? {} : { resumeRunId: opts.runId, resumeCompleted: true }),
      onRun: (run) => { id = run.id; opts.onRun?.(run.id); },
    },
    async (context) => {
      const found = await context.runStage("worldview", {}, () =>
        context.runChild({ callKey: "worldview", kind: "worldview" }, (child) =>
          child.runStage("collect", {}, () => collectWorldview(description, channel))));
      return found;
    },
  );
  return { runId: id, result: result.result };
}

const reviseGeography = {
  tool: "revise_worldview",
  args: { edits: [{ sources: [1], field: "geography", op: "set", value: "东海群岛" }] },
};

test("断点 B：拒绝并落库后中断，恢复直接按已落库反馈修改，不重出同一稿的确认卡", async () => {
  const { store, novelId } = fixture();
  script = [[{ tool: "submit_worldview", args: { worldview: worldviewSubmission } }]];
  let runId = "";
  const first = new FakeChannel([false, "把地理改成东海群岛", null]);
  await expect(gateRun(store, novelId, "九州大陆", first, { onRun: (id) => { runId = id; } }))
    .rejects.toBeInstanceOf(UserAbortedError);

  // 恢复：第一次请求就带着已落库的被拒结果（含反馈原文），模型直接修改并再次提交
  seenMessages = [];
  script = [[reviseGeography, { tool: "submit_worldview", args: {} }]];
  const resume = new FakeChannel([true]);
  const { result } = await gateRun(store, novelId, "九州大陆", resume, { runId });
  expect(resume.calls.map((call) => call.method)).toEqual(["askConfirm"]);
  expect(seenMessages[0]).toContain("把地理改成东海群岛");
  const views = resume.views.filter((view) => view.kind === "worldview");
  expect(views).toHaveLength(1);
  expect(views[0]).toMatchObject({
    changes: [{ sources: [1], field: "geography", op: "set", before: "九州大陆", after: "东海群岛" }],
  });
  expect(result).toEqual({ background: { geography: "东海群岛" }, taboos: ["不可出现现代科技"] });
});

test("断点 C：修改成功落库后中断，恢复后的确认卡带本轮改动", async () => {
  const { store, novelId } = fixture();
  script = [
    [{ tool: "submit_worldview", args: { worldview: worldviewSubmission } }],
    [reviseGeography],
  ];
  let runId = "";
  const first = new FakeChannel([false, "把地理改成东海群岛", null]);
  await expect(gateRun(store, novelId, "九州大陆", first, { onRun: (id) => { runId = id; } }))
    .rejects.toBeInstanceOf(UserAbortedError);

  script = [[{ tool: "submit_worldview", args: {} }]];
  const resume = new FakeChannel([true]);
  const { result } = await gateRun(store, novelId, "九州大陆", resume, { runId });
  const views = resume.views.filter((view) => view.kind === "worldview");
  expect(views[0]).toMatchObject({
    changes: [{ sources: [1], field: "geography", op: "set", before: "九州大陆", after: "东海群岛" }],
  });
  expect(result).toEqual({ background: { geography: "东海群岛" }, taboos: ["不可出现现代科技"] });
});

test("断点 D：修订后停在确认卡时中断，恢复重新出卡且此前的修改不丢", async () => {
  const { store, novelId } = fixture();
  script = [
    [{ tool: "submit_worldview", args: { worldview: worldviewSubmission } }],
    [reviseGeography],
    [{ tool: "submit_worldview", args: {} }],
  ];
  let runId = "";
  const first = new FakeChannel([false, "把地理改成东海群岛", null]);
  await expect(gateRun(store, novelId, "九州大陆", first, { onRun: (id) => { runId = id; } }))
    .rejects.toBeInstanceOf(UserAbortedError);

  script = [[{ tool: "submit_worldview", args: {} }]];
  const resume = new FakeChannel([true]);
  const { result } = await gateRun(store, novelId, "九州大陆", resume, { runId });
  const views = resume.views.filter((view) => view.kind === "worldview");
  expect(views[0]).toMatchObject({
    changes: [{ sources: [1], field: "geography", op: "set", before: "九州大陆", after: "东海群岛" }],
  });
  expect(result).toEqual({ background: { geography: "东海群岛" }, taboos: ["不可出现现代科技"] });
});

test("断点 E：停在反馈输入框时中断，未提交的反馈无损失，恢复重新出确认卡", async () => {
  const { store, novelId } = fixture();
  script = [[{ tool: "submit_worldview", args: { worldview: worldviewSubmission } }]];
  let runId = "";
  const first = new FakeChannel([false, null]);
  await expect(gateRun(store, novelId, "九州大陆", first, { onRun: (id) => { runId = id; } }))
    .rejects.toBeInstanceOf(UserAbortedError);

  // 被拒步骤未落库：草稿为空，模型重新提交并重新出确认卡
  script = [[{ tool: "submit_worldview", args: { worldview: worldviewSubmission } }]];
  const resume = new FakeChannel([true]);
  const { result } = await gateRun(store, novelId, "九州大陆", resume, { runId });
  expect(resume.calls.map((call) => call.method)).toEqual(["askConfirm"]);
  expect(result).toEqual({ background: { geography: "九州大陆" }, taboos: ["不可出现现代科技"] });
});

test("断点 F：旧语义的接纳凭据不交付，恢复后重新确认", async () => {
  const { store, novelId } = fixture();
  script = [[{ tool: "ask_user", args: { question: "旧追问" } }]];
  const first = new FakeChannel(["旧回答"]);
  await expect(gateRun(store, novelId, "九州大陆", first)).rejects.toThrow("未能在");
  const root = store.listPendingRoots(novelId)[0]!;
  const worldviewChild = store.findChild(root.id, "worldview", "worldview")!;
  const loop = store.findChild(worldviewChild.id, "collect", "react-loop")!;
  // 直接改库注入旧语义凭据（不经 acquireRoot，避免把根翻回 pending 跳过失败重试）
  const loopRow = store.require(loop.id);
  store.db.prepare("UPDATE workflow_instances SET result = ? WHERE id = ?").run(
    JSON.stringify({
      ...((loopRow.result ?? {}) as Record<string, unknown>),
      __accepted: { background: { geography: "旧草稿" }, taboos: ["旧禁忌"] },
    }),
    loop.id,
  );

  script = [[{ tool: "submit_worldview", args: { worldview: worldviewSubmission } }]];
  const resume = new FakeChannel([true]);
  const { result } = await gateRun(store, novelId, "九州大陆", resume, { runId: root.id });
  expect(resume.calls.map((call) => call.method)).toEqual(["askConfirm"]);
  expect(result).toEqual({ background: { geography: "九州大陆" }, taboos: ["不可出现现代科技"] });
  const accepted = (store.require(loop.id).result as { __accepted?: { format?: string } }).__accepted;
  expect(accepted?.format).toBe(ACCEPTED_WORLDVIEW_FORMAT);
});
