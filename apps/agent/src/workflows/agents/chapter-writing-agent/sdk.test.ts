import { expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentMessageSchema } from "@novel/shared";
import { openDatabase } from "../../../state/db";

// 独立进程避免其他测试的 mock.module("ai") 污染。跑真实工作流、SDK、SQLite，
// 只替换 HTTP 边界；验证段落补丁、缓存选项、审校输入和诊断。
const bootstrap = `
  import { openDatabase } from './src/state/db';
  import { NovelStore } from './src/state/novel-store';
  import { OutlineStore } from './src/state/outline-store';
  import { WorldviewStore } from './src/state/worldview-store';
  import { DocumentStore } from './src/state/document-store';
  import { StyleReferenceStore } from './src/state/style-reference-store';
  import { readFileSync, writeFileSync } from 'node:fs';
  globalThis.AI_SDK_LOG_WARNINGS = false;
  const db = openDatabase(process.env.NOVEL_DB_PATH);
  const novelStore = new NovelStore(db);
  const outlineStore = new OutlineStore(db);
  novelStore.createNovel({ id: 'sdk-novel', name: '缓存测试' });
  new WorldviewStore(db).saveWorldview('sdk-novel', { background: { geography: '九州大陆' }, taboos: ['不可出现现代科技'] });
  new StyleReferenceStore(db).addStyleReference('sdk-novel', { name: '样本文风', content: '长街落雪，少年驻足。' });
  const [, act] = outlineStore.saveOutlineTree('sdk-novel', [{ name: '部', summary: '部梗概', acts: [{ name: '幕', summary: '幕梗概', keyPlotPoints: ['拾遗'] }] }]);
  const chapter = outlineStore.addOutlineNode('sdk-novel', { type: 'chapter', name: '章', parentId: act.id, sort: 1, summary: '少年拾遗' });
  import { CharacterStore } from './src/state/character-store';
  const lead = new CharacterStore(db).addCharacter('sdk-novel', {
    basicInfo: { name: '林衡' }, core: { desire: '寻亲', fear: '失去', narrativeRole: '主角' },
    background: '少年', creationPurpose: '推动主线', endingDirection: '团圆',
  });
  outlineStore.setChapterCharacters('sdk-novel', act.id, [{ chapterId: chapter.id, characters: [{ characterId: lead.id, role: '蒙面试探来客' }] }]);
  if (process.env.SDK_CANCEL_PHASE === 'revising') {
    const oldFile = process.env.NOVEL_OUTPUT_DIR + '-existing.md';
    writeFileSync(oldFile, '原有正文');
    new DocumentStore(db).saveChapterDocument('sdk-novel', chapter.id, oldFile, 4);
  }
  process.env.SDK_CHAPTER_ID = chapter.id;
  if (process.argv.at(-1) === 'sdk-chapter') process.argv[process.argv.length - 1] = chapter.id;
  db.close();
  const requests = [];
  globalThis.fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    const input = JSON.stringify({ messages: body.messages, system: body.system });
    const basic = input.includes('只审核基础文本和设定错误');
    const logic = input.includes('审核事实、章内逻辑及伏笔错误');
    const style = input.includes('对照样本文风');
    const patch = input.includes('你负责修一个小说问题');
    const verify = input.includes('你是独立验收编辑');
    const review = basic || logic || style || verify;
    const phase = review ? 'reviewing' : patch ? 'revising' : 'drafting';
    if (process.env.SDK_CANCEL_PHASE === phase) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 700);
        init.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          process.stderr.write('SDK_REQUEST_ABORTED\\n');
          reject(init.signal.reason);
        }, { once: true });
        process.stderr.write('SDK_REQUEST_PENDING\\n');
      });
    }
    requests.push({ review, patch, basic, logic, style, verify, url: String(url), body });
    const draft = '第1稿写作内容。';
    const fixed = '第2稿写作内容。';
    const quote = { paragraph: 1, quote: draft };
    const issue = { kind: 'text', description: '误写', guidance: '更正文本',
      acceptance: '出现修订文字', evidence: [quote], references: [], targets: [{ ...quote, operation: 'replace' }],
      repairType: 'edit' };
    const content = basic ? JSON.stringify({ issues: [issue] }) : logic ? '{"issues":[]}' :
      style ? '{"score":90}' : '  ' + draft + '\\n\\n长街落雪。';
    const last = body.messages.at(-1)?.content;
    const toolInput = patch || verify ? JSON.parse(typeof last === 'string' ? last : last[0].text) : null;
    const toolName = patch ? 'submit_repair' : verify ? 'verify' : null;
    const toolArgs = patch ? { proposal: 'patched', reason: '更正', edits: [{ targetId: toolInput.issue.targets[0].targetId, text: fixed }] } :
      { passed: true, reason: '修复通过', quotes: [fixed] };
    await Bun.sleep(5);
    if (String(url).endsWith('/messages')) return Response.json({
      id: 'msg-' + requests.length, type: 'message', role: 'assistant', model: body.model, stop_sequence: null,
      content: toolName ? [{ type: 'tool_use', id: 'tool-1', name: toolName, input: toolArgs }] : [{ type: 'text', text: content }],
      stop_reason: toolName ? 'tool_use' : 'end_turn',
      usage: { input_tokens: 100, output_tokens: 20, ...(process.env.SDK_CACHE_USAGE === 'missing' ? {} : {
        cache_read_input_tokens: process.env.SDK_CACHE_USAGE === 'zero' ? 0 : 2000,
        cache_creation_input_tokens: process.env.SDK_CACHE_USAGE === 'zero' ? 0 : 300,
      }) },
    });
    return Response.json({
      id: 'chat-' + requests.length, object: 'chat.completion', created: 1, model: body.model,
      choices: [{ index: 0, finish_reason: toolName ? 'tool_calls' : 'stop', message: {
        role: 'assistant', content: toolName ? null : content,
        ...(toolName ? { tool_calls: [{ id: 'tool-1', type: 'function', function: { name: toolName, arguments: JSON.stringify(toolArgs) } }] } : {}),
      } }],
      ...(process.env.SDK_NO_USAGE === '1' && !review ? {} : { usage: {
        ...(['missing-input', 'empty'].includes(process.env.SDK_BASIC_USAGE) ? {} : { prompt_tokens: 2100 }),
        ...(['missing-output', 'empty'].includes(process.env.SDK_BASIC_USAGE) ? {} : { completion_tokens: 20 }),
        ...(process.env.SDK_CACHE_USAGE === 'missing' ? {} : {
          prompt_tokens_details: { cached_tokens: process.env.SDK_CACHE_USAGE === 'zero' ? 0 : 2000 },
          prompt_cache_hit_tokens: process.env.SDK_CACHE_USAGE === 'zero' ? 0 : 2000,
        }),
      } }),
    });
  };
`;

const directRun = `
  const { startTokenUsageRecording } = await import('./src/token-usage');
  const { writeChapter } = await import('./src/workflows/agents/chapter-writing-agent');
  const { FakeChannel } = await import('./src/ui/fake-channel');
  const metrics = [];
  startTokenUsageRecording();
  await writeChapter({ channel: new FakeChannel([]), novelId: 'sdk-novel', chapterNodeId: process.env.SDK_CHAPTER_ID, onUsage: event => metrics.push(event) });
  const verifyDb = openDatabase(process.env.NOVEL_DB_PATH);
  const doc = new DocumentStore(verifyDb).getDocumentByChapter(process.env.SDK_CHAPTER_ID);
  const usage = verifyDb.query('SELECT * FROM llm_token_usage ORDER BY rowid').all();
  console.log(JSON.stringify({ requests, metrics, usage, chapterNodeId: process.env.SDK_CHAPTER_ID, content: readFileSync(doc.filePath, 'utf8') }));
  verifyDb.close();
`;

async function runProbe(provider: string, options: { fallback?: boolean; noUsage?: boolean; headless?: boolean; cacheUsage?: "missing" | "zero"; basicUsage?: string; reviewProvider?: string; reviewModel?: boolean; cancelPhase?: "drafting" | "reviewing" | "revising" } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "novel-writing-sdk-"));
  try {
    const env = {
      ...process.env,
      NOVEL_DB_PATH: join(dir, "test.db"), NOVEL_OUTPUT_DIR: join(dir, "output"),
      AGENT_MODEL_PROVIDER: options.reviewProvider ?? (options.fallback ? provider : "deepseek"), AGENT_MODEL_API_KEY: "test-agent-secret",
      AGENT_MODEL_NAME: (options.reviewProvider ?? (options.fallback ? provider : "deepseek")) === "claude" ? "claude-sonnet-4-5" : "deepseek-chat", AGENT_MODEL_BASE_URL: "https://review.invalid/v1",
      WRITING_MODEL_PROVIDER: options.fallback ? "" : provider, WRITING_MODEL_API_KEY: options.fallback ? "" : "test-writer-secret",
      WRITING_MODEL_NAME: options.fallback ? "" : provider === "claude" ? "claude-sonnet-4-5" : "test-writer",
      WRITING_MODEL_BASE_URL: options.fallback ? "" : "https://writer.invalid/v1",
      SDK_NO_USAGE: options.noUsage ? "1" : "0",
      SDK_CACHE_USAGE: options.cacheUsage ?? "present",
      SDK_BASIC_USAGE: options.basicUsage ?? "present",
      SDK_CANCEL_PHASE: options.cancelPhase ?? "",
      // 独立校审模型三项齐全：审校应改走校审端点，写作请求不受影响
      ...(options.reviewModel ? {
        REVIEW_MODEL_PROVIDER: "openai",
        REVIEW_MODEL_NAME: "independent-reviewer",
        REVIEW_MODEL_API_KEY: "test-review-secret",
        REVIEW_MODEL_BASE_URL: "https://independent-review.invalid/v1",
      } : {}),
    };
    let argv = [process.execPath, "--eval", bootstrap + directRun];
    if (options.headless) {
      // preload 在 cwd 外，使用绝对 import 确保加载同一应用模块。
      const appDir = fileURLToPath(new URL("../../../..", import.meta.url));
      const preload = join(dir, "preload.ts");
      await writeFile(preload, bootstrap.replaceAll("from './src/", `from '${appDir}/src/`));
      argv = [process.execPath, "--preload", preload, "src/headless.ts", "write-chapter", "sdk-novel", "sdk-chapter"];
    }
    const proc = Bun.spawn(argv, {
      cwd: fileURLToPath(new URL("../../../..", import.meta.url)), env,
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    try {
      if (options.cancelPhase) {
        const output = new Response(proc.stdout).text();
        const diagnostics = proc.stderr.pipeThrough(new TextDecoderStream()).getReader();
        let stderr = "";
        while (!stderr.includes("SDK_REQUEST_PENDING")) {
          const chunk = await diagnostics.read();
          if (chunk.done) throw new Error(`正文请求未开始：${stderr}`);
          stderr += chunk.value;
        }
        if (options.cancelPhase === "drafting" && process.platform !== "win32") proc.kill("SIGTERM");
        else proc.stdin.end();
        for (;;) {
          const chunk = await diagnostics.read();
          if (chunk.done) break;
          stderr += chunk.value;
        }
        expect(await proc.exited).toBe(0);
        const stdout = await output;
        const db = openDatabase(env.NOVEL_DB_PATH);
        try {
          const documents = db.query<{ file_path: string }, []>("SELECT file_path FROM documents WHERE is_current = 1").all();
          const recorded = db.query("SELECT id FROM llm_token_usage").all();
          expect(recorded).toHaveLength({ drafting: 0, reviewing: 1, revising: 3 }[options.cancelPhase]);
          if (options.cancelPhase === "revising") {
            expect(documents).toEqual([{ file_path: env.NOVEL_OUTPUT_DIR + "-existing.md" }]);
            expect(await Bun.file(documents[0]!.file_path).text()).toBe("原有正文");
          } else if (options.cancelPhase === "reviewing") {
            expect(documents).toHaveLength(1);
            expect(await Bun.file(documents[0]!.file_path).text()).toContain("第1稿");
          } else {
            expect(documents).toEqual([]);
          }
        } finally { db.close(); }
        return { stdout, stderr };
      }
      const [stdout, stderr, exit] = await Promise.all([
        new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
      ]);
      expect(exit, stderr || stdout).toBe(0);
      return { stdout, stderr };
    } finally { proc.kill(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test.each(["drafting", "reviewing", "revising"] as const)(
  "停止正文时中断进行中的 %s 请求并保护正文数据", async (cancelPhase) => {
    const { stdout, stderr } = await runProbe("openai", { headless: true, cancelPhase });
    expect(stderr).toContain("SDK_REQUEST_ABORTED");
    expect(stdout).not.toContain('"phase":"saving"');
    expect(stdout).not.toContain('"type":"run_finished"');
    expect(stdout).not.toContain('"fatal":true');
  },
);

test.each(["openai", "deepseek", "claude"])("%s 真实 SDK：局部补丁、独立审校、缓存配置与模型指标", async (provider) => {
  const { stdout, stderr } = await runProbe(provider);
  expect(stderr).toBe("");
  const result = JSON.parse(stdout);
  const writes = result.requests.filter((request: { review: boolean }) => !request.review);
  expect(writes).toHaveLength(2);
  expect(result.requests.filter((request: { review: boolean }) => request.review)).toHaveLength(4);
  expect(writes.map((request: { patch: boolean }) => request.patch)).toEqual([false, true]);
  expect(JSON.stringify(writes[1].body.messages)).toContain("第1稿写作内容。");
  for (const request of result.requests) {
    if (!request.style) expect(JSON.stringify(request.body)).toContain("蒙面试探来客");
  }
  for (const request of writes) {
    expect(request.url).toBe(provider === "claude" ? "https://writer.invalid/v1/messages" : "https://writer.invalid/v1/chat/completions");
    expect(request.body.cache_control).toEqual(provider === "claude" && !request.patch ? { type: "ephemeral" } : undefined);
  }
  expect(result.content).toBe("第2稿写作内容。\n\n长街落雪。");
  expect(result.metrics).toHaveLength(6);
  expect(result.usage).toHaveLength(6);
  expect(result.usage[0]).toMatchObject({
    model_name: provider === "claude" ? "claude-sonnet-4-5" : "test-writer",
    input_tokens: provider === "claude" ? 2400 : 2100, output_tokens: 20,
    cache_read_tokens: 2000, total_tokens: provider === "claude" ? 2420 : 2120,
  });
  expect(result.metrics.map((event: { phase: string }) => event.phase)).toEqual(["drafting", "reviewing", "reviewing", "revising", "reviewing", "reviewing"]);
  const writingMetrics = result.metrics.filter((event: { phase: string }) => event.phase !== "reviewing");
  for (const event of writingMetrics) {
    expect(event).toMatchObject({ novelId: "sdk-novel", chapterNodeId: result.chapterNodeId, round: 1,
      inputTokens: provider === "claude" ? 2400 : 2100, outputTokens: 20, cacheReadTokens: 2000,
      cacheWriteTokens: provider === "claude" ? 300 : null });
    expect(event.durationMs).toBeGreaterThanOrEqual(4);
    expect(event.modelId).toBe(provider === "claude" ? "claude-sonnet-4-5" : "test-writer");
  }
});

test("未配置独立写作模型时回落 Claude，初稿启用缓存且可返回结构化补丁", async () => {
  const { stdout, stderr } = await runProbe("claude", { fallback: true });
  expect(stderr).toBe("");
  const result = JSON.parse(stdout);
  const writes = result.requests.filter((request: { review: boolean }) => !request.review);
  expect(writes).toHaveLength(2);
  expect(writes[0].url).toBe("https://review.invalid/v1/messages");
  expect(writes[0].body.cache_control).toEqual({ type: "ephemeral" });
  expect(writes[1].patch).toBeTrue();
  expect(result.content).toBe("第2稿写作内容。\n\n长街落雪。");
});

test("供应商未返回 usage：写作指标保留 null，不编造零命中", async () => {
  const { stdout } = await runProbe("openai", { noUsage: true });
  const { metrics, usage } = JSON.parse(stdout);
  expect(metrics).toHaveLength(6);
  expect(metrics[0]).toMatchObject({ inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null });
  expect(usage[0]).toMatchObject({ input_tokens: null, output_tokens: null, cache_rate: null, total_tokens: null });
});

test.each(["openai", "deepseek", "claude"])("%s 仅返回基本 usage 时缓存计数未知，显式零命中时保留 0", async (provider) => {
  const missing = JSON.parse((await runProbe(provider, { cacheUsage: "missing" })).stdout);
  expect(missing.metrics[0]).toMatchObject({
    inputTokens: provider === "claude" ? 100 : 2100,
    outputTokens: 20, cacheReadTokens: null, cacheWriteTokens: null,
  });
  expect(missing.usage[0]).toMatchObject({ cache_read_tokens: null, cache_rate: null });
  const zero = JSON.parse((await runProbe(provider, { cacheUsage: "zero" })).stdout);
  expect(zero.metrics[0]).toMatchObject({ cacheReadTokens: 0, cacheWriteTokens: provider === "claude" ? 0 : null });
  expect(zero.usage[0]).toMatchObject({ cache_read_tokens: 0, cache_rate: 0 });
});

test.each(["openai", "deepseek"])("%s 部分 usage 或空对象不将未知输入/输出计数归零", async (provider) => {
  for (const [basicUsage, inputTokens, outputTokens] of [
    ["missing-input", null, 20], ["missing-output", 2100, null], ["empty", null, null],
  ] as const) {
    const { metrics } = JSON.parse((await runProbe(provider, { basicUsage, cacheUsage: "missing" })).stdout);
    expect(metrics[0]).toMatchObject({ inputTokens, outputTokens, cacheReadTokens: null, cacheWriteTokens: null });
  }
});

test("headless 写作指标只进 stderr JSON，stdout 保持协议且不泄露内容或 Key", async () => {
  const { stdout, stderr } = await runProbe("claude", { headless: true });
  const messages = stdout.trim().split("\n").map(line => agentMessageSchema.parse(JSON.parse(line)));
  expect(messages.at(-1)).toEqual({ type: "run_finished", novelId: "sdk-novel" });
  const diagnostics = stderr.trim().split("\n").map(line => JSON.parse(line));
  expect(diagnostics).toHaveLength(6);
  expect(diagnostics[0]).toMatchObject({ type: "chapter-writing-usage", phase: "drafting", round: 1, cacheReadTokens: 2000 });
  expect(stderr).not.toContain("test-writer-secret");
  expect(stderr).not.toContain("test-agent-secret");
  expect(stderr).not.toContain("写作内容");
  expect(stderr).not.toContain("九州大陆");
  expect(stdout).not.toContain("chapter-writing-usage");
});

test("独立校审模型三项配置齐：审校请求走校审端点与模型名，写作请求保持写作端点，Key 不进日志", async () => {
  const { stdout, stderr } = await runProbe("openai", { reviewModel: true });
  expect(stderr).toBe("");
  expect(stderr).not.toContain("test-review-secret");
  const { requests } = JSON.parse(stdout);
  const reviews = requests.filter((request: { review: boolean }) => request.review);
  const writes = requests.filter((request: { review: boolean }) => !request.review);
  expect(reviews).toHaveLength(4);
  expect(writes).toHaveLength(2);
  expect(reviews.every((request: { url: string; body: { model?: string } }) =>
    request.url === "https://independent-review.invalid/v1/chat/completions"
    && request.body.model === "independent-reviewer")).toBeTrue();
  expect(writes.every((request: { url: string; body: { model?: string } }) =>
    request.url === "https://writer.invalid/v1/chat/completions" && request.body.model === "test-writer")).toBeTrue();
});

test.each(["openai", "deepseek", "claude"])("%s 两次初审共享资料，文风只读最终稿", async (provider) => {
  const { stdout, stderr } = await runProbe("openai", { reviewProvider: provider });
  expect(stderr).toBe("");
  const { requests } = JSON.parse(stdout);
  const basic = requests.find((request: { basic: boolean }) => request.basic).body;
  const logic = requests.find((request: { logic: boolean }) => request.logic).body;
  const style = requests.find((request: { style: boolean }) => request.style).body;
  for (const request of [basic, logic]) {
    const text = JSON.stringify(request);
    expect(text).toContain("部梗概");
    expect(text).toContain("幕梗概");
    expect(text).toContain("第1稿写作内容。");
    expect(text).not.toContain("样本文风");
  }
  expect(JSON.stringify(style)).toContain("第2稿写作内容。");
  expect(JSON.stringify(style)).toContain("样本文风");
  expect(JSON.stringify(style)).not.toContain("第1稿写作内容。");
  if (provider === "claude") {
    const cached = basic.messages.flatMap((message: { content: unknown }) =>
      Array.isArray(message.content) ? message.content : []).filter((block: { cache_control?: unknown }) => block.cache_control);
    expect(cached).toHaveLength(1);
    expect(cached[0].text).toContain("部梗概");
    expect(cached[0].text).not.toContain("第1稿");
  }
});
