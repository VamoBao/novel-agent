import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { CircleAlert, Save } from "lucide-react";
import {
  countDocumentWords,
  DEFAULT_AUTOSAVE_INTERVAL_MINUTES,
  type DocumentEntry,
} from "@novel/shared";
import {
  editIsDirty,
  getEditDraft,
  isBlankDraft,
  isSaveShortcut,
  saveDraft,
  saveShortcutLabel,
  setDraftText,
  startAutosave,
  subscribeEditDrafts,
  type DraftSaveDeps,
} from "./edit-drafts";

/** 当前平台的保存快捷键文案（navigator.platform 如 "MacIntel" / "Win32"） */
function shortcutLabel(): string {
  return saveShortcutLabel(typeof navigator === "undefined" ? "" : navigator.platform);
}

function savedTime(timestamp: number): string {
  return new Date(timestamp).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

interface ChapterDocumentEditorProps {
  /** 所属小说 ID：草稿仓按「小说 + 正文」登记，清理已不存在的正文草稿时用 */
  novelId: string;
  document: DocumentEntry;
  /** 保存请求（浏览页接线到 library:saveDocumentContent，成功后原地更新详情）；失败时 reject。
   *  返回值里的当前正文 ID（可能是新建的人工修订版本）用于把草稿迁到新版本上 */
  onSave: (content: string, documentId: string) => Promise<unknown>;
  /** 「完成」且没有未保存修改后调用（退出编辑） */
  onFinished: () => void;
}

/**
 * 章卡内的正文编辑器（草稿 / 定稿手动修改）：文本与保存状态放在草稿仓（edit-drafts），
 * 不依赖本组件的生命周期——切走再回来、详情刷新都不丢未保存的修改。
 *
 * - 手动保存：⌘S / Ctrl+S（输入法组合中不触发）或「保存」按钮；
 * - 自动保存：按设置的间隔定时保存（间隔取自系统设置，下一次进入编辑时读取）；
 * - 「完成」先保存到没有未保存修改再退出，保存失败则留在编辑器并说明原因；
 * - 离开编辑器时自动保存未保存的修改；失败由草稿仓保留，章卡横幅提示可继续编辑。
 */
export function ChapterDocumentEditor({ novelId, document, onSave, onFinished }: ChapterDocumentEditorProps) {
  const documentId = document.id;
  const draft = useSyncExternalStore(subscribeEditDrafts, () => getEditDraft(documentId), () => undefined);
  const savedText = document.content ?? "";
  const text = draft?.text ?? savedText;
  const dirty = editIsDirty(draft);
  const saving = draft?.status === "saving";
  const blank = isBlankDraft(text);
  const textarea = useRef<HTMLTextAreaElement | null>(null);
  const composing = useRef(false);
  /** 自动保存间隔（分钟）；null = 尚未读到设置 */
  const [intervalMinutes, setIntervalMinutes] = useState<number | null>(null);
  const [savedAt, setSavedAt] = useState<number | null>(null);
  const [finishing, setFinishing] = useState(false);
  const shortcut = useMemo(shortcutLabel, []);

  // 保存依赖只建一次：草稿仓按正文 ID 单飞，不随本组件重渲染换引用。
  // 服务端保存会新建人工修订版本（正文 ID 变化），草稿仓据此把条目迁到新 ID。
  const saveRef = useRef(onSave);
  saveRef.current = onSave;
  const deps = useMemo<DraftSaveDeps>(
    () => ({
      save: (_novelId, documentId, content) => saveRef.current(content, documentId),
      resolveNewId: (result) => {
        const id = (result as { id?: unknown } | null)?.id;
        return typeof id === "string" && id.length > 0 ? id : undefined;
      },
    }),
    [],
  );
  const recordSave = (outcome: { ok: boolean }): { ok: boolean } => {
    if (outcome.ok) setSavedAt(Date.now());
    return outcome;
  };

  useEffect(() => {
    let cancelled = false;
    // 读不到设置（如旧宿主）时回落内置默认间隔，不影响编辑
    Promise.resolve()
      .then(() => window.agent.getSettings())
      .then(
        (snapshot) => {
          if (!cancelled) setIntervalMinutes(snapshot.settings.autosaveIntervalMinutes);
        },
        () => {
          if (!cancelled) setIntervalMinutes(DEFAULT_AUTOSAVE_INTERVAL_MINUTES);
        },
      );
    return () => {
      cancelled = true;
    };
  }, []);

  // 自动保存：到点时「有未保存修改、未在保存中、非输入法组合中」才保存
  useEffect(() => {
    if (intervalMinutes === null) return;
    return startAutosave(documentId, {
      intervalMs: intervalMinutes * 60_000,
      isComposing: () => composing.current,
      onSave: () => {
        void saveDraft(deps, documentId).then(recordSave);
      },
    });
  }, [documentId, intervalMinutes, deps]);

  // 手动保存快捷键：焦点不在输入框内时同样生效（只要编辑器打开）
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (!isSaveShortcut(event)) return;
      event.preventDefault();
      if (composing.current || !editIsDirty(getEditDraft(documentId))) return;
      void saveDraft(deps, documentId).then(recordSave);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [documentId, deps]);

  // 离开编辑器（切节点 / 切小说 / 进入整页）时保存未保存的修改；失败由草稿仓保留
  useEffect(() => () => {
    if (editIsDirty(getEditDraft(documentId))) void saveDraft(deps, documentId);
  }, [documentId, deps]);

  // 输入框随内容撑开：正文阅读不在框内再套一层滚动
  useLayoutEffect(() => {
    const element = textarea.current;
    if (!element) return;
    element.style.height = "0px";
    element.style.height = `${element.scrollHeight}px`;
  }, [text]);

  const saveNow = (): void => {
    void saveDraft(deps, documentId).then(recordSave);
  };

  const finish = async (): Promise<void> => {
    if (editIsDirty(getEditDraft(documentId))) {
      setFinishing(true);
      try {
        if (!(await saveDraft(deps, documentId)).ok) return;
        setSavedAt(Date.now());
      } finally {
        setFinishing(false);
      }
    }
    onFinished();
  };

  return (
    <div className="chapter-document-editor">
      <textarea
        ref={textarea}
        aria-label="正文内容"
        value={text}
        spellCheck={false}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={() => {
          composing.current = false;
        }}
        onChange={(event) => setDraftText(documentId, novelId, event.target.value, savedText)}
      />
      {draft?.status === "error" ? (
        <p className="form-error chapter-editor-error" role="alert">
          <CircleAlert className="ic" aria-hidden />
          保存失败：{draft.error}（修改已保留，可重试）
        </p>
      ) : null}
      {blank ? (
        <p className="form-error" role="alert">正文不能为空，暂不保存。</p>
      ) : null}
      <div className="chapter-editor-status" role="status">
        <span className={draft?.status === "error" ? "is-error" : undefined}>
          {saving ? "保存中…" : dirty ? "有未保存的修改" : savedAt === null ? "已保存" : `已保存 ${savedTime(savedAt)}`}
        </span>
        <span>{countDocumentWords(text)} 字</span>
        <span>
          自动保存每 {intervalMinutes ?? DEFAULT_AUTOSAVE_INTERVAL_MINUTES} 分钟 · {shortcut} 立即保存
        </span>
      </div>
      <div className="chapter-editor-actions">
        <button type="button" disabled={!dirty || saving || blank} onClick={saveNow}>
          <Save className="ic" aria-hidden />
          保存
        </button>
        <button type="button" className="primary" disabled={finishing} onClick={() => void finish()}>
          {finishing ? "保存中…" : dirty ? "保存并完成" : "完成"}
        </button>
      </div>
    </div>
  );
}
