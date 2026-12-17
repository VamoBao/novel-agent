import { BookOpen, Check, CircleAlert, MessageSquare, Sparkles, UserRound } from "lucide-react";
import { PLOT_DIRECTION_MODE_LABELS, type PlotDirectionAnswer } from "@novel/shared";
import type { SessionAnswer, SessionRequest, TimelineEntry } from "../../hooks/session-timeline";
import { QuestionCard } from "../QuestionCard";
import { ViewCard } from "../ViewCard";
import { ActivityCard } from "./ActivityCard";
import { CREATION_STEPS, creationNotice, creationStep, questionTitle } from "./creation-content";

/** 剧情走向动作的只读摘要（历史回答卡与协议对象答案的可读呈现） */
function describeAnswer(value: SessionAnswer): string | string[] {
  if (typeof value === "object" && value !== null && !Array.isArray(value) && "action" in value) {
    const answer = value as PlotDirectionAnswer;
    switch (answer.action) {
      case "saveDraft":
        return `请求暂存（关键帧 ${answer.form.keyFrames.length} 项）`;
      case "switchMode":
        return `切换方式：${PLOT_DIRECTION_MODE_LABELS[answer.mode]}`;
      case "restore":
        return "恢复上次 AI 操作前的内容";
      case "retry":
        return "重试上次请求";
      case "generate":
        return `根据描述生成：${answer.description}`;
      case "polish":
        return `AI 润色（${answer.form.keyFrames.length} 个关键帧，${answer.form.constraints.length} 条约束）`;
      case "submit":
        return `已提交剧情走向（${answer.form.keyFrames.length} 个关键帧，${answer.form.constraints.length} 条约束）`;
    }
  }
  if (typeof value === "boolean") return value ? "确认，继续下一步" : "我想调整一下";
  if (value === "") return "暂时跳过";
  if (typeof value === "number") return String(value);
  return value;
}

function AnswerCard({ entry }: { entry: Extract<TimelineEntry, { kind: "request" }> }) {
  const answer = describeAnswer(entry.answer ?? "");
  return <section className="creation-card answer-card" data-delivery={entry.deliveryError ? "failed" : "answered"}>
    <div className="creation-card-heading"><span className="creation-avatar user"><UserRound size={17} aria-hidden /></span>
      <span className="creation-card-label">你的回答</span><span className="creation-card-meta">{entry.deliveryError ? "发送失败" : "已提交"}</span></div>
    <h3>{questionTitle(entry.request.ask.prompt)}</h3>
    {entry.request.ask.type === "confirm" && entry.request.ask.view ? <ViewCard view={entry.request.ask.view} /> : null}
    {Array.isArray(answer) ? <div className="answer-tags">{answer.map((item) => <span key={item}>{item}</span>)}</div>
      : <p className="answer-content">{answer}</p>}
    {entry.deliveryError ? <p className="creation-input-error">{entry.deliveryError}</p> : null}
  </section>;
}

/** 两个工作台共用事件卡片；页面只负责资料、导航与会话状态。 */
export function SessionTimeline({ timeline, requests, currentRequest, onAnswer, autoFocus, showStages = true, resultLabel = "创作成果", onPreviewOpen }: {
  timeline: TimelineEntry[];
  requests: SessionRequest[];
  currentRequest?: SessionRequest;
  onAnswer: (id: number, value: SessionAnswer) => void;
  autoFocus: boolean;
  showStages?: boolean;
  resultLabel?: string;
  onPreviewOpen?: () => void;
}) {
  const answer = onAnswer;
  const activities = new Map(timeline.flatMap((entry) => entry.kind === "activity" ? [[entry.activity.id, entry.activity] as const] : []));
  const waitingIds = new Set(requests.flatMap((request) => {
    if (!request.activityId) return [];
    const parentId = activities.get(request.activityId)?.parentId;
    return parentId ? [request.activityId, parentId] : [request.activityId];
  }));
  const renderEntry = (entry: TimelineEntry) => {
    switch (entry.kind) {
      case "stage": {
        if (!showStages) return null;
        const step = creationStep(entry.stage);
        return <section className="creation-card creation-stage-card" data-stage-anchor={entry.stage}>
          <div className="creation-stage-heading">
            <div><span className="creation-eyebrow">{entry.stage === "chapter" ? "继续规划" : `步骤 ${String(CREATION_STEPS.findIndex((item) => item.stage === entry.stage) + 1).padStart(2, "0")}`}</span>
              <h2>{step.label}</h2><p>{step.description}</p></div><BookOpen size={26} aria-hidden />
          </div>
          {entry.savedViews?.length ? <details className="creation-stage-preview" onToggle={(event) => {
            if (event.currentTarget.open) onPreviewOpen?.();
          }}>
            <summary aria-label={`查看已保存的${step.label}`}>已保存内容</summary>
            {entry.savedViews.map((view, index) => <ViewCard key={index} view={view} />)}
          </details> : null}
        </section>;
      }
      case "notify": {
        const text = creationNotice(entry.text);
        if (!text) return null;
        const warning = /警告|跳过|⚠|失败|尚无|未匹配/u.test(entry.text);
        return <section className="creation-card creation-notice" data-tone={entry.tone ?? (warning ? "warning" : "info")}>
          {warning || entry.tone ? <CircleAlert size={16} aria-hidden /> : <Sparkles size={16} aria-hidden />}<p>{text}</p></section>;
      }
      case "view": return <section className="creation-card creation-result-card">
        <div className="creation-card-heading"><span className="creation-avatar result"><BookOpen size={17} aria-hidden /></span>
          <span className="creation-card-label">{resultLabel}</span><span className="creation-card-meta"><Check size={13} aria-hidden />已整理</span></div>
        <ViewCard view={entry.view} /></section>;
      case "activity": {
        const parent = entry.activity.parentId ? activities.get(entry.activity.parentId) : undefined;
        return <ActivityCard activity={entry.activity} waiting={waitingIds.has(entry.activity.id)}
          parentName={parent?.name} />;
      }
      case "request": {
        if (entry.answer !== undefined) return <AnswerCard entry={entry} />;
        const active = entry.request.id === currentRequest?.id && !entry.interrupted;
        return <section className={`creation-card creation-input-card ${active ? "is-current" : "is-queued"}`}>
          <div className="creation-card-heading"><span className="creation-avatar input"><MessageSquare size={17} aria-hidden /></span>
            <span className="creation-card-label">{entry.interrupted ? "输入已中断" : active ? "轮到你了" : "接下来的问题"}</span>
            <span className="creation-card-meta">{active ? "等待输入" : entry.interrupted ? "继续流程后重新开始" : "等待前一项回答"}</span></div>
          {active ? <QuestionCard key={entry.request.id} request={entry.request} appearance="workbench" autoFocus={autoFocus} onAnswer={answer} />
            : <p>{questionTitle(entry.request.ask.prompt)}</p>}
        </section>;
      }
    }
  };

  return timeline.map((entry) => entry.kind === "stage" && !showStages ? null
    : <div className="creation-entry" data-entry-key={entry.key} key={entry.key}>{renderEntry(entry)}</div>);
}
