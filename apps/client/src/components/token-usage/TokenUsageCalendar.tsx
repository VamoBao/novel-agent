import { useMemo, useState, type KeyboardEvent } from "react";
import type { TokenUsageSnapshot } from "@novel/shared";
import { formatCount } from "./token-usage-format";

const weekdayLabels = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const offsets: Record<string, number> = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -7, ArrowRight: 7 };

type UsageDay = TokenUsageSnapshot["days"][number];

function buildCalendar(year: number, days: UsageDay[], today: string) {
  const byDate = new Map(days.map((day) => [day.date, day]));
  const dayTotals = days.flatMap(({ totalTokens }) => totalTokens && totalTokens > 0 ? [totalTokens] : []);
  dayTotals.sort((a, b) => a - b);
  const thresholds = [0.25, 0.5, 0.75].map((p) => dayTotals[Math.ceil(dayTotals.length * p) - 1] ?? 0);
  const date = new Date(Date.UTC(year, 0, 1));
  const padding = (date.getUTCDay() + 6) % 7;
  const cells = [];
  const months = [];
  for (let index = padding; date.getUTCFullYear() === year; index++) {
    const key = date.toISOString().slice(0, 10);
    const row = index % 7 + 2;
    const column = Math.floor(index / 7) + 1;
    if (date.getUTCDate() === 1) months.push({ month: date.getUTCMonth() + 1, column });
    const data = byDate.get(key);
    const future = key > today && !data;
    const value = data?.totalTokens ?? 0;
    const level = value > 0 ? 1 + thresholds.filter((threshold) => value > threshold).length : 0;
    const label = formatCount(data?.totalTokens ?? null, data?.responses ?? 0);
    const unknown = !!data && data.knownTotalTokens === 0;
    const partial = data && data.knownTotalTokens > 0 && data.knownTotalTokens < data.responses;
    const dateLabel = `${key} · ${weekdayLabels[date.getUTCDay()]} · `;
    const suffix = unknown ? "" : partial ? " Token（部分上报）" : " Token";
    cells.push({ key, row, column, future, level, dateLabel, label, suffix, unknown });
    date.setUTCDate(date.getUTCDate() + 1);
  }
  return { cells, months };
}

export function TokenUsageCalendar({ year, days, today }: { year: number; days: UsageDay[]; today: string }) {
  const { cells, months } = useMemo(() => buildCalendar(year, days, today), [year, days, today]);
  const [focused, setFocused] = useState<string>();
  const [hovered, setHovered] = useState<string>();
  const last = cells.findLastIndex((cell) => !cell.future);
  const active = focused && cells.some((cell) => cell.key === focused && !cell.future) ? focused : cells[last]?.key;
  const detail = cells.find((cell) => cell.key === (hovered ?? active));

  function move(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const offset = offsets[event.key];
    if (offset === undefined) return;
    event.preventDefault();
    const target = cells[Math.max(0, Math.min(index + offset, last))];
    if (target) event.currentTarget.parentElement
      ?.querySelector<HTMLButtonElement>(`[data-date="${target.key}"]`)?.focus();
  }

  return (
    <>
      <div className="token-usage-calendar-scroll">
        <div className="token-usage-calendar" role="group" aria-label={`${year} 年每日总 Token，用方向键选择日期`}>
          {months.map(({ month, column }) => (
            <span key={month} className="token-usage-month" style={{ gridColumn: column }} aria-hidden>{month}月</span>
          ))}
          {cells.map(({ key, row, column, future, level, dateLabel, label, suffix, unknown }, index) => {
            const style = { gridRow: row, gridColumn: column };
            return future
              ? <span key={key} className="token-usage-future" style={style} />
              : <button key={key} aria-label={dateLabel + label + suffix} data-date={key} type="button"
                  className={`token-usage-day${unknown ? " token-usage-unknown" : ""}`}
                  style={style} data-level={level} tabIndex={key === active ? 0 : -1}
                  onFocus={() => setFocused(key)} onPointerEnter={() => setHovered(key)}
                  onPointerLeave={() => setHovered(undefined)} onKeyDown={(event) => move(event, index)} />;
          })}
        </div>
      </div>
      <div className="token-usage-calendar-footer">
        <span className="token-usage-date-detail">
          {detail ? <>{detail.dateLabel}{detail.unknown ? detail.label : <strong>{detail.label}</strong>}{detail.suffix}</> : null}
        </span>
        <div className="token-usage-scale" aria-label="颜色从少到多表示单日总 Token">
          <span>少</span>
          {[0, 1, 2, 3, 4].map((level) => <i key={level} data-level={level} aria-hidden />)}
          <span>多</span>
        </div>
      </div>
    </>
  );
}
