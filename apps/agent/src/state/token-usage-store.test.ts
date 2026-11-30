import { expect, test } from "bun:test";
import { localUsageDate, tokenUsageSnapshotSchema } from "@novel/shared";
import { openDatabase } from "./db";
import { insertTokenUsage, queryTokenUsage, type TokenUsageEvent } from "./token-usage-store";

test("今日缓存率按可用输入加权，零点前后分桶，七天跨年，按同名模型汇总", () => {
  using db = openDatabase(":memory:");
  const before = new Date(2026, 11, 31, 23, 59, 59, 999);
  const midnight = new Date(2027, 0, 1);
  const after = new Date(2027, 0, 1, 0, 0, 3);
  function post(id: string, time: Date, data: Partial<TokenUsageEvent> = {}) {
    insertTokenUsage(db, {
      id, receivedAtMs: time.getTime(), date: localUsageDate(time),
      modelName: "model-a", inputTokens: 100, outputTokens: 20, cacheReadTokens: 80, totalTokens: 120, ...data,
    });
  }
  post("previous", before);
  post("first", midnight);
  post("first", midnight);
  post("second", after, { inputTokens: 900, cacheReadTokens: 90, totalTokens: 920 });
  post("partial", after, { modelName: "model-b", inputTokens: 500, cacheReadTokens: null, totalTokens: 520 });
  post("missing", after, { modelName: "unknown", inputTokens: null, outputTokens: null, cacheReadTokens: null, totalTokens: null });
  post("last-in-range", new Date(2026, 11, 26), { modelName: "other" });
  post("out-of-range", new Date(2026, 11, 25));

  const current = tokenUsageSnapshotSchema.parse(queryTokenUsage(db, undefined, after));
  expect(current.today).toEqual({
    date: "2027-01-01", responses: 4, totalTokens: 1560, knownTotalTokens: 3,
    inputTokens: 1500, knownInputTokens: 3, outputTokens: 60, knownOutputTokens: 3,
    cacheRate: 0.17, knownCacheRates: 2,
  });
  expect(current.days).toEqual([{ date: "2027-01-01", responses: 4, totalTokens: 1560, knownTotalTokens: 3 }]);
  expect(current.availableYears).toEqual([2027, 2026]);
  expect([current.rangeStart, current.rangeEnd]).toEqual(["2026-12-26", "2027-01-01"]);
  expect(current.models.map(({ modelName, totalTokens }) => [modelName, totalTokens]))
    .toEqual([["model-a", 1160], ["model-b", 520], ["other", 120], ["unknown", null]]);
  expect(queryTokenUsage(db, 2026, after).days.map(({ date, totalTokens }) => [date, totalTokens])).toEqual([
    ["2026-12-25", 120], ["2026-12-26", 120], ["2026-12-31", 120],
  ]);
  expect(queryTokenUsage(db, undefined, new Date(2027, 0, 2)).today)
    .toMatchObject({ totalTokens: null, cacheRate: null, responses: 0 });
});
