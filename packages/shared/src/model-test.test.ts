import { describe, expect, test } from "bun:test";

import {
  modelTestFailureSchema,
  modelTestRequestSchema,
  modelTestResultSchema,
  modelTestSuccessSchema,
} from "./model-test";

describe("模型连通性测试契约", () => {
  test("入参：三个接口类型都接受，多余字段忽略，类型非法拒绝", () => {
    for (const provider of ["openai", "deepseek", "claude"] as const) {
      const parsed = modelTestRequestSchema.parse({ provider, apiKey: "sk-x", modelName: "m", baseUrl: "" });
      expect(parsed.provider).toBe(provider);
    }
    // 历史 / 未来载荷里的附加字段不影响解析
    const extra = modelTestRequestSchema.parse({
      provider: "deepseek",
      apiKey: "sk-x",
      modelName: "",
      baseUrl: "",
      extra: 1,
    });
    expect("extra" in extra).toBe(false);
    expect(modelTestRequestSchema.safeParse({ provider: "gemini", apiKey: "", modelName: "", baseUrl: "" }).success).toBe(false);
    // 四个字段都必须存在（缺字段是调用方的编程错误，不在契约层补默认）
    expect(modelTestRequestSchema.safeParse({ provider: "openai", apiKey: "sk", modelName: "m" }).success).toBe(false);
  });

  test("成功：需要接口类型、模型名与耗時；token 数缺失补 null，负耗时拒绝", () => {
    const parsed = modelTestSuccessSchema.parse({
      ok: true,
      provider: "deepseek",
      modelName: "deepseek-flash",
      elapsedMs: 1234,
    });
    expect(parsed.totalTokens).toBeNull();

    expect(
      modelTestSuccessSchema.parse({
        ok: true,
        provider: "claude",
        modelName: "claude-sonnet-5",
        elapsedMs: 880,
        totalTokens: 21,
      }).totalTokens,
    ).toBe(21);

    expect(
      modelTestSuccessSchema.safeParse({ ok: true, provider: "openai", modelName: "", elapsedMs: 100 }).success,
    ).toBe(false);
    expect(
      modelTestSuccessSchema.safeParse({ ok: true, provider: "openai", modelName: "m", elapsedMs: -1 }).success,
    ).toBe(false);
    expect(
      modelTestSuccessSchema.safeParse({ ok: true, provider: "openai", modelName: "m", elapsedMs: 1.5 }).success,
    ).toBe(false);
  });

  test("失败：八个类别都可表达，未知类别拒绝；状态码缺省补 null", () => {
    const kinds = [
      "config",
      "auth",
      "model",
      "rate-limit",
      "network",
      "timeout",
      "server",
      "unknown",
    ] as const;
    for (const kind of kinds) {
      const parsed = modelTestFailureSchema.parse({ ok: false, kind, message: "原因" });
      expect(parsed.kind).toBe(kind);
      expect(parsed.statusCode).toBeNull();
    }
    expect(modelTestFailureSchema.parse({ ok: false, kind: "auth", message: "x", statusCode: 401 }).statusCode).toBe(401);
    expect(modelTestFailureSchema.safeParse({ ok: false, kind: "quota", message: "x" }).success).toBe(false);
    // message 为空会让界面无话可说，契约层直接拦住
    expect(modelTestFailureSchema.safeParse({ ok: false, kind: "auth", message: "" }).success).toBe(false);
  });

  test("结果联合：按 ok 分派，缺 ok 或 ok 非布尔值拒绝", () => {
    const success = modelTestResultSchema.parse({
      ok: true,
      provider: "openai",
      modelName: "gpt-5.2",
      elapsedMs: 640,
      totalTokens: 12,
    });
    expect(success.ok).toBe(true);

    const failure = modelTestResultSchema.parse({
      ok: false,
      kind: "network",
      message: "getaddrinfo ENOTFOUND example.invalid",
    });
    expect(failure.ok).toBe(false);

    expect(modelTestResultSchema.safeParse({ provider: "openai" }).success).toBe(false);
    // 成功分支缺 provider 时不能靠联合兜底成失败分支
    expect(modelTestResultSchema.safeParse({ ok: true, modelName: "m", elapsedMs: 1 }).success).toBe(false);
  });
});
