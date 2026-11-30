import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("真实 ReAct 两个响应跨零点，工具执行前记账，账本故障不重发请求", async () => {
  // 独立进程隔离其他用例的 AI SDK mock。
  const probe = `
    import { tool } from "ai";
    import { z } from "zod";
    import { runReactAgent } from "./src/agents/react";
    import { instrumentSessionModels } from "./src/providers/agent-model";
    import { openDatabase } from "./src/state/db";
    import { insertTokenUsage, queryTokenUsage } from "./src/state/token-usage-store";
    import { createTokenUsageWrapper } from "./src/token-usage";
    globalThis.AI_SDK_LOG_WARNINGS = false;
    using db = openDatabase(":memory:");
    const before = new Date(2026, 11, 31, 23, 59, 59, 999);
    const midnight = new Date(2027, 0, 1);
    let requests = 0;
    let records = 0;
    let errors = 0;
    let rowsDuringTool = 0;
    instrumentSessionModels(createTokenUsageWrapper(
      event => {
        if (++records === 3) throw new Error("模拟写库失败");
        insertTokenUsage(db, event);
      },
      () => { errors++; },
      () => requests === 1 ? before : midnight,
    ));
    globalThis.fetch = async () => {
      const first = ++requests === 1;
      return Response.json({
        id: "same-vendor-response-id", created: 1, model: "reported-model",
        choices: [{ index: 0, finish_reason: first ? "tool_calls" : "stop",
          message: first ? { role: "assistant", tool_calls: [{
            id: "call-1", type: "function", function: { name: "inspect", arguments: "{}" },
          }] } : { role: "assistant", content: "完成" },
        }],
        usage: { prompt_tokens: 40, completion_tokens: 2, total_tokens: 43 },
      });
    };
    const options = { system: "测试", prompt: "检查", tools: {
      inspect: tool({ inputSchema: z.object({}), execute: () => {
        rowsDuringTool = db.query("SELECT id FROM llm_token_usage").all().length;
        return "已检查";
      } }),
    } };
    const first = await runReactAgent(options);
    const next = await runReactAgent(options);
    const snapshot = queryTokenUsage(db, 2026, midnight);
    console.log(JSON.stringify({ requests, records, errors, rowsDuringTool,
      steps: first.stepCount, text: next.text, today: snapshot.today, days: snapshot.days, models: snapshot.models }));
  `;
  const child = Bun.spawn([process.execPath, "--eval", probe], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, TZ: "Asia/Shanghai", AGENT_MODEL_PROVIDER: "openai",
      AGENT_MODEL_NAME: "configured-model", AGENT_MODEL_API_KEY: "test-key", AGENT_MODEL_BASE_URL: "https://mock.invalid/v1" },
    stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
  ]);
  expect(exit, stderr).toBe(0);
  expect(JSON.parse(stdout)).toMatchObject({
    requests: 3, records: 3, errors: 1, rowsDuringTool: 1, steps: 2, text: "完成",
    today: { date: "2027-01-01", responses: 1, totalTokens: 43, cacheRate: null },
    days: [{ date: "2026-12-31", responses: 1, totalTokens: 43 }],
    models: [{ modelName: "reported-model", responses: 2, totalTokens: 86 }],
  });
});
