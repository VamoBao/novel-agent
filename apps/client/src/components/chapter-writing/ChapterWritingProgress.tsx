import { useEffect, useState } from "react";
import { saveErrorMessage } from "./edit-drafts";
import { Check, ChevronDown, CircleAlert, CircleCheck, CircleDashed, CirclePause, CircleSlash, Clock3, Feather, ListChecks, LoaderCircle, Minus, PenLine, RefreshCw, ShieldCheck, TriangleAlert } from "lucide-react";
import type { ChapterIssue, ReviewReport, ReviewStageResult, WriteProgressPhase } from "@novel/shared";
import { isWriting, type ChapterWriteSession } from "./write-session";
import "./chapter-writing.css";

const STEPS: { phase: WriteProgressPhase; label: string; short: string }[] = [
  { phase: "drafting", label: "正文生成", short: "生成" },
  { phase: "review-content", label: "内容约束校验", short: "内容" },
  { phase: "review-style", label: "文风校验", short: "文风" },
  { phase: "review-consistency", label: "前后自洽校验", short: "自洽" },
  { phase: "saving", label: "保存入库", short: "保存" },
];
const PHASE_COPY: Record<WriteProgressPhase, { label: string; description: string }> = {
  drafting: { label: "正在创作正文", description: "依据章节概述、人物与世界设定展开情节。" },
  revising: { label: "正在修订问题段落", description: "按审校报告修改指定段落。" },
  reviewing: { label: "正在审校整章", description: "一次检查内容约束、参考文风与章内自洽。" },
  "review-basic": { label: "基础校验", description: "检查人物、物品、世界观禁忌和叙事视角。" },
  "review-logic": { label: "逻辑校验", description: "检查相邻章节、角色状态、伏笔与章内事实。" },
  "review-verification": { label: "逐项验收", description: "核对修复结果与相关证据。" },
  "review-content": { label: "正在校验内容", description: "检查世界观、章节剧情、角色状态与伏笔安排。" },
  "review-style": { label: "正在校验文风", description: "对照启用的参考文风，检查表达与叙述节奏。" },
  "review-consistency": { label: "正在校验自洽性", description: "检查前后衔接与正文中的逻辑矛盾。" },
  saving: { label: "正在保存正文", description: "正在写入正文文件并更新章节资料，请等待保存完成。" },
};
const ISSUE_LABELS: Record<ReviewReport["content"]["issues"][number]["kind"], string> = {
  worldview: "世界观", foreshadow: "伏笔", summary: "剧情概述", character: "角色变化", consistency: "前后矛盾",
};
function reportSummary(report: ReviewReport): string {
  const style = report.style.skipped ? "无文风要求" : report.style.score === null ? "文风依据不足" : `文风 ${report.style.score} 分`;
  return `内容 ${report.content.issues.length} 处 · ${style} · 自洽 ${report.consistency.issues.length} 处`;
}
type Issue = Omit<ReviewReport["content"]["issues"][number], "kind"> & {
  kind?: ReviewReport["content"]["issues"][number]["kind"];
};
function Issues({ issues }: { issues: Issue[] }) {
  if (!issues.length) return null;
  return <ul className="writing-issues">{issues.map((issue, index) => <li key={index}>
    {issue.kind ? `[${ISSUE_LABELS[issue.kind]}] ` : ""}{issue.description} → {issue.suggestion}
    {issue.evidence?.map(({ paragraph, quote }, i) => <div key={i}>第 {paragraph} 段「{quote}」</div>)}
    {issue.acceptance ? <div>复核条件 · {issue.acceptance}</div> : null}
  </li>)}</ul>;
}

function StyleDetails({ style, showSuggestions }: { style: ReviewReport["style"]; showSuggestions: boolean }) {
  if (style.skipped) return <p>未启用参考文风，本项已跳过。</p>;
  const summary = style.score === null ? "参考文风依据不足" : `文风 ${style.score} 分`;
  return <>
    <p>{style.dimensions?.length ? summary : `${summary}：${style.rationale}`}</p>
    {style.dimensions?.length ? <ul className="writing-issues">{style.dimensions.map(dimension => <li key={dimension.label}>
      {dimension.label} · {dimension.score === null ? "依据不足" : `${dimension.score} 分`} · {dimension.rationale}
      {dimension.evidence ? <div>第 {dimension.evidence.paragraph} 段「{dimension.evidence.quote}」</div> : null}
      {dimension.sampleQuote ? <div>样本《{dimension.sampleName}》「{dimension.sampleQuote}」</div> : null}
    </li>)}</ul> : null}
    {showSuggestions && (style.issues ? <Issues issues={style.issues} /> : style.suggestions.length ?
      <ul className="writing-issues">{style.suggestions.map((text, i) => <li key={i}>{text}</li>)}</ul> : null)}
  </>;
}

const ISSUE_STATES: Record<ChapterIssue["status"], { label: string; tone: "pending" | "active" | "success" | "danger" | "muted" | "warning" }> = {
  pending: { label: "待修复", tone: "pending" },
  awaitingVerification: { label: "待验收", tone: "active" },
  verificationFailed: { label: "验收未通过", tone: "danger" },
  fixed: { label: "已修复", tone: "success" },
  dismissed: { label: "问题不成立", tone: "muted" },
  closed: { label: "待人工处理", tone: "warning" },
};
function issueStateIcon(tone: (typeof ISSUE_STATES)[ChapterIssue["status"]]["tone"]) {
  if (tone === "success") return CircleCheck;
  if (tone === "danger") return TriangleAlert;
  if (tone === "warning") return CircleAlert;
  if (tone === "muted") return CircleSlash;
  if (tone === "active") return Clock3;
  return CircleDashed;
}

/** 单行步骤条：连接线贯穿各阶段，窄容器也保持一行，状态同时用图标与文字表达。 */
function WritingStepper({ label, steps }: {
  label: string;
  steps: { key: string; label: string; state: string; accessible?: string }[];
}) {
  return <ol className="writing-steps" aria-label={label}>
    {steps.map((step, index) => {
      const skipped = step.state === "skipped";
      const Icon = step.state === "done" ? Check : skipped ? Minus
        : step.state === "warning" || step.state === "failed" ? TriangleAlert
        : step.state === "current" ? LoaderCircle : undefined;
      return <li key={step.key} className={step.state} aria-current={step.state === "current" ? "step" : undefined}>
        <span className="writing-step-icon">{Icon ? <Icon size={14} aria-hidden /> : String(index + 1).padStart(2, "0")}</span>
        <span className="writing-step-label">{step.label}</span>
        {skipped ? <span className="writing-step-note" aria-hidden>已跳过</span> : null}
        <span className="writing-step-accessible">{step.accessible ?? (skipped ? "（已跳过）" : step.state === "pending" ? "（等待中）" : "")}</span>
      </li>;
    })}
  </ol>;
}

function RevisionIssue({ issue, attemptLimit }: { issue: ChapterIssue; attemptLimit?: number }) {
  const state = ISSUE_STATES[issue.status];
  const Icon = issueStateIcon(state.tone);
  return (
    <li className="writing-issue" data-status={issue.status}>
      <details className="writing-issue-details">
        <summary>
          <span className="writing-issue-state" data-tone={state.tone}><Icon size={13} aria-hidden />{state.label}</span>
          <span className="writing-issue-desc">{issue.description}
            {issue.attempts > 0 ? <span className="writing-issue-attempts"> · 已尝试 {issue.attempts}{attemptLimit ? `/${attemptLimit}` : ""} 次</span> : null}
          </span>
          <ChevronDown size={14} aria-hidden className="writing-issue-chevron" />
        </summary>
        <div className="writing-issue-body">
          {issue.evidence.map((evidence, index) => (
            <blockquote key={index}>{evidence.source === "prose" ? evidence.anchor.quote : evidence.quote}</blockquote>
          ))}
          <p><strong>修改方向</strong>{issue.guidance}</p>
          <p><strong>验收条件</strong>{issue.acceptance}</p>
          {(issue.history ?? []).map((attempt, index) => {
            // 旧记录用固定原因标识复验，未定位修复位置的记录同样没有改动。
            const recheck = attempt.recheck === true || (
              attempt.reason === "复验已通过项" && attempt.verifiedRound !== undefined
            );
            const label = recheck ? `第 ${attempt.verifiedRound ?? attempt.round} 轮复验`
              : attempt.proposal === "unresolved" ? `第 ${attempt.round} 轮未定位修复位置`
              : `第 ${attempt.round} 轮修复`;
            return (
              <section key={`${attempt.round}-${index}`} className="writing-issue-attempt">
                <strong>{label}</strong>
                <p>{attempt.reason}</p>
                {attempt.changes.map((change, index) => (
                  <div key={index} className="writing-diff">
                    {change.before ? <del>{change.before}</del> : null}
                    <ins>{change.after}</ins>
                  </div>
                ))}
                {attempt.verification ? <p>验收 · {attempt.verification}</p> : null}
                {attempt.observations?.map((item, index) => (
                  <p key={index}>供核对 · {item.description}「{item.quote}」</p>
                ))}
              </section>
            );
          })}
        </div>
      </details>
    </li>
  );
}

/** 任务结果与审校结果分开呈现，保存阶段不提前宣称正文已保存。 */
export function ChapterWritingProgress({ chapterName, session, disabled = false, disabledReason, onStart, onRetry, onAbandon, currentIssueCount }: {
  chapterName: string;
  session?: ChapterWriteSession;
  disabled?: boolean;
  disabledReason?: string;
  onStart?: () => void;
  onRetry?: () => void;
  /** 放弃未完成的校审（工作稿不可恢复 / 确定性失败）；有当前正文时解锁章卡继续人工编辑 */
  onAbandon?: () => Promise<void>;
  currentIssueCount?: number | undefined;
}) {
  const [now, setNow] = useState(Date.now());
  const [abandoning, setAbandoning] = useState(false);
  const [abandonError, setAbandonError] = useState<string>();
  async function abandon() {
    if (!onAbandon || abandoning) return;
    setAbandoning(true);
    setAbandonError(undefined);
    try {
      await onAbandon();
    } catch (error) {
      setAbandonError(saveErrorMessage(error));
    } finally {
      setAbandoning(false);
    }
  }
  const active = isWriting(session);
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [active]);
  const progress = session?.progress;
  const status = session?.status ?? "idle";
  const finalReport = progress?.phase === "saving" ? progress.report : session?.reports.at(-1);
  const needsReview = status === "completed" && (finalReport?.passed === false ||
    (currentIssueCount ?? session?.issues?.filter(issue => issue.status === "closed").length ?? 0) > 0);
  const reviewComplete = progress?.phase === "reviewing" && progress.report?.round === progress.round;
  const label = status === "idle" ? "准备开始" : status === "preparing" ? "正在准备"
    : status === "failed" ? "生成已中断" : status === "abandoned" ? "已放弃校审"
    : status === "completed" ? needsReview ? "已保存 · 待复核" : "正文已保存"
    : reviewComplete ? progress.report?.rejected ? "已退回候选稿" : "整章审校完成"
    : progress ? PHASE_COPY[progress.phase].label : "正在处理";
  const StatusIcon = status === "failed" || status === "abandoned" ? CirclePause : status === "completed" ? needsReview ? TriangleAlert : CircleCheck : active ? LoaderCircle : Feather;
  const currentPhase = progress?.phase === "revising" ? "drafting" : progress?.phase;
  const revisionReview = Boolean(progress?.reviewRunId);
  const reviewPhases = [
    ["review-basic", "基础校验"], ["review-logic", "逻辑校验"], ["revising", "逐项修复"],
    ["review-verification", "逐项验收"], ["review-style", "文风评分"],
  ] as const;
  const jointSteps: typeof STEPS = [STEPS[0]!, { phase: "reviewing", label: "整章审校", short: "审校" }, STEPS[4]!];
  const joint = session?.jointReview ?? progress?.phase === "reviewing";
  const steps = joint ? jointSteps : STEPS;
  const currentIndex = steps.findIndex(step => step.phase === currentPhase);
  const elapsed = session ? Math.max(0, Math.floor(((session.endedAt ?? now) - session.startedAt) / 1000)) : 0;
  const duration = session?.startedAt === 0 ? "" : elapsed < 60 ? `${elapsed} 秒` : `${Math.floor(elapsed / 60)} 分 ${elapsed % 60} 秒`;
  const results = [...(progress?.stageResults ?? [])];
  // 当前轮完整报告同样是实际结果，兼容未收到逐项结果的旧消息。
  if (progress?.report && (progress.report.round === progress.round || progress.phase === "saving")) {
    const report = progress.report;
    for (const item of [
      { phase: "review-content", result: report.content }, { phase: "review-style", result: report.style }, { phase: "review-consistency", result: report.consistency },
    ] as ReviewStageResult[]) if (!results.some((result) => result.phase === item.phase)) results.push(item);
  }
  const stageState = (phase: WriteProgressPhase, index: number): string => {
    const stage = results.find((item) => item.phase === phase);
    // 文风只记录评分：无依据（null）标为 warning 提示复核，有分数即 done——不再与合格线比较
    if (stage?.phase === "review-style") return stage.result.skipped ? "skipped" : stage.result.score === null ? "warning" : "done";
    if (stage) return stage.result.issues.length > 0 ? "warning" : "done";
    if (phase === "reviewing" && results.length) return progress?.report?.passed ? "done" : "warning";
    if (status === "completed") return phase === "drafting" || phase === "saving" ? "done" : "pending";
    if (index === currentIndex) return status === "failed" ? "failed" : "current";
    return index === 0 && currentIndex > 0 ? "done" : "pending";
  };
  const mainSteps = steps.map((step, index) => ({ key: step.phase, label: step.short, state: stageState(step.phase, index) }));
  const issues = session?.issues ?? [];
  const reviewIndex = progress ? reviewPhases.findIndex(([phase]) => phase === progress.phase) : -1;
  const reviewFinished = status === "completed" || progress?.phase === "saving";
  const reviewSteps = reviewPhases.map(([phase, stepLabel], index) => {
    const current = progress?.phase === phase;
    const skipped = status === "completed" && (
      (phase === "review-style" && progress?.note === "未启用参考文风") ||
      ((phase === "revising" || phase === "review-verification") && !issues.length)
    );
    return {
      key: phase, label: stepLabel,
      state: current ? status === "failed" ? "failed" : "current"
        : skipped ? "skipped" : reviewFinished || reviewIndex > index ? "done" : "pending",
    };
  });
  const fixedCount = issues.filter(issue => issue.status === "fixed").length;
  const manualCount = issues.filter(issue => issue.status === "closed").length;

  return <section className="viewcard writing-process" data-status={status} aria-label="正文生成过程">
    <div className="writing-process-header"><span className="writing-avatar"><Feather size={20} aria-hidden /></span>
      <div className="writing-identity"><span className="writing-eyebrow">正文创作</span><h3>{chapterName}</h3></div>
      <span className={`writing-status ${needsReview ? "warning" : status}`} role="status"><StatusIcon size={14} aria-hidden />{label}</span>
    </div>
    {session ? <details className="writing-process-details" open={status !== "completed" && status !== "abandoned"}>
      <summary><span>{needsReview ? "仍有未达标项，展开审校记录" : "查看本次生成过程与审校记录"}</span><span>{progress ? [`第 ${progress.round} 轮`, duration].filter(Boolean).join(" · ") : duration}</span><ChevronDown size={14} aria-hidden /></summary>
      <div className="writing-meta"><span><RefreshCw size={13} aria-hidden />{progress ? `第 ${progress.round} / ${progress.totalRounds} 轮` : "准备章节资料"}</span>{duration ? <span><Clock3 size={13} aria-hidden />{duration}</span> : null}</div>
      {!revisionReview ? <WritingStepper label="正文生成步骤" steps={mainSteps} /> : null}
      <div className={`writing-current ${needsReview ? "warning" : status}`}>
        <StatusIcon size={18} aria-hidden /><div><strong>{label}</strong>
          <p>{status === "preparing" ? "正在准备章节资料与写作模型，进度将在这里更新。"
            : status === "failed" ? session.error ?? "生成意外结束，未收到保存完成确认。"
            : status === "abandoned" ? "可以编辑或重新生成。此前保存的版本与校审记录仍可查看。"
            : status === "completed" ? needsReview ? "正文已保存，可展开查看待人工处理的问题。" : "本章正文已完成并保存，可以继续阅读。"
            : progress ? PHASE_COPY[progress.phase].description : "正在等待生成进度。"}</p>
          {progress?.note ? <p>{progress.note}</p> : null}
        </div>
      </div>
      {status === "failed" ? <div className="writing-recovery">
        <p>{revisionReview
          ? "可以从已保存的步骤继续校审；若工作稿已无法恢复，可放弃本次校审（已保存版本保留）。"
          : session.replacing ? "原有正文仍保留，可继续阅读。" : "本次生成尚未确认保存。重新尝试将重新生成本章正文。"}</p>
        <div className="chapter-editor-actions">
          {onRetry ? <button className="primary" disabled={disabled || abandoning}
            onClick={() => { setAbandonError(undefined); onRetry(); }}><RefreshCw size={15} aria-hidden />重新尝试</button> : null}
          {onAbandon ? <button type="button" disabled={disabled || abandoning}
            onClick={() => void abandon()}>{abandoning ? "正在放弃…" : "放弃本次校审"}</button> : null}
        </div>
        {abandonError ? <p className="form-error" role="alert">{abandonError}</p> : null}
      </div> : null}
      {revisionReview ? (
        <div className="writing-reviews writing-revision">
          <div className="writing-revision-head">
            <span className="writing-eyebrow">校审流程</span>
            {progress?.revision ? <span className="writing-revision-version">最近已保存正文 · 第 {progress.revision} 版</span> : null}
          </div>
          <WritingStepper label="正文校审阶段" steps={reviewSteps} />
          <div className="writing-issue-panel">
            <div className="writing-issue-panel-head">
              <h4><ListChecks size={15} aria-hidden />问题清单</h4>
              <span>{issues.length ? `共 ${issues.length} 项 · 已修复 ${fixedCount}${manualCount ? ` · 待人工处理 ${manualCount}` : ""}` : "本次校审暂未记录问题"}</span>
            </div>
            {progress?.issue && active ? <p className="writing-issue-active">正在处理 · {progress.issue.description} · 已尝试 {progress.issue.attempts}/{progress.totalRounds} 次</p> : null}
            {issues.length ? <ol className="writing-issue-list">{issues.map(issue => <RevisionIssue key={issue.id} issue={issue} attemptLimit={progress?.totalRounds} />)}</ol>
              : <p className="writing-issue-empty">{status === "completed" ? "本次校审没有需要修复的问题。" : "校审结果会实时出现在这里。"}</p>}
          </div>
        </div>
      ) : null}
      {progress && !revisionReview ? <div className="writing-reviews">
        {STEPS.slice(1, 4).map((step, index) => {
          const stage = results.find((item) => item.phase === step.phase);
          const state = joint && !stage ? "pending" : stageState(step.phase, index + 1);
          const skipped = state === "skipped";
          const title = step.label + (skipped ? "（已跳过）" : "");
          return <details key={step.phase} className="writing-review" data-stage={step.phase} data-state={state}>
            <summary><ShieldCheck size={16} aria-hidden /><span><strong>{title}</strong><span>{stage?.phase === "review-style" ? stage.result.skipped ? "未启用参考文风" : stage.result.score === null ? "依据不足 · 待复核" : `${stage.result.score} 分（仅供参考）`
              : stage ? stage.result.issues.length ? `${stage.result.issues.length} 处待调整` : "未发现问题" : state === "failed" ? "检查已中断" : state === "current" ? "正在检查" : "等待检查"}</span></span><ChevronDown size={14} aria-hidden /></summary>
            <div className="writing-review-body">
              {/* 偏差建议始终展示：文风只记录不触发返修，但仍要让作者看到可改进项 */}
              {stage?.phase === "review-style" ? <StyleDetails style={stage.result} showSuggestions={!skipped} />
                : stage ? stage.result.issues.length ? <Issues issues={stage.result.issues} /> : <p>本项校验已完成，未发现需要调整的问题。</p> : <p>{state === "failed" ? "本项检查已中断，重新尝试后会重新生成并校验。" : "本项结果将在校验结束后显示。"}</p>}
            </div>
          </details>;
        })}
      </div> : null}
      {session.reports.length ? <div className="writing-reports"><h4>审校记录</h4><p className="writing-report-hint">{status === "completed" ? finalReport ? `本次保存第 ${finalReport.round} 轮稿件。` : "报告对应各轮稿件。"
        : status === "failed" ? "以下为已收到的审校记录，本次生成尚未确认保存。"
        : "每份报告对应当轮稿件；修订中的新稿尚未形成最终结论。"}</p>
        {session.reports.map((report) => <details className="writing-report" key={report.round}>
          <summary><span>第 {report.round} 轮</span><span className={report.passed ? "pass" : "warning"}>{report.rejected ? "已回退" : report.passed ? "已达标" : "需调整"}</span><ChevronDown size={14} aria-hidden /></summary>
          <div className="writing-review-body"><p className={report.passed ? "report-verdict pass" : "report-verdict fail"}>{`${report.passed ? "已达标" : "未达标"}（${reportSummary(report)}）`}</p>
            <Issues issues={[...report.content.issues, ...report.consistency.issues]} />
            {!report.style.skipped ? <StyleDetails style={report.style} showSuggestions={!report.passed} /> : null}
          </div>
        </details>)}
      </div> : null}
    </details> : null}
    {onStart && (!session || status === "abandoned") ? <div className="writing-launch"><p>初稿写完即保存，随后检查文本、剧情逻辑并逐项修复和验收。启用参考文风时会对最终稿评分。</p>
      <div><span><ShieldCheck size={14} aria-hidden />生成 · 保存初稿 · 校审</span><button className="primary" disabled={disabled} onClick={onStart}><PenLine size={15} aria-hidden />{disabled ? disabledReason ?? "其他章节正在生成…" : "生成本章正文"}</button></div>
    </div> : null}
  </section>;
}
