import type {
  ModelProvider,
  ModelTestFailure,
  ModelTestFailureKind,
  ModelTestRequest,
  ModelTestResult,
  ModelTestSuccess,
} from "@novel/shared";

/**
 * 设置页「测试连接」的状态与文案（纯逻辑，便于单测）：
 *
 * 三组模型各有一条独立状态——测 Agent 不影响写作组的进行中标记。状态分四级，
 * 与「能否据此判断配置可用」一一对应：
 * - `idle` 尚未测试；
 * - `testing` 请求在途（按钮禁用、显示「测试中…」）；
 * - `done` 拿到业务结果（成功 / 失败都算——失败是**结论**不是故障）；
 * - `error` 命令层失败（子进程崩溃、超时、参数不合 schema），与探测结论区分。
 *
 * `fallback` 标记这次测的是**会实际使用的 Agent 模型**而非本组独立模型：
 * 写作 / 校审三字段未配齐时 agent 侧整体回落，测本组等于测 Agent——界面必须
 * 说明这一点，否则「写作模型连接正常」会误导用户以为独立模型已生效。
 *
 * 任何字段改动都会把该组状态复位（见 `SettingsPage` 的 setField）：拿旧连接的
 * 结论标注新填的值，比没有结论更危险。
 */

/** 三组模型：与 SettingsPage 的 ProviderField 同源 */
export type ModelTestGroup = "agent" | "writing" | "review";

/** 一次测试的入参来源：一组模型当前显示的四字段（与「所见即所用」一致） */
export interface ModelTestGroupInputs {
  provider: ModelProvider;
  apiKey: string;
  modelName: string;
  baseUrl: string;
}

export type ModelTestGroupForm = Record<ModelTestGroup, ModelTestGroupInputs>;

export type ModelTestStatus =
  | { state: "idle" }
  | { state: "testing" }
  | { state: "done"; result: ModelTestResult; fallbackFrom: ModelTestGroup | null }
  | { state: "error"; message: string; fallbackFrom: ModelTestGroup | null };

export const MODEL_TEST_GROUP_LABELS: Record<ModelTestGroup, string> = {
  agent: "Agent 会话模型",
  writing: "写作模型",
  review: "校审模型",
};

/** 写作 / 校审是否已配齐独立模型（模型名 + Key + Base URL 三项，provider 不参与） */
export function modelGroupConfigured(inputs: ModelTestGroupInputs): boolean {
  return inputs.modelName.trim().length > 0 && inputs.apiKey.trim().length > 0 && inputs.baseUrl.trim().length > 0;
}

export interface ModelTestPlan {
  request: ModelTestRequest;
  /** 非 null 表示本组未配齐、改测 Agent 模型（值是被回落的那一组） */
  fallbackFrom: ModelTestGroup | null;
}

/**
 * 组装实际要发的探测请求：本组配齐就测本组；否则按 agent 侧的回落规则测
 * **Agent 模型**（`resolveWritingModelConfig` 要求三项齐全，部分配置整体回落）。
 */
export function planModelTest(form: ModelTestGroupForm, group: ModelTestGroup): ModelTestPlan {
  const own = form[group];
  const target = group === "agent" || modelGroupConfigured(own) ? own : form.agent;
  return {
    request: {
      provider: target.provider,
      apiKey: target.apiKey,
      modelName: target.modelName,
      baseUrl: target.baseUrl,
    },
    fallbackFrom: target === own ? null : group,
  };
}

/** 失败类别的中文短标签：配合具体原因给出可执行的下一步 */
export const FAILURE_KIND_LABELS: Record<ModelTestFailureKind, string> = {
  config: "配置不全",
  auth: "鉴权失败",
  model: "模型或地址不对",
  "rate-limit": "被限流",
  network: "网络不可达",
  timeout: "超时",
  server: "服务端错误",
  unknown: "未知错误",
};

/** 失败时给的下一步建议：分类相同则建议相同，避免用户只看到「失败」二字 */
export const FAILURE_KIND_ACTIONS: Record<ModelTestFailureKind, string> = {
  config: "补全该组的必填项后重试。",
  auth: "检查 API Key 是否正确、是否已过期，或该 Key 是否有此接口的权限。",
  model: "检查模型名与 Base URL：模型名须是该接口下的有效模型，Base URL 须指向对应协议的端点。",
  "rate-limit": "稍等片刻再试，或检查该 Key 的配额与并发限制。",
  network: "检查网络连接、代理设置与 Base URL 的域名是否可达。",
  timeout: "检查网络与 Base URL；模型长时间无响应时也可能是该地址并未提供所选协议。",
  server: "服务端暂时异常，稍后重试；持续出现请查看服务状态。",
  unknown: "查看下方原始信息排查；若为响应体格式问题，重点检查 Base URL 是否指向该接口类型。",
};

/** 耗时文案：1 秒以内显示毫秒，超过则保留一位小数的秒 */
export function formatElapsed(ms: number): string {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

const PROVIDER_DISPLAY: Record<ModelProvider, string> = {
  openai: "OpenAI",
  deepseek: "DeepSeek",
  claude: "Claude",
};

/** 成功结果的单行摘要：接口类型 · 模型名 · 耗时（不展示模型返回的文字） */
export function describeSuccess(result: ModelTestSuccess): string {
  return `连接正常（${PROVIDER_DISPLAY[result.provider]} · ${result.modelName} · ${formatElapsed(result.elapsedMs)}）`;
}

export interface ModelTestView {
  /** 供 aria / 样式区分：成功为 "ok"，其余为 "error" */
  tone: "ok" | "error";
  /** 主文案（一行说完） */
  headline: string;
  /** 次要说明：失败的建议、回落提示 */
  detail: string | null;
}

function fallbackNote(fallbackFrom: ModelTestGroup | null): string | null {
  if (fallbackFrom === null) return null;
  return `${MODEL_TEST_GROUP_LABELS[fallbackFrom]}三项未配齐，已改为测试会实际使用的 ${MODEL_TEST_GROUP_LABELS.agent}。`;
}

/** 把状态翻译成界面文案（idle / testing 返回 null：不渲染状态块） */
export function describeModelTestStatus(status: ModelTestStatus): ModelTestView | null {
  switch (status.state) {
    case "idle":
    case "testing":
      return null;
    case "error":
      return {
        tone: "error",
        headline: `测试未能完成：${status.message}`,
        detail: fallbackNote(status.fallbackFrom),
      };
    case "done": {
      const note = fallbackNote(status.fallbackFrom);
      if (status.result.ok) {
        return { tone: "ok", headline: describeSuccess(status.result), detail: note };
      }
      const failure: ModelTestFailure = status.result;
      const statusPart = failure.statusCode === null ? "" : `（HTTP ${failure.statusCode}）`;
      return {
        tone: "error",
        headline: `${FAILURE_KIND_LABELS[failure.kind]}${statusPart}：${failure.message}`,
        detail: [FAILURE_KIND_ACTIONS[failure.kind], note].filter((part): part is string => part !== null).join(" "),
      };
    }
  }
}
