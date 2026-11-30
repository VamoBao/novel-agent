import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import { RefreshCw } from "lucide-react";
import type { TokenUsageSnapshot } from "@novel/shared";
import { TokenUsageCalendar } from "./TokenUsageCalendar";
import { formatCount } from "./token-usage-format";
import "./token-usage.css";

const TokenUsageDonut = lazy(() => import("./TokenUsageDonut"));
const percent = new Intl.NumberFormat("zh-CN", { style: "percent", maximumFractionDigits: 1 });
const modelColors = ["#4986eb", "#12a487", "#a375e5", "#e1844d", "#d65c85", "#6e9f3b", "#4fa4c7", "#bc8b32"];

function colorForIndex(index: number) {
  return modelColors[index] ?? `hsl(${(index * 137.508) % 360} 55% 50%)`;
}

function CountValue({ value, known, responses }: { value: number | null; known: number; responses: number }) {
  return (
    <>
      <strong>{formatCount(value, responses)}</strong>
      {value !== null && known < responses ? <small>部分上报</small> : null}
    </>
  );
}

function TodayUsage({ today }: { today: TokenUsageSnapshot["today"] }) {
  const cacheValue = today.cacheRate === null ? "—" : percent.format(today.cacheRate);
  return (
    <>
      <div className="token-usage-total">
        <span>总 Token</span>
        <CountValue value={today.totalTokens} known={today.knownTotalTokens} responses={today.responses} />
      </div>
      <dl className="token-usage-metrics">
        <div><dt>输入 Token</dt><dd><CountValue value={today.inputTokens} known={today.knownInputTokens} responses={today.responses} /></dd></div>
        <div><dt>输出 Token</dt><dd><CountValue value={today.outputTokens} known={today.knownOutputTokens} responses={today.responses} /></dd></div>
        <div>
          <dt>缓存命中率</dt>
          <dd>{cacheValue}
            {today.knownCacheRates > 0 && today.knownCacheRates < today.responses
              ? <small>仅含已上报缓存的调用</small> : null}
          </dd>
        </div>
      </dl>
    </>
  );
}

function ModelUsage({ models }: { models: TokenUsageSnapshot["models"] }) {
  const slices = useMemo(() => models.map((model, index) => ({ ...model, color: colorForIndex(index) })), [models]);
  const sum = models.reduce((total, row) => total + (row.totalTokens ?? 0), 0);
  const known = models.reduce((total, row) => total + row.knownTotalTokens, 0);
  const responses = models.reduce((total, row) => total + row.responses, 0);
  const total = known > 0 ? sum : null;

  return (
    <div className="token-usage-models">
      {sum > 0 ? (
        <div className="token-usage-ring">
          <Suspense fallback={null}>
            <TokenUsageDonut slices={slices} />
          </Suspense>
          <div className="token-usage-ring-label">
            <span>总 Token</span>
            <CountValue value={total} known={known} responses={responses} />
          </div>
        </div>
      ) : <p className="settings-hint">{responses === 0 ? "近 7 天暂无用量" : <>总 Token <CountValue value={total} known={known} responses={responses} /></>}</p>}
      {slices.length > 0 ? (
        <ul className="token-usage-model-legend" aria-label="各模型的总 Token">
          {slices.map(({ modelName, color, totalTokens, knownTotalTokens, responses }) => (
            <li key={modelName}>
              <i style={{ backgroundColor: color }} aria-hidden />
              <span>{modelName}</span>
              <span><CountValue value={totalTokens} known={knownTotalTokens} responses={responses} /></span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function TokenUsagePanel() {
  const [snapshot, setSnapshot] = useState<TokenUsageSnapshot>();
  const [requestedYear, setRequestedYear] = useState<number>();
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(false);

  useEffect(() => {
    let active = true;
    void window.agent.getTokenUsage(requestedYear).then((data) => {
      if (!active) return;
      setSnapshot(data);
      setLoading(false);
    }).catch(() => {
      if (!active) return;
      setError(true);
      setLoading(false);
    });
    return () => { active = false; };
  }, [requestedYear, revision]);

  function markLoading() {
    setLoading(true);
    setError(false);
  }

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    function scheduleMidnight() {
      clearTimeout(timer);
      const midnight = new Date();
      midnight.setHours(24, 0, 0, 0);
      timer = setTimeout(refresh, Math.max(1, midnight.getTime() - Date.now()));
    }
    function refresh() {
      markLoading();
      setRevision((value) => value + 1);
      scheduleMidnight();
    }
    function handleVisibility() {
      if (document.visibilityState === "visible") refresh();
    }
    scheduleMidnight();
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, []);

  const currentYear = snapshot && Number(snapshot.today.date.slice(0, 4));
  const selectedYear = requestedYear ?? currentYear;

  return (
    <div className="token-usage">
      <section className="settings-group" aria-labelledby="token-usage-today">
        <header className="token-usage-heading">
          <div><h2 id="token-usage-today">今日用量</h2>{snapshot ? <time>{snapshot.today.date}</time> : null}</div>
          <button className="token-usage-refresh" type="button" disabled={loading} onClick={() => {
            markLoading();
            setRevision((value) => value + 1);
          }}><RefreshCw size={14} aria-hidden />{error ? "重试" : "刷新"}</button>
        </header>
        {loading ? <p className="settings-hint" role="status">{snapshot ? "正在刷新…" : "正在加载用量…"}</p> : null}
        {error ? <p className="form-error" role="alert">读取 Token 用量失败，请重试。</p> : null}
        {snapshot ? <TodayUsage today={snapshot.today} /> : null}
      </section>
      {snapshot ? (
        <>
          <section className="settings-group" aria-labelledby="token-usage-year">
            <header className="token-usage-heading">
              <h2 id="token-usage-year">年度用量热力图</h2>
              <select aria-label="热力图年份" value={selectedYear} onChange={(event) => {
                const year = Number(event.target.value);
                markLoading();
                setRequestedYear(year === currentYear ? undefined : year);
              }}>
                {snapshot.availableYears.map((year) => <option key={year} value={year}>{year} 年</option>)}
              </select>
            </header>
            {selectedYear === snapshot.year
              ? <TokenUsageCalendar key={snapshot.year} year={snapshot.year} days={snapshot.days} today={snapshot.today.date} />
              : <p className="settings-hint">{error ? "所选年份读取失败" : "正在加载所选年份…"}</p>}
          </section>
          <section className="settings-group" aria-labelledby="token-usage-models">
            <header className="token-usage-heading">
              <div><h2 id="token-usage-models">近 7 天模型用量</h2><span>{snapshot.rangeStart} 至 {snapshot.rangeEnd}</span></div>
            </header>
            <ModelUsage models={snapshot.models} />
          </section>
        </>
      ) : null}
    </div>
  );
}
