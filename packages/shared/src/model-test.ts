import { z } from "zod";

import { modelProviderSchema } from "./model-provider";

/**
 * 模型连通性测试契约（设置页「测试连接」按钮）：
 *
 * 客户端把**表单当前值**组装成一份连接参数，经 `test-model` 一次性命令送到
 * agent 子进程；agent 用真实 SDK 发一次最小请求，回传判别联合结果。
 *
 * 两态语义刻意分离：
 * - `ok: true` 表示**已经拿到模型响应**（协议适配 + 鉴权 + 模型名都对），
 *   展示接口类型、模型名与耗时——不展示模型返回的文字，避免被误读为效果评测；
 * - `ok: false` 用 `kind` 归类失败原因，供界面给出可执行的下一步；
 *   `message` 保留服务端可读原文，便于排查。
 *
 * 该命令不读库、不写库：测试通过不代表已保存配置（与产物输出目录探针
 * 「先验证、再由用户点保存采纳」保持一致）。
 */

/** 测试连接的入参：一次只测一组模型，字段是该组表单的生效值 */
export const modelTestRequestSchema = z
  .object({
    provider: modelProviderSchema.describe("接口类型（决定走哪家官方 SDK）"),
    apiKey: z.string().describe("API Key；留空时直接判为配置不全，不发请求"),
    modelName: z.string().describe("模型名；DeepSeek 可留空（用内置默认模型名），其余接口必须填"),
    baseUrl: z.string().describe("Base URL；留空时用该接口类型的官方默认地址"),
  })
  .describe("模型连通性测试的入参（一组模型的生效连接参数）");
export type ModelTestRequest = z.infer<typeof modelTestRequestSchema>;

/** 失败归类：界面据此给可执行的下一步（而不是笼统的「测试失败」） */
export const modelTestFailureKindSchema = z
  .enum(["config", "auth", "model", "rate-limit", "network", "timeout", "server", "unknown"])
  .describe(
    "失败类别：config=本地配置不全未发请求；auth=鉴权失败（401/403）；model=模型名或接口地址不对（404/400）；rate-limit=被限流（429）；network=网络不可达；timeout=超时；server=服务端错误（5xx）；unknown=其余",
  );
export type ModelTestFailureKind = z.infer<typeof modelTestFailureKindSchema>;

/** 测试成功：已拿到真实模型响应 */
export const modelTestSuccessSchema = z
  .object({
    ok: z.literal(true).describe("已拿到真实模型响应"),
    provider: modelProviderSchema.describe("实际使用的接口类型"),
    modelName: z.string().min(1).describe("实际使用的模型名（DeepSeek 留空时为内置默认模型名）"),
    elapsedMs: z.number().int().nonnegative().describe("本次请求耗时（毫秒）"),
    totalTokens: z
      .number()
      .int()
      .nonnegative()
      .nullable()
      .default(null)
      .describe("本次请求的 token 总数；接口未回传用量时为 null"),
  })
  .describe("模型连通性测试成功（协议适配、鉴权、模型名都已验证）");

/** 测试失败：附带类别与可读原文 */
export const modelTestFailureSchema = z
  .object({
    ok: z.literal(false).describe("未拿到模型响应"),
    kind: modelTestFailureKindSchema,
    message: z.string().min(1).describe("直接展示给用户的原因（含服务端可读原文）"),
    statusCode: z
      .number()
      .int()
      .nullable()
      .default(null)
      .describe("HTTP 状态码；本地配置检查未发请求、网络不可达或超时时为 null"),
  })
  .describe("模型连通性测试失败");

export const modelTestResultSchema = z
  .discriminatedUnion("ok", [modelTestSuccessSchema, modelTestFailureSchema])
  .describe("模型连通性测试结果");
export type ModelTestResult = z.infer<typeof modelTestResultSchema>;
export type ModelTestSuccess = z.infer<typeof modelTestSuccessSchema>;
export type ModelTestFailure = z.infer<typeof modelTestFailureSchema>;
