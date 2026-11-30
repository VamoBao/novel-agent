import { z } from "zod";

const count = z.number().int().nonnegative();
const date = z.iso.date();
export const tokenUsageYearSchema = z.number().int().min(1000).max(9999);

const totals = z.object({
  responses: count,
  totalTokens: count.nullable(),
  knownTotalTokens: count,
});

export const tokenUsageSnapshotSchema = z.object({
  today: totals.extend({
    date,
    inputTokens: count.nullable(),
    knownInputTokens: count,
    outputTokens: count.nullable(),
    knownOutputTokens: count,
    cacheRate: z.number().min(0).max(1).nullable(),
    knownCacheRates: count,
  }),
  year: tokenUsageYearSchema,
  availableYears: z.array(tokenUsageYearSchema).nonempty(),
  days: z.array(totals.extend({ date })),
  rangeStart: date,
  rangeEnd: date,
  models: z.array(totals.extend({ modelName: z.string().min(1) })),
});

export type TokenUsageSnapshot = z.infer<typeof tokenUsageSnapshotSchema>;

export function localUsageDate(time: Date): string {
  const month = String(time.getMonth() + 1).padStart(2, "0");
  const day = String(time.getDate()).padStart(2, "0");
  return `${time.getFullYear()}-${month}-${day}`;
}
