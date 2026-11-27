import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../state/db";
import { NovelStore } from "../state/novel-store";
import { WorkflowInstanceStore } from "../state/workflow-instance-store";
import { runWorkflow } from "./workflow-runner";
import { runReactAgent } from "./react";

/**
 * 运行断点写入失败的故障窗口（真实 SDK + 假 HTTP + 真实运行实例）。
 *
 * 设计的中断矩阵要求：onStepEnd 写快照抛错时运行器主动中止本次请求，
 * 下一次模型调用与后续工具业务写入都是零，根记为 workflow error。
 */

const dirs: string[] = [];
const connections: Database[] = [];
afterEach(async () => {
  // 先摘掉引用再关闭：GC 才能回收 SQLite 句柄（Windows 上句柄不释放会让临时目录 EBUSY）
  const closing = connections.splice(0);
  for (const db of closing) db.close();
  closing.length = 0;
  for (const dir of dirs.splice(0)) {
    for (let attempt = 1; ; attempt += 1) {
      try { rmSync(dir, { recursive: true, force: true }); break; }
      catch (error) {
        // 全量并发跑时句柄释放更慢：重试到 20 次（约 1s），仍失败才如实报错
        if (attempt >= 20) throw error;
        Bun.gc(true);
        await Bun.sleep(50);
      }
    }
  }
});

const AGENT_ENV_KEYS = [
  "AGENT_MODEL_PROVIDER", "AGENT_MODEL_API_KEY", "AGENT_MODEL_NAME", "AGENT_MODEL_BASE_URL",
] as const;

test("快照写入失败中止本次请求：后续模型调用与工具业务写入均为零，根记 workflow error", async () => {
  const dir = mkdtempSync(join(tmpdir(), "react-persist-fail-"));
  dirs.push(dir);
  const db = openDatabase(join(dir, "test.db"));
  connections.push(db);
  const novelId = new NovelStore(db).createNovel({ name: "断点失败" }).id;

  const savedEnv = new Map(AGENT_ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries({
    AGENT_MODEL_PROVIDER: "openai",
    AGENT_MODEL_API_KEY: "test-key",
    AGENT_MODEL_NAME: "test-model",
    AGENT_MODEL_BASE_URL: "https://chat-test.example/v1",
  })) process.env[key] = value;
  const originalFetch = globalThis.fetch;
  const originalWarn = globalThis.AI_SDK_LOG_WARNINGS;
  globalThis.AI_SDK_LOG_WARNINGS = false;

  // 每次请求都返回一个工具调用：若未中止，SDK 会继续下一步并再发请求
  let httpRequests = 0;
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    httpRequests += 1;
    const body = JSON.parse(String(init.body)) as { model: string };
    const name = httpRequests === 1 ? "step_a" : "step_b";
    return Response.json({
      id: "chat-1", object: "chat.completion", created: 1, model: body.model,
      choices: [{
        index: 0, finish_reason: "tool_calls",
        message: {
          role: "assistant", content: null,
          tool_calls: [{ id: `call_${httpRequests}`, type: "function", function: { name, arguments: "{}" } }],
        },
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  }) as typeof fetch;

  const toolWrites: string[] = [];
  try {
    const { tool } = await import("ai");
    const { z } = await import("zod");
    const mkTool = (name: string) => tool({
      description: name,
      inputSchema: z.object({}),
      execute: async () => { toolWrites.push(name); return "ok"; },
    });

    const channel = { notify: () => {}, stage: () => {} };
    let rootError = "";
    await runWorkflow(
      { store: new WorkflowInstanceStore(db), novelId, kind: "create", channel },
      async (context) => {
        const saveMessages = context.saveMessages.bind(context);
        let saves = 0;
        context.saveMessages = (system, messages) => {
          saves += 1;
          // 第 1 次是请求前的初始快照；第 2 次是首个 SDK step 结束的快照——在此注入一次写失败
          if (saves === 2) throw new Error("模拟：SQLITE_IOERR");
          return saveMessages(system, messages);
        };
        await context.runStage("audience", {}, () => runReactAgent({
          system: "s", prompt: "p",
          tools: { step_a: mkTool("step_a"), step_b: mkTool("step_b") },
          maxSteps: 6,
          isDone: () => toolWrites.includes("step_b"),
        }));
      },
    ).catch((error: unknown) => { rootError = error instanceof Error ? error.message : String(error); });

    expect(rootError).not.toBe("");
    // 只在首个 step 之前发过一次请求；step_b 的业务写入从未发生
    expect(httpRequests).toBe(1);
    expect(toolWrites).toEqual(["step_a"]);
    const root = new WorkflowInstanceStore(db).listPendingRoots(novelId)[0]!;
    expect(root.status).toBe("failure");
    expect(root.reason).toBe("workflow error");
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.AI_SDK_LOG_WARNINGS = originalWarn;
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("无运行上下文时续跑仍带上上一轮回复与工具结果", async () => {
  const savedEnv = new Map(AGENT_ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries({
    AGENT_MODEL_PROVIDER: "openai",
    AGENT_MODEL_API_KEY: "test-key",
    AGENT_MODEL_NAME: "test-model",
    AGENT_MODEL_BASE_URL: "https://chat-test.example/v1",
  })) process.env[key] = value;
  const originalFetch = globalThis.fetch;
  const originalWarn = globalThis.AI_SDK_LOG_WARNINGS;
  globalThis.AI_SDK_LOG_WARNINGS = false;

  const requests: string[] = [];
  let call = 0;
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    call += 1;
    const body = JSON.parse(String(init.body)) as { model: string; messages: unknown };
    requests.push(JSON.stringify(body.messages));
    // 首轮只输出文本（未达终态）→ 触发续跑；第二轮给出工具调用完成
    const message = call === 1
      ? { role: "assistant", content: "我先说明思路。", tool_calls: undefined }
      : { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "finish", arguments: "{}" } }] };
    return Response.json({
      id: "chat-1", object: "chat.completion", created: 1, model: body.model,
      choices: [{ index: 0, finish_reason: call === 1 ? "stop" : "tool_calls", message }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  }) as typeof fetch;

  try {
    const { tool } = await import("ai");
    const { z } = await import("zod");
    let done = false;
    const result = await runReactAgent({
      system: "s", prompt: "原始任务",
      tools: { finish: tool({ description: "finish", inputSchema: z.object({}), execute: async () => { done = true; return "ok"; } }) },
      isDone: () => done,
      continuationMax: 1,
    });
    expect(result.continuations).toBe(1);
    // 第二次请求必须包含第一轮的助手回复（回归：persist 在无上下文时曾直接返回，丢弃该回复）
    expect(requests[1]).toContain("我先说明思路。");
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.AI_SDK_LOG_WARNINGS = originalWarn;
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test("工具内用户中止不再交给模型：请求立即中止，运行保持 pending", async () => {
  const dir = mkdtempSync(join(tmpdir(), "react-tool-abort-"));
  dirs.push(dir);
  const db = openDatabase(join(dir, "test.db"));
  connections.push(db);
  const novelId = new NovelStore(db).createNovel({ name: "工具中止" }).id;

  const savedEnv = new Map(AGENT_ENV_KEYS.map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries({
    AGENT_MODEL_PROVIDER: "openai", AGENT_MODEL_API_KEY: "test-key",
    AGENT_MODEL_NAME: "test-model", AGENT_MODEL_BASE_URL: "https://chat-test.example/v1",
  })) process.env[key] = value;
  const originalFetch = globalThis.fetch;
  const originalWarn = globalThis.AI_SDK_LOG_WARNINGS;
  globalThis.AI_SDK_LOG_WARNINGS = false;

  // 每轮都返回工具调用：若中止没生效，模型会被反复调用
  let httpRequests = 0;
  globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
    httpRequests += 1;
    const body = JSON.parse(String(init.body)) as { model: string };
    return Response.json({
      id: "chat-1", object: "chat.completion", created: 1, model: body.model,
      choices: [{
        index: 0, finish_reason: "tool_calls",
        message: {
          role: "assistant", content: null,
          tool_calls: [{ id: `call_${httpRequests}`, type: "function", function: { name: "ask", arguments: "{}" } }],
        },
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  }) as typeof fetch;

  try {
    const { tool } = await import("ai");
    const { z } = await import("zod");
    const { UserAbortedError } = await import("../ui/aborted");
    let toolCalls = 0;
    const ask = tool({
      description: "ask",
      inputSchema: z.object({}),
      // 输入通道关闭：ask_user 抛中止（此前会被 SDK 包装成 tool-error 交给模型重试）
      execute: async (): Promise<string> => { toolCalls += 1; throw new UserAbortedError(); },
    });
    let thrown = "";
    await runWorkflow(
      { store: new WorkflowInstanceStore(db), novelId, kind: "create", channel: { notify: () => {}, stage: () => {} } },
      async (context) => {
        await context.runStage("worldview", {}, () =>
          context.runChild({ callKey: "worldview", kind: "worldview" }, () =>
            runReactAgent({
              system: "s", prompt: "p", tools: { ask }, maxSteps: 16, isDone: () => false,
            })));
        return null;
      },
    ).catch((error: unknown) => { thrown = (error as Error).name; });

    expect(thrown).toBe("UserAbortedError");
    // 模型只被调用一次；工具也只执行一次（没有空转到 maxSteps）
    expect(httpRequests).toBe(1);
    expect(toolCalls).toBe(1);
    const root = new WorkflowInstanceStore(db).listPendingRoots(novelId)[0]!;
    // 主动中止不是故障：保持 pending、reason 为空
    expect(root.status).toBe("pending");
    expect(root.reason).toBeNull();
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.AI_SDK_LOG_WARNINGS = originalWarn;
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
