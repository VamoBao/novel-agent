import { useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { ArrowDown, ArrowUp, CircleAlert, Plus, Trash2 } from "lucide-react";
import { PLOT_DIRECTION_CONSTRAINT_KIND_LABELS, type PlotDirectionConstraintKind, type PlotDirectionDraft } from "@novel/shared";

const FIELD_LABELS: Record<string, string> = {
  opening: "起始",
  trajectory: "整体走向",
  ending: "结局",
  keyFrames: "关键帧",
  constraints: "约束限制",
  text: "内容",
  kind: "方向",
};

export function issuePath(path: readonly PropertyKey[]): string {
  return path
    .map((segment) =>
      typeof segment === "number" ? `第 ${segment + 1} 项` : FIELD_LABELS[String(segment)] ?? String(segment),
    )
    .join(" ");
}


export function PlotFields({ form, setForm, errors, autoFocus, id }: {
  form: PlotDirectionDraft;
  setForm: Dispatch<SetStateAction<PlotDirectionDraft>>;
  errors: string[];
  autoFocus?: boolean;
  id: string | number;
}) {
  const [keys, setKeys] = useState(() => ({
    keyFrames: form.keyFrames.map((_, i) => i), constraints: form.constraints.map((_, i) => i),
  }));
  const nextKey = useRef(Math.max(keys.keyFrames.length, keys.constraints.length));
  const focus = useRef<string | null>(null);
  const fields = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (focus.current) fields.current?.querySelector<HTMLElement>(focus.current)?.focus();
    focus.current = null;
  }, [keys]);
  function changeRows(field: "keyFrames" | "constraints", index?: number) {
    const list = keys[field];
    const next = index === undefined ? [...list, nextKey.current++] : list.filter((_, i) => i !== index);
    const target = next[Math.min(index ?? list.length, next.length - 1)];
    focus.current = target === undefined ? '[data-add="' + field + '"]' :
      '[data-row="' + field + target + '"] ' + (field === "keyFrames" ? "textarea" : "input");
    setKeys({ ...keys, [field]: next });
    if (field === "keyFrames") update({ keyFrames: index === undefined
      ? [...form.keyFrames, ""] : form.keyFrames.filter((_, i) => i !== index) });
    else update({ constraints: index === undefined
      ? [...form.constraints, { kind: "must", text: "" }] : form.constraints.filter((_, i) => i !== index) });
  }
  const fieldErrors = (field: string): string[] => errors.filter((text) => text.startsWith(`${FIELD_LABELS[field]} `) || text.startsWith(`${FIELD_LABELS[field]}：`));
  const hasFieldErrors = (field: string): boolean => fieldErrors(field).length > 0;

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
    const order = [...keys[field]];
    const to = index + delta;
    [order[index], order[to]] = [order[to]!, order[index]!];
    setKeys({ ...keys, [field]: order });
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


  return <div ref={fields}>
    <div className={`plot-field${hasFieldErrors("opening") ? " invalid" : ""}`}>
      <label htmlFor={`plot-opening-${id}`}>起始<em>必填 · 故事开头的状态或事件</em></label>
      <textarea id={`plot-opening-${id}`} rows={3} autoFocus={autoFocus} value={form.opening}
        onChange={(event) => update({ opening: event.target.value })} />
      {hasFieldErrors("opening") ? <p className="creation-input-error">{fieldErrors("opening").join("；")}</p> : null}
    </div>

    <div className={`plot-field${hasFieldErrors("trajectory") ? " invalid" : ""}`}>
      <label htmlFor={`plot-trajectory-${id}`}>整体走向<em>必填 · 全书主线、推进顺序与因果</em></label>
      <textarea id={`plot-trajectory-${id}`} rows={4} value={form.trajectory}
        onChange={(event) => update({ trajectory: event.target.value })} />
      {hasFieldErrors("trajectory") ? <p className="creation-input-error">{fieldErrors("trajectory").join("；")}</p> : null}
    </div>

    <div className={`plot-field${hasFieldErrors("ending") ? " invalid" : ""}`}>
      <label htmlFor={`plot-ending-${id}`}>结局<em>必填 · 收尾状态，可明确写开放式结局</em></label>
      <textarea id={`plot-ending-${id}`} rows={3} value={form.ending}
        onChange={(event) => update({ ending: event.target.value })} />
      {hasFieldErrors("ending") ? <p className="creation-input-error">{fieldErrors("ending").join("；")}</p> : null}
    </div>

    <section className={`plot-section${hasFieldErrors("keyFrames") ? " invalid" : ""}`} aria-label="关键帧">
      <div className="plot-section-heading">
        <div><strong>关键帧</strong><span>按故事顺序排列，至少一项；一个关键帧可以跨多幕。</span></div>
        <button type="button" className="ghost" data-add="keyFrames" onClick={() => changeRows("keyFrames")}>
          <Plus size={15} aria-hidden />添加关键帧</button>
      </div>
      {form.keyFrames.length === 0 ? <p className="plot-empty-warning" role="alert">
        <CircleAlert size={15} aria-hidden />还没有关键帧，请至少添加一项后再保存。
      </p> : null}
      <ol className="plot-frame-list">
        {form.keyFrames.map((frame, index) => <li key={keys.keyFrames[index]} data-row={"keyFrames" + keys.keyFrames[index]} className="plot-frame-row">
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
              onClick={() => changeRows("keyFrames", index)}><Trash2 className="ic-btn" aria-hidden /></button>
          </div>
        </li>)}
      </ol>
      {hasFieldErrors("keyFrames") ? <p className="creation-input-error">{fieldErrors("keyFrames").join("；")}</p> : null}
    </section>

    <section className={`plot-section${hasFieldErrors("constraints") ? " invalid" : ""}`} aria-label="约束限制">
      <div className="plot-section-heading">
        <div><strong>约束限制</strong><span>可留空。必须出现的情节要落实；绝对不能出现的情节不得安排。</span></div>
        <button type="button" className="ghost"
          data-add="constraints" onClick={() => changeRows("constraints")}>
          <Plus size={15} aria-hidden />添加约束</button>
      </div>
      {form.constraints.length === 0 ? <p className="plot-empty-ok">未设置约束</p> : null}
      <ul className="plot-constraint-list">
        {form.constraints.map((item, index) => <li key={keys.constraints[index]} data-row={"constraints" + keys.constraints[index]} className="plot-constraint-row">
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
              onClick={() => changeRows("constraints", index)}>
              <Trash2 className="ic-btn" aria-hidden /></button>
          </div>
        </li>)}
      </ul>
      {hasFieldErrors("constraints") ? <p className="creation-input-error">{fieldErrors("constraints").join("；")}</p> : null}
    </section>


  </div>;
}
