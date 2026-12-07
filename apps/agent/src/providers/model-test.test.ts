import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

/**
 * 连通性探测的真实 SDK 协议回归：拦截 `globalThis.fetch`，按各家真实约束应答，
 * 断言**分类结果**而不是 modelId——设计文档明确要求不能只靠「实例能创建」
 * 证明适配成功，且单测不得发起付费模型调用。
 *
 * 独立子进程运行：避免工作流测试里 mock.module('ai') 干扰，也让 fetch 拦截只
 * 影响本文件。
 */
const ROOT = fileURLToPath(new URL("../..", import.meta.url));

const probeFile = `
  import { testModelConnection } from './src/providers/model-test';
  globalThis.AI_SDK_LOG_WARNINGS = false;

  const requests = [];
  let mode = 'ok';

  const chatCompletion = (body) => ({
    id: 'completion-test', object: 'chat.completion', created: 1, model: body.model,
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
    usage: { prompt_tokens: 8, completion_tokens: 2, total_tokens: 10 },
  });

  const anthropicMessage = (body) => ({
    id: 'msg-test', type: 'message', role: 'assistant', model: body.model, stop_sequence: null,
    content: [{ type: 'text', text: 'ok' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 8, output_tokens: 2, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
  });

  globalThis.fetch = async (url, init) => {
    const target = String(url);
    const headers = new Headers(init.headers);
    const body = JSON.parse(init.body ?? '{}');
    requests.push({ url: target, authorization: headers.get('authorization'), apiKey: headers.get('x-api-key'), model: body.model });
    if (mode === 'auth') return Response.json({ error: { message: 'Incorrect API key provided' } }, { status: 401 });
    if (mode === 'model') return Response.json({ error: { message: 'The model gpt-x does not exist' } }, { status: 404 });
    if (mode === 'bad-request') return Response.json({ error: { message: 'unsupported parameter' } }, { status: 400 });
    if (mode === 'rate') return Response.json({ error: { message: 'Rate limit reached' } }, { status: 429 });
    if (mode === 'server') return new Response('<html>gateway</html>', { status: 502 });
    if (mode === 'empty') return Response.json({ id: 'x', object: 'chat.completion', created: 1, model: body.model, choices: [] });
    if (mode === 'slow') {
      // 真实 fetch 会在 abort 时拒绝；替身必须照做，否则总超时看起来「没生效」
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, 3000);
        init.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new DOMException('The operation was aborted.', 'AbortError'));
        });
      });
      return Response.json(chatCompletion(body));
    }
    return target.endsWith('/messages') ? Response.json(anthropicMessage(body)) : Response.json(chatCompletion(body));
  };

  const base = { provider: 'openai', apiKey: 'oa-key', modelName: 'gpt-5.2', baseUrl: '' };
  const out = {};

  // 1) 未配置齐全：一律不发请求
  requests.length = 0;
  out.noKey = await testModelConnection({ ...base, apiKey: '   ' });
  out.noModel = await testModelConnection({ ...base, modelName: '' });
  out.noRequestsWhenIncomplete = requests.length;

  // 2) 成功：三种接口类型都拿到真实响应，并回传实际模型名
  mode = 'ok';
  out.openai = await testModelConnection(base);
  out.claude = await testModelConnection({ provider: 'claude', apiKey: 'cl-key', modelName: 'claude-sonnet-5', baseUrl: '' });
  out.deepseekDefault = await testModelConnection({ provider: 'deepseek', apiKey: 'ds-key', modelName: '', baseUrl: '' });
  out.deepseekSentModel = requests.at(-1).model;
  out.authHeader = requests.find((r) => r.url.includes('openai')).authorization;
  out.claudeHeader = requests.find((r) => r.url.endsWith('/messages')).apiKey;

  // 3) 失败分类
  mode = 'auth'; out.auth = await testModelConnection(base);
  mode = 'model'; out.modelMissing = await testModelConnection(base);
  mode = 'bad-request'; out.badRequest = await testModelConnection(base);
  mode = 'rate'; out.rate = await testModelConnection(base);
  mode = 'server'; out.server = await testModelConnection(base);
  mode = 'empty'; out.empty = await testModelConnection(base);

  // 4) 超时：自设 totalMs 生效，且归类为 timeout
  mode = 'slow';
  out.timeout = await testModelConnection(base, { timeoutMs: 300 });

  // 5) 网络不可达：SDK 抛裸 TypeError（无 statusCode），按特征字串归类
  globalThis.fetch = async () => { throw new TypeError('getaddrinfo ENOTFOUND example.invalid'); };
  out.network = await testModelConnection(base);
  // macOS 的 Open 实现对连接被拒的措辞不含 errno 字样，同样要归到 network
  globalThis.fetch = async () => { throw new TypeError('Cannot connect to API: Unable to connect. Is the computer able to access the url?'); };
  out.networkMacOS = await testModelConnection(base);

  console.log(JSON.stringify(out));
`;

interface ProbeOutput {
  noKey: { ok: boolean; kind?: string; message?: string };
  noModel: { ok: boolean; kind?: string; message?: string };
  noRequestsWhenIncomplete: number;
  openai: { ok: boolean; provider?: string; modelName?: string; elapsedMs?: number; totalTokens?: number | null };
  claude: { ok: boolean; provider?: string };
  deepseekDefault: { ok: boolean; modelName?: string };
  deepseekSentModel: string;
  authHeader: string | null;
  claudeHeader: string | null;
  auth: { ok: boolean; kind?: string; statusCode?: number | null; message?: string };
  modelMissing: { ok: boolean; kind?: string; statusCode?: number | null };
  badRequest: { ok: boolean; kind?: string; statusCode?: number | null };
  rate: { ok: boolean; kind?: string; statusCode?: number | null };
  server: { ok: boolean; kind?: string; statusCode?: number | null; message?: string };
  empty: { ok: boolean; kind?: string; message?: string };
  timeout: { ok: boolean; kind?: string; statusCode?: number | null };
  network: { ok: boolean; kind?: string; statusCode?: number | null; message?: string };
  networkMacOS: { ok: boolean; kind?: string; statusCode?: number | null; message?: string };
}

async function runProbe(): Promise<ProbeOutput> {
  const proc = Bun.spawn([process.execPath, "--eval", probeFile], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, AI_SDK_LOG_WARNINGS: "false" },
  });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const code = await proc.exited;
  if (code !== 0) throw new Error(`probe 退出码 ${code}\n${stderr || stdout}`);
  return JSON.parse(stdout.trim().split("\n").at(-1) ?? "{}") as ProbeOutput;
}

const result = await runProbe();

describe("模型连通性探测：本地齐全性检查", () => {
  test("缺 Key / 缺模型名直接判为 config，不发请求", () => {
    expect(result.noKey).toMatchObject({ ok: false, kind: "config" });
    expect(result.noKey.message).toContain("API Key");
    expect(result.noModel).toMatchObject({ ok: false, kind: "config" });
    expect(result.noModel.message).toContain("模型名");
    expect(result.noRequestsWhenIncomplete).toBe(0);
  });
});

describe("模型连通性探测：成功路径", () => {
  test("三种接口类型都返回成功，并回传实际使用的接口类型与模型名", () => {
    expect(result.openai).toMatchObject({ ok: true, provider: "openai", modelName: "gpt-5.2" });
    expect(result.openai.totalTokens).toBe(10);
    expect(typeof result.openai.elapsedMs).toBe("number");
    expect(result.claude).toMatchObject({ ok: true, provider: "claude" });
    expect(result.deepseekDefault).toMatchObject({ ok: true, modelName: "deepseek-flash" });
  });

  test("DeepSeek 模型名留空时用内置默认值实际发出", () => {
    expect(result.deepseekSentModel).toBe("deepseek-flash");
  });

  test("鉴权头按各家协议发出（OpenAI Bearer / Claude x-api-key）", () => {
    expect(result.authHeader).toBe("Bearer oa-key");
    expect(result.claudeHeader).toBe("cl-key");
  });
});

describe("模型连通性探测：失败分类", () => {
  test("401 → auth，保留状态码与服务端原文", () => {
    expect(result.auth).toMatchObject({ ok: false, kind: "auth", statusCode: 401 });
    expect(result.auth.message).toContain("Incorrect API key");
  });

  test("404 / 400 → model（模型名或接口地址不对）", () => {
    expect(result.modelMissing).toMatchObject({ ok: false, kind: "model", statusCode: 404 });
    expect(result.badRequest).toMatchObject({ ok: false, kind: "model", statusCode: 400 });
  });

  test("429 → rate-limit（maxRetries:0 保住状态码）", () => {
    expect(result.rate).toMatchObject({ ok: false, kind: "rate-limit", statusCode: 429 });
  });

  test("5xx → server，非 JSON 响应体也能给出可读文本", () => {
    expect(result.server).toMatchObject({ ok: false, kind: "server", statusCode: 502 });
    expect(result.server.message).toContain("gateway");
  });

  test("200 但响应体不符合协议 → 不判成功，并提示检查 Base URL", () => {
    expect(result.empty.ok).toBe(false);
    expect(result.empty.message).toContain("Base URL");
  });

  test("超时 → timeout，状态码为 null", () => {
    expect(result.timeout).toMatchObject({ ok: false, kind: "timeout", statusCode: null });
  });

  test("网络不可达（裸 TypeError）→ network，并保留原因", () => {
    expect(result.network).toMatchObject({ ok: false, kind: "network", statusCode: null });
    expect(result.network.message).toContain("ENOTFOUND");
  });

  test("网络不可达（macOS 措辞无 errno）→ 同为 network，不落到 unknown", () => {
    expect(result.networkMacOS).toMatchObject({ ok: false, kind: "network", statusCode: null });
    expect(result.networkMacOS.message).toContain("Cannot connect to API");
  });
});
