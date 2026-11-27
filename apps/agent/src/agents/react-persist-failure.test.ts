import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

/**
 * ReAct 运行器的中断与续跑（真实 SDK + 假 HTTP + 真实运行实例）。
 *
 * 每个用例在独立子进程里跑：本仓库有多个测试文件用 `mock.module("ai")` 替换 SDK，
 * 同进程并行会互相覆盖，只有独立进程才能保证这里用的是真实 SDK 与自己的 fetch。
 */

async function probe(body: string): Promise<Record<string, unknown>> {
  const script = `
    globalThis.AI_SDK_LOG_WARNINGS = false;
    const { openDatabase } = await import('./src/state/db');
    const { NovelStore } = await import('./src/state/novel-store');
    const { WorkflowInstanceStore } = await import('./src/state/workflow-instance-store');
    const { runWorkflow } = await import('./src/agents/workflow-runner');
    const { runReactAgent } = await import('./src/agents/react');
    const { UserAbortedError } = await import('./src/ui/aborted');
    const { SessionCancellation } = await import('./src/agents/cancellation');
    const { tool } = await import('ai');
    const { z } = await import('zod');
    const fs = await import('node:fs');
    const os = await import('node:os');
    const path = await import('node:path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'react-interrupt-'));
    const db = openDatabase(path.join(dir, 'test.db'));
    const novelId = new NovelStore(db).createNovel({ name: '中断' }).id;
    const store = new WorkflowInstanceStore(db);
    const channel = { notify: () => {}, stage: () => {} };
    const result = await (async () => {
      ${body}
    })();
    db.close();
    process.stdout.write(JSON.stringify(result));
  `;
  const proc = Bun.spawn([process.execPath, "--eval", script], {
    cwd: fileURLToPath(new URL("../..", import.meta.url)),
    env: {
      ...process.env,
      AGENT_MODEL_PROVIDER: "openai",
      AGENT_MODEL_API_KEY: "test-key",
      AGENT_MODEL_NAME: "test-model",
      AGENT_MODEL_BASE_URL: "https://chat-test.example/v1",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  expect(stderr).toBe("");
  expect(exit).toBe(0);
  return JSON.parse(stdout) as Record<string, unknown>;
}

test("快照写入失败中止本次请求：后续模型调用与工具业务写入均为零，根记 workflow error", async () => {
  const out = await probe(`
    // 每次请求都返回工具调用：若中止没生效，SDK 会继续下一步并再发请求
    let httpRequests = 0;
    globalThis.fetch = async (_url, init) => {
      httpRequests += 1;
      const model = JSON.parse(String(init.body)).model;
      const name = httpRequests === 1 ? 'step_a' : 'step_b';
      return Response.json({
        id: 'chat-1', object: 'chat.completion', created: 1, model,
        choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
          tool_calls: [{ id: 'call_' + httpRequests, type: 'function', function: { name, arguments: '{}' } }] } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    };
    const toolWrites = [];
    const mkTool = (name) => tool({ description: name, inputSchema: z.object({}),
      execute: async () => { toolWrites.push(name); return 'ok'; } });
    let rootError = '';
    await runWorkflow({ store, novelId, kind: 'create', channel }, async (context) => {
      const saveMessages = context.saveMessages.bind(context);
      let saves = 0;
      context.saveMessages = (system, messages) => {
        saves += 1;
        // 第 1 次是请求前的初始快照；第 2 次是首个 step 结束的快照——注入一次写失败
        if (saves === 2) throw new Error('模拟：SQLITE_IOERR');
        return saveMessages(system, messages);
      };
      await context.runStage('audience', {}, () => runReactAgent({
        system: 's', prompt: 'p',
        tools: { step_a: mkTool('step_a'), step_b: mkTool('step_b') },
        maxSteps: 6, isDone: () => toolWrites.includes('step_b'),
      }));
    }).catch((error) => { rootError = error instanceof Error ? error.message : String(error); });
    const root = store.listPendingRoots(novelId)[0];
    return { rootError, httpRequests, toolWrites, status: root && root.status, reason: root && root.reason };
  `);
  expect(out.rootError).not.toBe("");
  // 只在首个 step 之前发过一次请求；step_b 的业务写入从未发生
  expect(out.httpRequests).toBe(1);
  expect(out.toolWrites).toEqual(["step_a"]);
  expect(out.status).toBe("failure");
  expect(out.reason).toBe("workflow error");
});

test("工具内用户中止不再交给模型：请求立即中止，运行保持 pending", async () => {
  const out = await probe(`
    let httpRequests = 0;
    globalThis.fetch = async (_url, init) => {
      httpRequests += 1;
      const model = JSON.parse(String(init.body)).model;
      return Response.json({
        id: 'chat-1', object: 'chat.completion', created: 1, model,
        choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
          tool_calls: [{ id: 'call_' + httpRequests, type: 'function', function: { name: 'ask', arguments: '{}' } }] } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    };
    let toolCalls = 0;
    const ask = tool({ description: 'ask', inputSchema: z.object({}),
      // 输入通道关闭：ask_user 抛中止（此前会被 SDK 包装成 tool-error 交给模型重试）
      execute: async () => { toolCalls += 1; throw new UserAbortedError(); } });
    let thrown = '';
    await runWorkflow({ store, novelId, kind: 'create', channel }, async (context) => {
      await context.runStage('worldview', {}, () =>
        context.runChild({ callKey: 'worldview', kind: 'worldview' }, () =>
          runReactAgent({ system: 's', prompt: 'p', tools: { ask }, maxSteps: 16, isDone: () => false })));
      return null;
    }).catch((error) => { thrown = error instanceof Error ? error.name : String(error); });
    const root = store.listPendingRoots(novelId)[0];
    return { thrown, httpRequests, toolCalls, status: root && root.status, reason: root && root.reason };
  `);
  expect(out.thrown).toBe("UserAbortedError");
  // 模型只被调用一次、工具也只执行一次（没有空转到 maxSteps）
  expect(out.httpRequests).toBe(1);
  expect(out.toolCalls).toBe(1);
  // 主动中止不是故障：保持 pending、reason 为空
  expect(out.status).toBe("pending");
  expect(out.reason).toBeNull();
});

test("无运行上下文时续跑仍带上上一轮回复与工具结果", async () => {
  const out = await probe(`
    const requests = [];
    let call = 0;
    globalThis.fetch = async (_url, init) => {
      call += 1;
      const parsed = JSON.parse(String(init.body));
      requests.push(JSON.stringify(parsed.messages));
      // 首轮只输出文本（未达终态）→ 触发续跑；第二轮给出工具调用完成
      const message = call === 1
        ? { role: 'assistant', content: '我先说明思路。', tool_calls: undefined }
        : { role: 'assistant', content: null,
            tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'finish', arguments: '{}' } }] };
      return Response.json({
        id: 'chat-1', object: 'chat.completion', created: 1, model: parsed.model,
        choices: [{ index: 0, finish_reason: call === 1 ? 'stop' : 'tool_calls', message }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    };
    let done = false;
    const result = await runReactAgent({
      system: 's', prompt: '原始任务',
      tools: { finish: tool({ description: 'finish', inputSchema: z.object({}),
        execute: async () => { done = true; return 'ok'; } }) },
      isDone: () => done, continuationMax: 1,
    });
    return { continuations: result.continuations, requests };
  `);
  expect(out.continuations).toBe(1);
  const requests = out.requests as string[];
  // 第二次请求必须包含第一轮的助手回复（回归：persist 曾直接返回，丢弃该回复）
  expect(requests[1]).toContain("我先说明思路。");
});

test("主动取消：根保持 pending 且释放执行权", async () => {
  const out = await probe(`
    const cancellation = new SessionCancellation();
    let runId = '';
    await runWorkflow(
      { store, novelId, kind: 'create', channel, cancellation, onRun: (run) => { runId = run.id; } },
      async (context) => {
        await context.runStage('type', {}, async () => '玄幻');
        // 模拟宿主 stop：取消信号触发后运行链抛中止
        cancellation.cancel();
        throw new UserAbortedError();
      },
    ).catch(() => undefined);
    const root = store.require(runId);
    const stages = root.result || {};
    return {
      status: root.status, reason: root.reason,
      ownerPid: root.ownerPid, ownerToken: root.ownerToken,
      stageType: stages.type == null ? null : stages.type,
    };
  `);
  expect(out.status).toBe("pending");
  expect(out.reason).toBeNull();
  // 关键：收尾执行了，执行权已释放（否则新进程会报「仍被活进程占用」）
  expect(out.ownerPid).toBeNull();
  expect(out.ownerToken).toBeNull();
  // 已提交的阶段结果保留，恢复可直接续跑
  expect(out.stageType).toBe("玄幻");
});
