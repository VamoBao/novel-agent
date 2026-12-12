import { useRef, useState } from "react";
import {
  ArrowRight,
  Check,
  CircleAlert,
  CornerDownLeft,
  PenLine,
  RefreshCw,
  Sparkles,
  Undo2,
} from "lucide-react";
import {
  PLOT_DIRECTION_MODE_LABELS,
  plotDirectionSchema,
  type PlotDirectionDraft,
  type PlotDirectionMode,
} from "@novel/shared";
import type { SessionAnswer, SessionRequest } from "../../hooks/session-timeline";
import { PlotFields, issuePath } from "./PlotFields";
import { questionTitle } from "./creation-content";

type PlotRequest = SessionRequest & { ask: Extract<SessionRequest["ask"], { type: "plot-direction" }> };

type ConfirmIntent =
  | { kind: "switchMode"; mode: PlotDirectionMode }
  | { kind: "restore" }
  | { kind: "retry" }
  | { kind: "generate" };

/** 剧情走向表单：手动填写 / 根据描述生成两条路径共用；提交后由大纲读取，后续修改在书库另存新版本。 */
export function PlotDirectionForm({ request, onAnswer, autoFocus = true }: {
  request: PlotRequest;
  onAnswer: (id: number, value: SessionAnswer) => void;
  autoFocus?: boolean;
}) {
  const ask = request.ask;
  const [form, setForm] = useState<PlotDirectionDraft>(() => structuredClone(ask.form));
  const [description, setDescription] = useState(ask.description);
  const [errors, setErrors] = useState<string[]>([]);
  const [attempted, setAttempted] = useState(false);
  const [pending, setPending] = useState<ConfirmIntent | null>(null);
  const submitted = useRef(false);
  const mode = ask.mode;
  const actions = new Set(ask.actions);
  const dirty = JSON.stringify(form) !== JSON.stringify(ask.form) || description !== ask.description;

  const send = (value: SessionAnswer): void => {
    if (submitted.current) return;
    submitted.current = true;
    onAnswer(request.id, value);
  };
  const validate = (): boolean => {
    setAttempted(true);
    const parsed = plotDirectionSchema.safeParse(form);
    if (parsed.success) {
      setErrors([]);
      return true;
    }
    setErrors(parsed.error.issues.map((issue) => `${issuePath(issue.path) || "表单"}：${issue.message}`));
    return false;
  };
  const run = (intent: ConfirmIntent): void => {
    setPending(null);
    if (intent.kind === "switchMode") {
      send({ action: "switchMode", mode: intent.mode });
      return;
    }
    if (intent.kind === "restore" || intent.kind === "retry") {
      send({ action: intent.kind });
      return;
    }
    const trimmed = description.trim();
    if (trimmed.length === 0) return;
    send({ action: "generate", description: trimmed, form });
  };
  const requestIntent = (intent: ConfirmIntent): void => {
    if (dirty) {
      setPending(intent);
      return;
    }
    run(intent);
  };

  const title = questionTitle(ask.prompt);
  return <section className="question workbench-question plot-direction-form">
    <h3 className="prompt" id={`question-${request.id}`}>{title}</h3>
    <p className="creation-input-hint">
      先定下故事从哪里开始、经历哪些转折、最后停在哪里。提交后将用于生成大纲，之后可在书库的剧情走向页编辑。
    </p>
    {ask.notice ? <p className="plot-direction-notice" role="status"><RefreshCw size={14} aria-hidden />{ask.notice}</p> : null}

    <div className="plot-mode-switch" role="group" aria-label="填写方式">
      {(["manual", "generate"] as const).map((item) => <button key={item} type="button"
        className={mode === item ? "selected" : ""} aria-pressed={mode === item}
        disabled={mode === item || !actions.has("switchMode")}
        onClick={() => requestIntent({ kind: "switchMode", mode: item })}>
        {PLOT_DIRECTION_MODE_LABELS[item]}</button>)}
      <span className="creation-muted">当前方式：{PLOT_DIRECTION_MODE_LABELS[mode]}</span>
    </div>

    {pending ? <div className="plot-confirm" role="alert">
      <CircleAlert size={16} aria-hidden />
      <p>{pending.kind === "switchMode"
        ? `切换为「${PLOT_DIRECTION_MODE_LABELS[pending.mode]}」会丢弃当前未暂存的修改，已暂存的内容会保留。`
        : pending.kind === "retry" ? "重试将使用上次请求的内容，丢弃当前未暂存的修改。"
        : pending.kind === "restore" ? "恢复上次 AI 操作前的内容会覆盖当前表单里的修改。"
        : "生成结果将替换当前表单，可恢复生成前的内容。"}</p>
      <div className="row">
        <button type="button" onClick={() => setPending(null)}>取消</button>
        <button type="button" className="primary" onClick={() => run(pending)}>确认</button>
      </div>
    </div> : null}

    {mode === "generate" ? <div className="plot-field">
      <label htmlFor={`plot-description-${request.id}`}>剧情描述<em>用于生成五项内容</em></label>
      <textarea id={`plot-description-${request.id}`} rows={3} value={description}
        placeholder="例如：末班渡船停航前，女儿查出父亲失踪的真相。父亲确实已死，她最后接过船桨。不能让父亲复活。"
        onChange={(event) => setDescription(event.target.value)} />
      <div className="plot-field-actions">
        <span className="creation-muted"><Sparkles size={13} aria-hidden />会结合类型、受众、核心冲突与世界观补齐转折和因果。</span>
        <button type="button" onClick={() => {
          if (description.trim().length === 0) {
            setAttempted(true);
            setErrors(["剧情描述：请先写下想写的剧情走向，再生成。"]);
            return;
          }
          requestIntent({ kind: "generate" });
        }} disabled={!actions.has("generate")}><Sparkles size={15} aria-hidden />生成剧情走向</button>
      </div>
    </div> : null}

    <PlotFields id={request.id} form={form} setForm={setForm} errors={attempted ? errors : []} autoFocus={autoFocus} />

    {attempted && errors.length > 0 ? <div className="plot-error-summary" role="alert">
      <CircleAlert size={16} aria-hidden /><div><strong>还不能提交</strong>
        <ul>{errors.map((text) => <li key={text}>{text}</li>)}</ul></div>
    </div> : null}

    <div className="creation-question-actions plot-direction-actions">
      <span className="creation-muted keyboard-hint"><CornerDownLeft size={13} aria-hidden />提交后将用于生成大纲，之后可在书库的剧情走向页编辑。</span>
      <div className="row">
        {actions.has("restore") && ask.original ? <button type="button" onClick={() => requestIntent({ kind: "restore" })}>
          <Undo2 size={15} aria-hidden />恢复上次 AI 操作前的内容</button> : null}
        {actions.has("retry") ? <button type="button" onClick={() => requestIntent({ kind: "retry" })}>
          <RefreshCw size={15} aria-hidden />重试上次请求</button> : null}
        {actions.has("saveDraft") ? <button type="button" className="ghost" onClick={() => send({ action: "saveDraft", form, description })}>
          <PenLine size={15} aria-hidden />暂存</button> : null}
        {actions.has("polish") ? <button type="button" onClick={() => { if (validate()) send({ action: "polish", form, description }); }}>
          <Sparkles size={15} aria-hidden />AI 润色</button> : null}
        {actions.has("submit") ? <button type="button" className="primary" onClick={() => { if (validate()) send({ action: "submit", form }); }}>
          <Check size={15} aria-hidden />确认提交<ArrowRight size={15} aria-hidden /></button> : null}
      </div>
    </div>
  </section>;
}
