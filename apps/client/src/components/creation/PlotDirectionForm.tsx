import { useRef, useState } from "react";
import {
  ArrowDown,
  ArrowRight,
  ArrowUp,
  Check,
  CircleAlert,
  CornerDownLeft,
  PenLine,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
  Undo2,
} from "lucide-react";
import {
  PLOT_DIRECTION_CONSTRAINT_KIND_LABELS,
  PLOT_DIRECTION_MODE_LABELS,
  plotDirectionSchema,
  type PlotDirectionConstraintKind,
  type PlotDirectionDraft,
  type PlotDirectionMode,
} from "@novel/shared";
import type { SessionAnswer, SessionRequest } from "../../hooks/session-timeline";
import { questionTitle } from "./creation-content";

type PlotRequest = SessionRequest & { ask: Extract<SessionRequest["ask"], { type: "plot-direction" }> };

type ConfirmIntent =
  | { kind: "switchMode"; mode: PlotDirectionMode }
  | { kind: "restore" }
  | { kind: "retry" }
  | { kind: "generate" };

const FIELD_LABELS: Record<string, string> = {
  opening: "起始",
  trajectory: "整体走向",
  ending: "结局",
  keyFrames: "关键帧",
  constraints: "约束限制",
  text: "内容",
  kind: "方向",
};

function issuePath(path: readonly PropertyKey[]): string {
  return path
    .map((segment) =>
      typeof segment === "number" ? `第 ${segment + 1} 项` : FIELD_LABELS[String(segment)] ?? String(segment),
    )
    .join(" ");
}

/** 剧情走向表单：手动填写 / 根据描述生成两条路径共用；提交后只读并由大纲读取。 */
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
  const fieldErrors = (field: string): string[] => errors.filter((text) => text.startsWith(`${FIELD_LABELS[field]} `) || text.startsWith(`${FIELD_LABELS[field]}：`));
  const hasFieldErrors = (field: string): boolean => attempted && fieldErrors(field).length > 0;

  const update = (patch: Partial<PlotDirectionDraft>): void => {
    setForm((current) => ({ ...current, ...patch }));
  };
  const setFrame = (index: number, text: string): void => {
    setForm((current) => ({
      ...current,
      keyFrames: current.keyFrames.map((frame, i) => (i === index ? text : frame)),
    }));
  };
  const moveItem = (field: "keyFrames" | "constraints", index: number, delta: -1 | 1): void => {
    setForm((current) => {
      const target = index + delta;
      if (target < 0 || target >= current[field].length) return current;
      const items = [...current[field]];
      [items[index], items[target]] = [items[target]!, items[index]!];
      return { ...current, [field]: items };
    });
  };
  const setConstraint = (index: number, patch: Partial<{ kind: PlotDirectionConstraintKind; text: string }>): void => {
    setForm((current) => ({
      ...current,
      constraints: current.constraints.map((item, i) => (i === index ? { ...item, ...patch } : item)),
    }));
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
      先定下故事从哪里开始、经历哪些转折、最后停在哪里。提交后只能查看，生成和重新生成大纲都会使用这份剧情走向。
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

    <div className={`plot-field${hasFieldErrors("opening") ? " invalid" : ""}`}>
      <label htmlFor={`plot-opening-${request.id}`}>起始<em>必填 · 故事开头的状态或事件</em></label>
      <textarea id={`plot-opening-${request.id}`} rows={3} autoFocus={autoFocus} value={form.opening}
        onChange={(event) => update({ opening: event.target.value })} />
      {hasFieldErrors("opening") ? <p className="creation-input-error">{fieldErrors("opening").join("；")}</p> : null}
    </div>

    <div className={`plot-field${hasFieldErrors("trajectory") ? " invalid" : ""}`}>
      <label htmlFor={`plot-trajectory-${request.id}`}>整体走向<em>必填 · 全书主线、推进顺序与因果</em></label>
      <textarea id={`plot-trajectory-${request.id}`} rows={4} value={form.trajectory}
        onChange={(event) => update({ trajectory: event.target.value })} />
      {hasFieldErrors("trajectory") ? <p className="creation-input-error">{fieldErrors("trajectory").join("；")}</p> : null}
    </div>

    <div className={`plot-field${hasFieldErrors("ending") ? " invalid" : ""}`}>
      <label htmlFor={`plot-ending-${request.id}`}>结局<em>必填 · 收尾状态，可明确写开放式结局</em></label>
      <textarea id={`plot-ending-${request.id}`} rows={3} value={form.ending}
        onChange={(event) => update({ ending: event.target.value })} />
      {hasFieldErrors("ending") ? <p className="creation-input-error">{fieldErrors("ending").join("；")}</p> : null}
    </div>

    <section className={`plot-section${hasFieldErrors("keyFrames") ? " invalid" : ""}`} aria-label="关键帧">
      <div className="plot-section-heading">
        <div><strong>关键帧</strong><span>按故事顺序排列，至少一项；一个关键帧可以跨多幕。</span></div>
        <button type="button" className="ghost" onClick={() => update({ keyFrames: [...form.keyFrames, ""] })}>
          <Plus size={15} aria-hidden />添加关键帧</button>
      </div>
      {form.keyFrames.length === 0 ? <p className="plot-empty-warning" role="alert">
        <CircleAlert size={15} aria-hidden />还没有关键帧，请至少添加一项后再提交或润色。
      </p> : null}
      <ol className="plot-frame-list">
        {form.keyFrames.map((frame, index) => <li key={index} className="plot-frame-row">
          <span className="plot-frame-index" aria-hidden>{String(index + 1).padStart(2, "0")}</span>
          <textarea aria-label={`关键帧 ${index + 1}`} rows={2} value={frame}
            placeholder="重大转折、揭露或事件"
            onChange={(event) => setFrame(index, event.target.value)} />
          <div className="plot-row-actions">
            <button type="button" className="icon-btn" title="上移" aria-label={`上移关键帧 ${index + 1}`}
              disabled={index === 0} onClick={() => moveItem("keyFrames", index, -1)}><ArrowUp className="ic-btn" aria-hidden /></button>
            <button type="button" className="icon-btn" title="下移" aria-label={`下移关键帧 ${index + 1}`}
              disabled={index === form.keyFrames.length - 1} onClick={() => moveItem("keyFrames", index, 1)}><ArrowDown className="ic-btn" aria-hidden /></button>
            <button type="button" className="icon-btn" title="删除" aria-label={`删除关键帧 ${index + 1}`}
              onClick={() => update({ keyFrames: form.keyFrames.filter((_, i) => i !== index) })}><Trash2 className="ic-btn" aria-hidden /></button>
          </div>
        </li>)}
      </ol>
      {hasFieldErrors("keyFrames") ? <p className="creation-input-error">{fieldErrors("keyFrames").join("；")}</p> : null}
    </section>

    <section className={`plot-section${hasFieldErrors("constraints") ? " invalid" : ""}`} aria-label="约束限制">
      <div className="plot-section-heading">
        <div><strong>约束限制</strong><span>可留空。必须出现的情节要落实；绝对不能出现的情节不得安排。</span></div>
        <button type="button" className="ghost"
          onClick={() => update({ constraints: [...form.constraints, { kind: "must", text: "" }] })}>
          <Plus size={15} aria-hidden />添加约束</button>
      </div>
      {form.constraints.length === 0 ? <p className="plot-empty-ok">未设置约束</p> : null}
      <ul className="plot-constraint-list">
        {form.constraints.map((item, index) => <li key={index} className="plot-constraint-row">
          <select aria-label={`约束 ${index + 1} 方向`} value={item.kind}
            onChange={(event) => setConstraint(index, { kind: event.target.value as PlotDirectionConstraintKind })}>
            <option value="must">{PLOT_DIRECTION_CONSTRAINT_KIND_LABELS.must}</option>
            <option value="must_not">{PLOT_DIRECTION_CONSTRAINT_KIND_LABELS.must_not}</option>
          </select>
          <input aria-label={`约束 ${index + 1} 内容`} value={item.text} placeholder="例如：父亲复活"
            onChange={(event) => setConstraint(index, { text: event.target.value })} />
          <div className="plot-row-actions">
            <button type="button" className="icon-btn" title="上移" aria-label={`上移约束 ${index + 1}`}
              disabled={index === 0} onClick={() => moveItem("constraints", index, -1)}><ArrowUp className="ic-btn" aria-hidden /></button>
            <button type="button" className="icon-btn" title="下移" aria-label={`下移约束 ${index + 1}`}
              disabled={index === form.constraints.length - 1} onClick={() => moveItem("constraints", index, 1)}><ArrowDown className="ic-btn" aria-hidden /></button>
            <button type="button" className="icon-btn" title="删除" aria-label={`删除约束 ${index + 1}`}
              onClick={() => update({ constraints: form.constraints.filter((_, i) => i !== index) })}>
              <Trash2 className="ic-btn" aria-hidden /></button>
          </div>
        </li>)}
      </ul>
      {hasFieldErrors("constraints") ? <p className="creation-input-error">{fieldErrors("constraints").join("；")}</p> : null}
    </section>

    {attempted && errors.length > 0 ? <div className="plot-error-summary" role="alert">
      <CircleAlert size={16} aria-hidden /><div><strong>还不能提交</strong>
        <ul>{errors.map((text) => <li key={text}>{text}</li>)}</ul></div>
    </div> : null}

    <div className="creation-question-actions plot-direction-actions">
      <span className="creation-muted keyboard-hint"><CornerDownLeft size={13} aria-hidden />提交后只能查看，生成与重生成大纲都会使用这份剧情走向</span>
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
