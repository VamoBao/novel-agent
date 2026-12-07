import {
  MODEL_PROVIDERS,
  modelTestResultSchema,
  type ModelTestFailure,
  type ModelTestFailureKind,
  type ModelTestResult,
} from "@novel/shared";
import { generateText } from "ai";

import { DEFAULT_DEEPSEEK_MODEL_NAME } from "./agent-model";
import { createProviderModel, type ModelConnection } from "./model-factory";

/**
 * 模型连通性测试（设置页「测试连接」）：用真实 SDK 发一次最小请求，验证
 * **协议适配 + 鉴权 + 模型名**三件事，回传判别联合结果供界面展示。
 *
 * 三条实测得出的硬性做法（详见 DECISIONS 2026-12-07）：
 * 1. 先做本地齐全性检查再发请求——否则空 Key 会被服务端 401 掩盖成「网络/鉴权
 *    问题」，用户看不出真正原因，还白等一次往返；
 * 2. `maxRetries: 0`——SDK 默认重试会把 429 拖到 6 秒以上，且外层 `AI_RetryError`
 *    丢掉 `statusCode`，无法归类；
 * 3. 自设总超时——默认无超时，界面按钮会一直转（调用方另有进程级超时兜底）。
 *
 * 成功判定要求拿到真实响应（非空文本或 token 用量），不能只看实例创建成功：
 * 实测空 Key、假地址、空模型名都能成功 `createProviderModel`，错误全在运行期。
 *
 * 本层不写 console（ESLint `no-console`）也不写库：只返回结果，由调用方决定呈现。
 */

/** 探测请求的总超时（毫秒）：模型首 token 常在数秒级，留足余量又不至于让按钮长转 */
export const MODEL_TEST_TIMEOUT_MS = 20_000;

/** 探测用的提示词与输出上限：只要一个极短回复，把费用与耗时压到最低 */
const PROBE_PROMPT = "回复「ok」两个字符，不要任何其它内容。";
const PROBE_MAX_OUTPUT_TOKENS = 16;

export interface ModelTestOptions {
  /** 总超时（毫秒）；测试可传入极小值模拟超时 */
  timeoutMs?: number;
}

/** 取错误对象上的字符串字段（SDK 错误类型不保证 instanceof，按形状读） */
function readStringField(error: unknown, key: string): string | null {
  if (error === null || typeof error !== "object") return null;
  const value = (error as Record<string, unknown>)[key];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readNumberField(error: unknown, key: string): number | null {
  if (error === null || typeof error !== "object") return null;
  const value = (error as Record<string, unknown>)[key];
  return typeof value === "number" ? value : null;
}

/** 错误里最可读的一句：优先响应体中的 message，其次 error.message，最后 String(error) */
function readableMessage(error: unknown): string {
  const body = readStringField(error, "responseBody");
  if (body) {
    try {
      const parsed: unknown = JSON.parse(body);
      const message = readStringField(readStringField(parsed, "error") ?? parsed, "message");
      if (message) return message;
      if (typeof parsed === "string") return parsed;
    } catch {
      // 非 JSON 响应体（网关 HTML 等）原样截断展示，比丢掉更有用
      const trimmed = body.trim();
      if (trimmed.length > 0) return trimmed.slice(0, 300);
    }
  }
  const message = readStringField(error, "message");
  if (message) return message;
  const text = String(error);
  return text.length > 0 ? text : "未知错误";
}

/**
 * 网络层不可达的特征（SDK 只抛裸 TypeError，没有 statusCode）。
 * 后两条来自各家 fetch 实现的措辞：Bun/undici 走 `fetch failed`，macOS 的
 * Open 实现抛 `Cannot connect to API: … Is the computer able to access the url?`
 */
const NETWORK_HINTS = [
  "ENOTFOUND",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EAI_AGAIN",
  "fetch failed",
  "socket hang up",
  "Cannot connect to API",
  "Unable to connect",
];

/**
 * 失败归类：先看状态码（最可靠），再看超时/中止的特征名，最后按网络特征字串
 * 兜底。归类的价值在界面文案——「鉴权失败」与「网络不通」的下一步完全不同。
 */
function classifyError(error: unknown): { kind: ModelTestFailureKind; statusCode: number | null } {
  const statusCode = readNumberField(error, "statusCode");
  if (statusCode !== null) {
    if (statusCode === 401 || statusCode === 403) return { kind: "auth", statusCode };
    if (statusCode === 404) return { kind: "model", statusCode };
    // 400 多为模型名 / 参数 / 协议不匹配，归到「模型或地址不对」更贴近用户可行动作
    if (statusCode === 400 || statusCode === 422) return { kind: "model", statusCode };
    if (statusCode === 429) return { kind: "rate-limit", statusCode };
    if (statusCode >= 500) return { kind: "server", statusCode };
    return { kind: "unknown", statusCode };
  }

  const name = readStringField(error, "name") ?? "";
  if (name === "TimeoutError" || name === "AbortError") return { kind: "timeout", statusCode: null };

  const haystack = `${readStringField(error, "message") ?? ""} ${String(error)}`;
  if (NETWORK_HINTS.some((hint) => haystack.includes(hint))) return { kind: "network", statusCode: null };

  return { kind: "unknown", statusCode: null };
}

function failure(kind: ModelTestFailureKind, message: string, statusCode: number | null = null): ModelTestFailure {
  return { ok: false, kind, message, statusCode };
}

/**
 * 响应体不符合该接口协议时（200 但缺 choices / content 等），SDK 抛带
 * `AI_` 前缀的结构化错误而没有状态码。原文（如 "Response did not contain any
 * choices."）对用户没有指向性，补一句最可能的原因——Base URL 指错了协议端点。
 */
function protocolMismatchHint(error: unknown): string | null {
  const name = readStringField(error, "name") ?? "";
  if (name !== "AI_InvalidResponseDataError" && name !== "AI_EmptyResponseBodyError") return null;
  return "接口返回的内容不符合该接口类型的协议，请检查 Base URL 是否指向正确的接口地址。";
}

/**
 * 本地齐全性检查：缺项直接返回可读原因，不发请求。
 * DeepSeek 有内置默认模型名，其余接口缺模型名必然 404，提前拦下更清楚。
 */
function checkConnection(connection: ModelConnection): ModelTestFailure | null {
  if (!MODEL_PROVIDERS.includes(connection.provider)) {
    return failure("config", `接口类型无效：${String(connection.provider)}（可选值：${MODEL_PROVIDERS.join(" / ")}）`);
  }
  if (connection.apiKey.trim().length === 0) {
    return failure("config", "未配置 API Key，请先填写该模型的 API Key。");
  }
  if (connection.modelName.trim().length === 0 && connection.provider !== "deepseek") {
    return failure("config", "未配置模型名，请填写该接口下要使用的模型名（如 gpt-5.2 / claude-sonnet-5）。");
  }
  return null;
}

/**
 * 探测一组模型连接是否可用。
 *
 * @param connection 该组表单的**生效值**（Key 已按界面显示口径取定，不是磁盘原值）
 * @returns 成功时含实际使用的接口类型、模型名与耗时；失败时含类别与可读原因
 */
export async function testModelConnection(
  connection: ModelConnection,
  options: ModelTestOptions = {},
): Promise<ModelTestResult> {
  const trimmed: ModelConnection = {
    provider: connection.provider,
    apiKey: connection.apiKey.trim(),
    modelName: connection.modelName.trim(),
    baseUrl: connection.baseUrl.trim(),
  };

  const blocked = checkConnection(trimmed);
  if (blocked) return modelTestResultSchema.parse(blocked);

  // DeepSeek 留空模型名时用内置默认值——必须回传实际用的名字，界面才敢写「连接正常」
  const modelName = trimmed.modelName || DEFAULT_DEEPSEEK_MODEL_NAME;
  const model = createProviderModel({ ...trimmed, modelName }, "novel-model-test");
  const startedAt = performance.now();

  try {
    const result = await generateText({
      model,
      prompt: PROBE_PROMPT,
      maxOutputTokens: PROBE_MAX_OUTPUT_TOKENS,
      // 不重试：重试会掩盖真实状态码（429 被 AI_RetryError 包住后不可归类）
      maxRetries: 0,
      timeout: { totalMs: options.timeoutMs ?? MODEL_TEST_TIMEOUT_MS },
    });
    const elapsedMs = Math.round(performance.now() - startedAt);
    const totalTokens = result.usage?.totalTokens;
    const text = result.text ?? "";
    // 200 但既无文本也无用量，说明响应体不符合该接口协议，不能算连通
    if (text.trim().length === 0 && (totalTokens === undefined || totalTokens <= 0)) {
      return modelTestResultSchema.parse(
        failure("unknown", "接口返回成功但内容为空，无法确认模型可用（请检查 Base URL 是否指向该接口协议）。"),
      );
    }
    return modelTestResultSchema.parse({
      ok: true,
      provider: trimmed.provider,
      modelName,
      elapsedMs,
      totalTokens: typeof totalTokens === "number" ? totalTokens : null,
    });
  } catch (error: unknown) {
    const { kind, statusCode } = classifyError(error);
    const hint = protocolMismatchHint(error);
    const message = readableMessage(error);
    return modelTestResultSchema.parse(failure(kind, hint ? `${message} ${hint}` : message, statusCode));
  }
}
