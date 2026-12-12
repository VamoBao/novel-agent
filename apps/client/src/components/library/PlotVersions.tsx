import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { History, Pencil, TriangleAlert } from "lucide-react";
import {
  plotDirectionSchema, samePlot,
  type NovelDetail, type PlotMeta, type PlotSummary, type PlotVersion, type PlotDirectionDraft,
} from "@novel/shared";
import { PlotFields, issuePath } from "../creation/PlotFields";
import { PlotDirectionProfile, PlotHeader } from "./ReadOnlyProfiles";
import "./plot-versions.css";

let leaveGuard: (() => Promise<boolean> | undefined) | undefined;
export function requestPlotEditorLeave() {
  return leaveGuard?.();
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export function PlotNotice({ meta, onRegen }: { meta: PlotMeta; onRegen?: () => void }) {
  const { task, state, source, version, outlineVersion } = meta;
  const finishing = task?.action === "finish";
  const warning = state === "outdated" || state === "unknown";
  if (!warning && !finishing) return null;
  return <section className="plot-notice" role="status">
    <TriangleAlert size={17} aria-hidden />
    <div>
      {state === "outdated" && <p>{source?.origin === "baseline"
        ? "剧情走向已在升级后修改。"
        : `当前大纲第 ${outlineVersion} 版依据剧情走向第 ${source?.plotVersion} 版生成。`}
        剧情走向已更新至第 {version} 版，内容可能不匹配。</p>}
      {state === "unknown" && <p>无法确认当前大纲采用了第 {version} 版剧情，内容可能不匹配。</p>}
      {finishing && <p>新大纲已入库，相关资料尚未处理完。请先继续完成上次任务。</p>}
      {onRegen && <button type="button" onClick={onRegen}>
        {finishing ? "继续完成" : `按第 ${version} 版剧情重新生成大纲`}
      </button>}
    </div>
  </section>;
}

type Props = {
  detail: NovelDetail;
  meta: PlotMeta;
  onRefresh: (novelId: string, saved?: PlotVersion) => Promise<boolean>;
  onRegen?: () => void;
};

function PlotHistory({ novelId, meta }: { novelId: string; meta: PlotMeta }) {
  const [rows, setRows] = useState<PlotSummary[]>();
  const [version, select] = useState<number>();
  const [preview, setPreview] = useState<PlotVersion>();
  const [error, setError] = useState("");
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    setError("");
    const request = version === undefined
      ? window.agent.plotHistory(novelId).then(list => { if (active) setRows(list); })
      : window.agent.plotVersion(novelId, version).then(row => { if (active) setPreview(row); });
    void request.catch(reason => { if (active) setError(message(reason)); });
    return () => { active = false; };
  }, [novelId, version, attempt]);
  return <>
    <section className="viewcard plot-history" aria-label="版本历史">
      <h3>版本历史</h3>
      {error && <p role="alert">{error} <button onClick={() => retry(attempt + 1)}>重试</button></p>}
      {!error && (!rows || (version && preview?.version !== version)) && <p role="status">正在读取版本…</p>}
      {rows?.map(row => <button key={row.version} aria-pressed={row.version === version}
        onClick={() => { setPreview(undefined); select(row.version); retry(attempt + 1); }}>
        <strong>第 {row.version} 版</strong>
        <span>{new Date(row.createdAt).toLocaleString("zh-CN", { hour12: false })}</span>
        {row.version === meta.version && <span>当前版</span>}
        {row.version === meta.source?.plotVersion && <span>{meta.source.origin === "baseline" ? "升级基线" : "当前大纲采用"}</span>}
      </button>)}
    </section>
    {preview && preview.version === version && <>
      <p role="status">正在查看{version === meta.version ? "当前" : "历史"}第 {version} 版 · 只读</p>
      <PlotDirectionProfile direction={preview.direction} />
    </>}
  </>;
}

function PlotEditor({ detail, meta, onRefresh, onDone }: Props & { onDone: (note?: string) => void }) {
  const id = detail.novel.id;
  const [base, setBase] = useState({ meta, direction: detail.plotDirection! });
  const [form, setForm] = useState<PlotDirectionDraft>(() => structuredClone(base.direction));
  const [prompt, setPrompt] = useState<"leave" | "save">();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const locked = useRef(false);
  const leave = useRef<((ok: boolean) => void) | undefined>(undefined);
  const modal = useRef<HTMLDialogElement>(null);
  const parsed = plotDirectionSchema.safeParse(form);
  const errors = parsed.success ? [] : parsed.error.issues.map(issue => issuePath(issue.path) + " · " + issue.message);
  const dirty = !parsed.success || !samePlot(parsed.data, base.direction);
  const conflict = base.meta.version !== meta.version || base.meta.outlineVersion !== meta.outlineVersion;
  const canSave = dirty && parsed.success && !conflict && !busy;
  const settle = (ok: boolean) => {
    leave.current?.(ok);
    leave.current = undefined;
    setPrompt(undefined);
  };
  useLayoutEffect(() => {
    leaveGuard = () => {
      if (locked.current || prompt || leave.current) return Promise.resolve(false);
      if (!dirty) { onDone(); return; }
      return new Promise(resolve => { leave.current = resolve; setPrompt("leave"); });
    };
    return () => { leaveGuard = undefined; };
  });
  useLayoutEffect(() => {
    const dialog = modal.current;
    if (!dialog || !prompt) return;
    dialog.showModal();
    dialog.querySelector("button")?.focus();
    return () => dialog.close();
  }, [prompt]);
  const save = async () => {
    if (!canSave || locked.current || !parsed.success || prompt !== "save") return;
    locked.current = true;
    setBusy(true);
    setError("");
    const baseVersion = base.meta.version;
    try {
      let saved: PlotVersion;
      let recovered = false;
      try {
        const result = await window.agent.savePlotDirection({
          novelId: id, baseVersion, expectedOutlineVersion: base.meta.outlineVersion,
          direction: parsed.data, acknowledged: true,
        });
        saved = result.saved;
      } catch (reason) {
        // 回执有可能在提交后丢失。只读回预期的下一版，绝不自动重发。
        const next = await window.agent.plotVersion(id, baseVersion + 1).catch(() => null);
        if (!next || !samePlot(next.direction, parsed.data)) {
          const refreshed = await onRefresh(id);
          setError((refreshed ? "未确认保存成功。" : "保存结果未知，请先刷新核对。") + "输入已保留。" + message(reason));
          settle(false);
          return;
        }
        saved = next;
        recovered = true;
      }
      const refreshed = await onRefresh(id, saved);
      settle(refreshed);
      onDone(refreshed ? (recovered ? `已核实第 ${saved.version} 版与本次内容一致。` : `已保存第 ${saved.version} 版。`)
        : "已保存，刷新失败。请重试读取最新版本。");
    } finally {
      setBusy(false);
      locked.current = false;
    }
  };
  return <section className="viewcard plot-direction-form plot-editor">
    <h3>编辑剧情走向 · 基于第 {base.meta.version} 版</h3>
    {conflict && <div className="plot-conflict" role="alert">
      剧情或大纲已变更。请核对最新内容后，再决定是否将手稿保存为新版本。
      <details><summary>查看最新剧情第 {meta.version} 版</summary>
        <PlotDirectionProfile direction={detail.plotDirection!} />
      </details>
      <button onClick={() => { setBase({ meta, direction: detail.plotDirection! }); setError(""); }}>
        已核对，保留手稿并基于最新版继续
      </button>
    </div>}
    <PlotFields form={form} id={id} setForm={setForm} errors={errors} autoFocus />
    {error && <p role="alert">{error} <button onClick={() => void onRefresh(id)}>刷新版本</button></p>}
    <div className="plot-actions">
      <button onClick={() => dirty ? setPrompt("leave") : onDone()}>取消编辑</button>
      <button className="primary" disabled={!canSave} onClick={() => setPrompt("save")}>保存新版本</button>
    </div>
    {prompt && <dialog ref={modal} className="dialog plot-modal" aria-labelledby="plot-dialog-title"
      onCancel={event => { event.preventDefault(); if (!busy) settle(false); }}>
      <h3 id="plot-dialog-title">{prompt === "leave" ? "有尚未保存的剧情修改" : "保存剧情走向新版本"}</h3>
      {prompt === "save" ? <>
        <p>《{detail.novel.name || "未命名小说"}》的剧情将从第 {base.meta.version} 版更新为第 {base.meta.version + 1} 版。</p>
        <p>{meta.outlineVersion === null ? "尚无当前大纲。若首次生成已采用先前版本，大纲可能与本次修改不匹配。"
          : `当前大纲第 ${meta.outlineVersion} 版可能与新剧情不匹配。现有大纲、章节和正文将保持原样，你可以稍后按新剧情重新生成大纲。`}</p>
        {meta.task?.kind === "regen-outline" && meta.task.action !== "finish" && <p>上次任务的旧剧情提案不能再用于换版。</p>}
      </> : <p>离开前可以保存新版本，放弃修改将丢失本次未保存的内容。</p>}
      <div className="dialog-actions">
        <button disabled={busy} onClick={() => settle(false)}>继续编辑</button>
        {prompt === "leave" && <button onClick={() => { settle(true); onDone(); }}>放弃修改</button>}
        <button className="primary" disabled={!canSave} onClick={() => prompt === "save" ? void save() : setPrompt("save")}>
          {busy ? "正在保存…" : prompt === "leave" ? "保存新版本" : "我已了解，保存新版本"}
        </button>
      </div>
    </dialog>}
  </section>;
}

export function PlotVersions(props: Props) {
  const { detail, meta, onRegen } = props;
  const [mode, setMode] = useState<"read" | "history" | "edit">("read");
  const [note, setNote] = useState("");
  if (mode === "edit") return <PlotEditor {...props} onDone={text => { setMode("read"); setNote(text ?? ""); }} />;
  return <>
    <PlotHeader direction={detail.plotDirection!} meta={<>当前第 {meta.version} 版 · {new Date(meta.createdAt).toLocaleString("zh-CN", { hour12: false })}
      {meta.state === "current" && ` · 大纲第 ${meta.outlineVersion} 版采用此版本`}
      {meta.state === "baseline" && " · 升级时的剧情为第 1 版"}
      {meta.state === "noOutline" && " · 尚未生成大纲"}
    </>}>
      <div className="plot-actions">
        {mode === "history" ? <button onClick={() => setMode("read")}>返回当前版</button> : <>
          <button onClick={() => setMode("history")}><History size={15} aria-hidden />版本历史</button>
          <button className="primary" onClick={() => { setNote(""); setMode("edit"); }}><Pencil size={15} aria-hidden />编辑</button>
        </>}
      </div>
    </PlotHeader>
    {note && <p role="status">{note} {note.includes("刷新失败") && <button onClick={async () => {
      if (await props.onRefresh(detail.novel.id)) setNote("");
    }}>重试读取</button>}</p>}
    <PlotNotice meta={meta} onRegen={onRegen} />
    {mode === "history" ? <PlotHistory novelId={detail.novel.id} meta={meta} key={meta.version} />
      : <PlotDirectionProfile direction={detail.plotDirection!} contentOnly />}
  </>;
}
