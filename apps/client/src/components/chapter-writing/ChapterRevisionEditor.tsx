import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { countDocumentWords, DEFAULT_AUTOSAVE_INTERVAL_MINUTES, type DocumentEntry } from "@novel/shared";
import { isSaveShortcut, saveErrorMessage } from "./edit-drafts";

type LeaveGuard = () => Promise<boolean>;
let editorGuard: LeaveGuard | undefined;

export function requestChapterEditorLeave(): Promise<boolean> | undefined {
  return editorGuard?.();
}

interface Props {
  novelId: string;
  document: DocumentEntry;
  onSaved: () => void;
  onFinished: () => void;
}

export function ChapterRevisionEditor({ novelId, document, onSaved, onFinished }: Props) {
  const source = document.content ?? "";
  const [sessionId, setSessionId] = useState<string>(() => crypto.randomUUID());
  const [text, setText] = useState(source);
  const [fixedIds, setFixedIds] = useState<string[]>([]);
  const [stagedText, setStagedText] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [interval, setIntervalMinutes] = useState(DEFAULT_AUTOSAVE_INTERVAL_MINUTES);
  const [leavePrompt, setLeavePrompt] = useState(false);
  const leaveDecision = useRef<((allowed: boolean) => void) | null>(null);
  const staged = useRef<{ text: string; id: string } | null>(null);
  const pending = useRef<Promise<string> | null>(null);
  const actionBusy = useRef(false);
  const composing = useRef(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const continueButton = useRef<HTMLButtonElement>(null);
  const actions = useRef({ stage: () => {}, guard: async () => true });

  const changed = text !== source || fixedIds.length > 0 || stagedText !== undefined;
  const needsStage = text !== (stagedText ?? source);
  const status = busy ? "处理中…" : needsStage ? "有尚未暂存的修改" :
    changed ? "有待提交的修订" : "当前正文";
  const identity = { novelId, baseId: document.id, sessionId };

  function stage(content: string): Promise<string> {
    const bridge = window.agent.editDocumentRevision;
    if (!bridge) return Promise.reject(new Error("当前宿主不支持修订"));
    if (pending.current) return pending.current.then(() => stage(content));
    if (staged.current?.text === content) return Promise.resolve(staged.current.id);
    const request = bridge({ ...identity, action: "stage", text: content }).then(result => {
      if (!result) throw new Error("暂存未返回版本");
      staged.current = { text: content, id: result.id };
      setStagedText(content);
      return result.id;
    }).finally(() => { pending.current = null; });
    pending.current = request;
    return request;
  }

  function stageNow() {
    if (composing.current || actionBusy.current || !needsStage || !text.trim()) return;
    actionBusy.current = true;
    setBusy(true);
    setError(undefined);
    void stage(text).catch(reason => setError(saveErrorMessage(reason))).finally(() => {
      actionBusy.current = false;
      setBusy(false);
    });
  }

  async function settle(kind: "commit" | "discard"): Promise<boolean> {
    const bridge = window.agent.editDocumentRevision;
    if (!bridge || (actionBusy.current && !pending.current)) return false;
    actionBusy.current = true;
    setBusy(true);
    setError(undefined);
    try {
      if (kind === "commit" && (text !== source || fixedIds.length > 0)) {
        const revisionId = await stage(text);
        await bridge({ ...identity, action: "commit", revisionId, fixedIds });
      } else {
        await pending.current?.catch(() => undefined);
        await bridge({ ...identity, action: "discard" });
      }
      return true;
    } catch (reason) {
      setError(saveErrorMessage(reason));
      return false;
    } finally {
      actionBusy.current = false;
      setBusy(false);
    }
  }

  async function recover() {
    const previous = document.stagedSessionId;
    const bridge = window.agent.editDocumentRevision;
    if (!previous || !bridge || actionBusy.current) return;
    actionBusy.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const result = await bridge({ ...identity, action: "recover", sessionId: previous });
      if (!result?.text) throw new Error("暂存文件已不存在");
      setSessionId(previous);
      staged.current = { text: result.text, id: result.id };
      setStagedText(result.text);
      setText(result.text);
    } catch (reason) {
      setError(saveErrorMessage(reason));
    } finally {
      actionBusy.current = false;
      setBusy(false);
    }
  }

  function answer(allowed: boolean) {
    setLeavePrompt(false);
    const resolve = leaveDecision.current;
    leaveDecision.current = null;
    resolve?.(allowed);
    if (!allowed) textarea.current?.focus();
  }

  actions.current = {
    stage: stageNow,
    guard: async () => {
      if (leaveDecision.current) return false;
      if (!changed && !pending.current) return true;
      setLeavePrompt(true);
      return new Promise<boolean>(resolve => { leaveDecision.current = resolve; });
    },
  };

  useEffect(() => {
    let live = true;
    void window.agent.getSettings().then(snapshot => {
      if (live) setIntervalMinutes(snapshot.settings.autosaveIntervalMinutes);
    }).catch(() => undefined);
    const guard = () => actions.current.guard();
    editorGuard = guard;
    const keyDown = (event: KeyboardEvent) => {
      if (isSaveShortcut(event)) {
        event.preventDefault();
        actions.current.stage();
      }
    };
    window.addEventListener("keydown", keyDown);
    return () => {
      live = false;
      if (editorGuard === guard) editorGuard = undefined;
      leaveDecision.current?.(false);
      window.removeEventListener("keydown", keyDown);
    };
  }, []);

  useEffect(() => {
    const timer = globalThis.setInterval(() => { if (!leaveDecision.current) actions.current.stage(); }, interval * 60_000);
    return () => globalThis.clearInterval(timer);
  }, [interval]);

  useLayoutEffect(() => {
    const element = textarea.current;
    if (element) {
      element.style.height = "0px";
      element.style.height = `${element.scrollHeight}px`;
    }
  }, [text]);

  useEffect(() => {
    if (leavePrompt) continueButton.current?.focus();
  }, [leavePrompt]);

  return (
    <div className="chapter-document-editor">
      {document.stagedSessionId && !changed ? (
        <button type="button" disabled={busy} onClick={() => void recover()}>恢复上次暂存</button>
      ) : null}
      <textarea ref={textarea} aria-label="正文内容" value={text} spellCheck={false}
        readOnly={busy || leavePrompt}
        onChange={event => setText(event.target.value)}
        onCompositionStart={() => { composing.current = true; }}
        onCompositionEnd={() => { composing.current = false; }} />
      {document.issues?.filter(issue => issue.status === "closed").map(issue => (
        <label key={issue.id} className="chapter-editor-issue">
          <input type="checkbox" checked={fixedIds.includes(issue.id)} disabled={busy || leavePrompt}
            onChange={event => {
              const checked = event.target.checked;
              setFixedIds(current => checked ? [...current, issue.id] : current.filter(id => id !== issue.id));
            }} />
          标记已修复 · {issue.description}
        </label>
      ))}
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      <p className="chapter-editor-status" role="status">
        {status} · {countDocumentWords(text)} 字 · 每 {interval} 分钟自动暂存
      </p>
      <div className="chapter-editor-actions">
        <button type="button" disabled={busy || !needsStage || !text.trim()} onClick={stageNow}>暂存</button>
        <button type="button" className="primary" disabled={busy || !changed || !text.trim()}
          onClick={() => void settle("commit").then(ok => { if (ok) { onFinished(); onSaved(); } })}>保存修订</button>
        <button type="button" disabled={busy}
          onClick={() => void actions.current.guard().then(ok => { if (ok) onFinished(); })}>结束编辑</button>
      </div>
      {leavePrompt ? (
        <div className="dialog-backdrop">
          <section className="dialog" role="alertdialog" aria-modal="true" aria-label="未提交的正文修订"
            onKeyDown={event => { if (event.key === "Escape" && !busy) { event.stopPropagation(); answer(false); } }}>
            <h2>保存本次修订？</h2>
            <p>保存后，正文和问题处理结果会一起更新。</p>
            {error ? <p className="form-error" role="alert">{error}</p> : null}
            <div className="chapter-editor-actions">
              <button type="button" ref={continueButton} disabled={busy} onClick={() => answer(false)}>继续编辑</button>
              <button type="button" disabled={busy}
                onClick={() => void settle("discard").then(ok => { if (ok) answer(true); })}>放弃修订</button>
              <button type="button" className="primary" disabled={busy || !text.trim()}
                onClick={() => void settle("commit").then(ok => { if (ok) { answer(true); onSaved(); } })}>保存修订</button>
            </div>
          </section>
        </div>
      ) : null}
    </div>
  );
}
