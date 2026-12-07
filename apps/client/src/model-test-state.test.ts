import { describe, expect, test } from "bun:test";
import type { ModelTestFailure, ModelTestSuccess } from "@novel/shared";
import {
  FAILURE_KIND_ACTIONS,
  FAILURE_KIND_LABELS,
  describeModelTestStatus,
  describeSuccess,
  formatElapsed,
  modelGroupConfigured,
  planModelTest,
  type ModelTestGroupForm,
  type ModelTestGroupInputs,
} from "./model-test-state";

const filled = (modelName: string, apiKey = "sk-x", baseUrl = "https://api.example.com/v1"): ModelTestGroupInputs => ({
  provider: "openai",
  apiKey,
  modelName,
  baseUrl,
});

const form = (overrides: Partial<ModelTestGroupForm> = {}): ModelTestGroupForm => ({
  agent: filled("gpt-5.2"),
  writing: filled("gpt-5.2-mini"),
  review: filled("gpt-5.2-review"),
  ...overrides,
});

describe("modelGroupConfigured：模型名 / Key / Base URL 三项齐全才算配齐", () => {
  test("三项都非空才算配齐；provider 不参与判定", () => {
    expect(modelGroupConfigured(filled("gpt-5.2"))).toBe(true);
    // provider 与是否启用独立模型无关（回落规则按三项判定）
    expect(modelGroupConfigured({ ...filled("gpt-5.2"), provider: "deepseek" })).toBe(true);
  });

  test("任一项为空或仅空白即视为未配齐", () => {
    expect(modelGroupConfigured(filled(""))).toBe(false);
    expect(modelGroupConfigured(filled("  "))).toBe(false);
    expect(modelGroupConfigured(filled("gpt-5.2", ""))).toBe(false);
    expect(modelGroupConfigured(filled("gpt-5.2", "sk-x", "   "))).toBe(false);
  });
});

describe("planModelTest：测本组，或按回落规则改测 Agent 模型", () => {
  test("Agent 组始终测自己（即使模型名为空——留空由 DeepSeek 默认值兜底）", () => {
    const plan = planModelTest(form({ agent: filled("") }), "agent");
    expect(plan.fallbackFrom).toBeNull();
    expect(plan.request).toEqual({
      provider: "openai",
      apiKey: "sk-x",
      modelName: "",
      baseUrl: "https://api.example.com/v1",
    });
  });

  test("写作 / 校审三项齐全时测自己，不标记回落", () => {
    for (const group of ["writing", "review"] as const) {
      const plan = planModelTest(form(), group);
      expect(plan.fallbackFrom).toBeNull();
      expect(plan.request.modelName).toBe(form()[group].modelName);
    }
  });

  test("写作 / 校审未配齐：改测 Agent 模型，并标记 fallbackFrom 为该组", () => {
    for (const group of ["writing", "review"] as const) {
      const plan = planModelTest(form({ [group]: filled("", "") }), group);
      expect(plan.fallbackFrom).toBe(group);
      expect(plan.request).toEqual({
        provider: "openai",
        apiKey: "sk-x",
        modelName: "gpt-5.2",
        baseUrl: "https://api.example.com/v1",
      });
    }
  });

  test("请求体只带四个连接字段，不透出组名等界面状态", () => {
    const plan = planModelTest(form(), "agent");
    expect(Object.keys(plan.request).sort()).toEqual(["apiKey", "baseUrl", "modelName", "provider"]);
  });
});

describe("文案：成功摘要 / 耗时 / 失败分类", () => {
  test("formatElapsed：1 秒以内显示毫秒，超过保留一位小数", () => {
    expect(formatElapsed(0)).toBe("0ms");
    expect(formatElapsed(999)).toBe("999ms");
    expect(formatElapsed(1000)).toBe("1.0s");
    expect(formatElapsed(1234)).toBe("1.2s");
    expect(formatElapsed(12_000)).toBe("12.0s");
  });

  test("describeSuccess：接口类型 · 模型名 · 耗时，不含模型返回的文字", () => {
    const success: ModelTestSuccess = {
      ok: true,
      provider: "deepseek",
      modelName: "deepseek-flash",
      elapsedMs: 1234,
      totalTokens: 12,
    };
    expect(describeSuccess(success)).toBe("连接正常（DeepSeek · deepseek-flash · 1.2s）");
  });

  test("失败分类标签与建议覆盖全部 kind，且都不会是空串", () => {
    const kinds = Object.keys(FAILURE_KIND_LABELS);
    expect(kinds.sort()).toEqual([
      "auth",
      "config",
      "model",
      "network",
      "rate-limit",
      "server",
      "timeout",
      "unknown",
    ]);
    for (const kind of kinds as (keyof typeof FAILURE_KIND_LABELS)[]) {
      expect(FAILURE_KIND_LABELS[kind].length).toBeGreaterThan(0);
      expect(FAILURE_KIND_ACTIONS[kind].length).toBeGreaterThan(0);
    }
  });
});

describe("describeModelTestStatus：状态到界面文案", () => {
  test("idle 与 testing 不渲染状态块", () => {
    expect(describeModelTestStatus({ state: "idle" })).toBeNull();
    expect(describeModelTestStatus({ state: "testing" })).toBeNull();
  });

  test("成功：tone 为 ok，headline 是摘要，无回落时 detail 为 null", () => {
    const view = describeModelTestStatus({
      state: "done",
      fallbackFrom: null,
      result: {
        ok: true,
        provider: "claude",
        modelName: "claude-sonnet-5",
        elapsedMs: 820,
        totalTokens: 5,
      },
    });
    expect(view).toEqual({
      tone: "ok",
      headline: "连接正常（Claude · claude-sonnet-5 · 820ms）",
      detail: null,
    });
  });

  test("成功但发生回落：detail 说明测的是 Agent 模型", () => {
    const view = describeModelTestStatus({
      state: "done",
      fallbackFrom: "writing",
      result: { ok: true, provider: "openai", modelName: "gpt-5.2", elapsedMs: 1000, totalTokens: 3 },
    });
    expect(view?.detail).toBe("写作模型三项未配齐，已改为测试会实际使用的 Agent 会话模型。");
  });

  test("业务失败：headline 带分类与 HTTP 状态码，detail 拼上建议", () => {
    const failure: ModelTestFailure = {
      ok: false,
      kind: "auth",
      message: "Incorrect API key provided",
      statusCode: 401,
    };
    const view = describeModelTestStatus({ state: "done", fallbackFrom: null, result: failure });
    expect(view?.tone).toBe("error");
    expect(view?.headline).toBe("鉴权失败（HTTP 401）：Incorrect API key provided");
    expect(view?.detail).toBe(FAILURE_KIND_ACTIONS.auth);
  });

  test("业务失败无状态码（网络 / 超时）：headline 不出现空的 HTTP 括号", () => {
    const view = describeModelTestStatus({
      state: "done",
      fallbackFrom: null,
      result: { ok: false, kind: "network", message: "fetch failed", statusCode: null },
    });
    expect(view?.headline).toBe("网络不可达：fetch failed");
  });

  test("业务失败 + 回落：建议与回落说明同时出现，用空格分隔", () => {
    const view = describeModelTestStatus({
      state: "done",
      fallbackFrom: "review",
      result: { ok: false, kind: "config", message: "未配置 API Key，请先填写该模型的 API Key。", statusCode: null },
    });
    expect(view?.tone).toBe("error");
    expect(view?.headline).toBe("配置不全：未配置 API Key，请先填写该模型的 API Key。");
    expect(view?.detail).toBe(
      `${FAILURE_KIND_ACTIONS.config} 校审模型三项未配齐，已改为测试会实际使用的 Agent 会话模型。`,
    );
  });

  test("命令层失败（子进程 / 超时）：与探测结论区分，只给原因", () => {
    const view = describeModelTestStatus({ state: "error", message: "库查询超时（30000ms）", fallbackFrom: null });
    expect(view).toEqual({ tone: "error", headline: "测试未能完成：库查询超时（30000ms）", detail: null });
  });

  test("命令层失败也可能带回落标记（回落已决定，但请求没跑完）", () => {
    const view = describeModelTestStatus({ state: "error", message: "渲染进程已关闭", fallbackFrom: "writing" });
    expect(view?.detail).toBe("写作模型三项未配齐，已改为测试会实际使用的 Agent 会话模型。");
  });
});
