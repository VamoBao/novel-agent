import type { Database } from "bun:sqlite";
import { localUsageDate, type TokenUsageSnapshot } from "@novel/shared";

export interface TokenUsageEvent {
  id: string;
  receivedAtMs: number;
  date: string;
  modelName: string;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  totalTokens: number | null;
}

export function insertTokenUsage(db: Database, event: TokenUsageEvent): void {
  db.query(`
    INSERT INTO llm_token_usage (
      id, received_at_ms, usage_date, model_name, input_tokens, output_tokens, cache_read_tokens, total_tokens
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING
  `).run(
    event.id, event.receivedAtMs, event.date, event.modelName, event.inputTokens,
    event.outputTokens, event.cacheReadTokens, event.totalTokens,
  );
}

const TOTALS_SQL = `
  COUNT(*) AS responses,
  SUM(total_tokens) AS totalTokens,
  COUNT(total_tokens) AS knownTotalTokens
`;

export function queryTokenUsage(db: Database, selectedYear?: number, now = new Date()): TokenUsageSnapshot {
  const today = localUsageDate(now);
  const currentYear = now.getFullYear();
  // 按民用日期推进，计算与本地时区当日是 23、24 或 25 小时无关。
  const start = new Date(`${today}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - 6);
  const rangeStart = start.toISOString().slice(0, 10);

  return db.transaction(() => {
    const bounds = db.query<{ firstDate: string | null; lastDate: string | null }, []>(`
      SELECT (SELECT MIN(usage_date) FROM llm_token_usage) AS firstDate,
             (SELECT MAX(usage_date) FROM llm_token_usage) AS lastDate
    `).get();
    const firstYear = Math.min(currentYear, Number(bounds?.firstDate?.slice(0, 4) ?? currentYear));
    const lastYear = Math.max(currentYear, Number(bounds?.lastDate?.slice(0, 4) ?? currentYear));
    const year = selectedYear ?? currentYear;
    const availableYears = Array.from({ length: lastYear - firstYear + 1 }, (_, index) => lastYear - index);

    const daily = db.query<Omit<TokenUsageSnapshot["today"], "date">, [string]>(`
      SELECT ${TOTALS_SQL},
        SUM(input_tokens) AS inputTokens,
        COUNT(input_tokens) AS knownInputTokens,
        SUM(output_tokens) AS outputTokens,
        COUNT(output_tokens) AS knownOutputTokens,
        COUNT(cache_rate) AS knownCacheRates,
        1.0 * SUM(CASE WHEN cache_rate IS NOT NULL THEN cache_read_tokens END) /
          SUM(CASE WHEN cache_rate IS NOT NULL THEN input_tokens END) AS cacheRate
      FROM llm_token_usage WHERE usage_date = ?
    `).get(today)!;
    const days = db.query<TokenUsageSnapshot["days"][number], [string, string]>(`
      SELECT usage_date AS date, ${TOTALS_SQL}
      FROM llm_token_usage WHERE usage_date BETWEEN ? AND ?
      GROUP BY usage_date ORDER BY usage_date
    `).all(`${year}-01-01`, `${year}-12-31`);
    const models = db.query<TokenUsageSnapshot["models"][number], [string, string]>(`
      SELECT model_name AS modelName, ${TOTALS_SQL}
      FROM llm_token_usage WHERE usage_date BETWEEN ? AND ?
      GROUP BY model_name ORDER BY totalTokens DESC, modelName
    `).all(rangeStart, today);

    return { today: { date: today, ...daily }, year, availableYears, days, rangeStart, rangeEnd: today, models };
  })();
}
