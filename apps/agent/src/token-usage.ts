import type { LanguageModelV4, LanguageModelV4GenerateResult } from "@ai-sdk/provider";
import { wrapLanguageModel } from "ai";
import { localUsageDate } from "@novel/shared";
import { instrumentSessionModels } from "./providers/agent-model";
import { getDefaultDatabase } from "./state/db";
import { generateUuidV7 } from "./state/id";
import { insertTokenUsage, type TokenUsageEvent } from "./state/token-usage-store";

function reportedCount(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function buildUsageEvent(modelId: string, result: LanguageModelV4GenerateResult, receivedAt: Date): TokenUsageEvent {
  const { usage } = result;
  const raw = usage.raw;
  const details = raw?.prompt_tokens_details;
  const cachedTokens = details && typeof details === "object" && "cached_tokens" in details
    ? details.cached_tokens
    : undefined;
  // 官方适配器可能用 0 填充缺失的原始字段。Claude 的标准输入已包含缓存读写。
  const inputReported = !raw || (reportedCount(raw.prompt_tokens) ?? reportedCount(raw.input_tokens)) !== null;
  const outputReported = !raw || (reportedCount(raw.completion_tokens) ?? reportedCount(raw.output_tokens)) !== null;
  const cacheReported = !raw || (
    reportedCount(raw.prompt_cache_hit_tokens) ?? reportedCount(raw.cache_read_input_tokens) ?? reportedCount(cachedTokens)
  ) !== null;
  const inputTokens = inputReported ? reportedCount(usage.inputTokens.total) : null;
  const outputTokens = outputReported ? reportedCount(usage.outputTokens.total) : null;
  const cacheReadTokens = cacheReported ? reportedCount(usage.inputTokens.cacheRead) : null;
  const summedTotal = inputTokens === null || outputTokens === null ? null : reportedCount(inputTokens + outputTokens);

  return {
    id: generateUuidV7(),
    receivedAtMs: receivedAt.getTime(),
    date: localUsageDate(receivedAt),
    modelName: result.response?.modelId?.trim() || modelId.trim(),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    totalTokens: reportedCount(raw?.total_tokens) ?? summedTotal,
  };
}

export function createTokenUsageWrapper(
  record: (event: TokenUsageEvent) => void,
  onRecordError: () => void,
  now: () => Date = () => new Date(),
): (model: LanguageModelV4) => LanguageModelV4 {
  return (model) => wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v4",
      async wrapGenerate({ doGenerate }) {
        const result = await doGenerate();
        try {
          record(buildUsageEvent(model.modelId, result, now()));
        } catch {
          onRecordError();
        }
        return result;
      },
    },
  });
}

export function startTokenUsageRecording(): void {
  instrumentSessionModels(createTokenUsageWrapper(
    (event) => insertTokenUsage(getDefaultDatabase(), event),
    () => { process.stderr.write("[token-usage] 无法保存本次模型用量。\n"); },
  ));
}
