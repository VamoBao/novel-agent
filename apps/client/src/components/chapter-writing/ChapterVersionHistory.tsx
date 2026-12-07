import { useState } from "react";
import type { DocumentEntry, DocumentRevisionHistoryEntry } from "@novel/shared";
import { saveErrorMessage } from "./edit-drafts";

interface Props {
  novelId: string;
  document: DocumentEntry;
  versions: DocumentRevisionHistoryEntry[];
  disabled: boolean;
  onChanged: () => void;
}

export function ChapterVersionHistory({ novelId, document, versions, disabled, onChanged }: Props) {
  const [shown, setShown] = useState<DocumentEntry>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  async function load(documentId: string, restore = false) {
    const bridge = window.agent.documentHistory;
    if (!bridge || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      const revision = await bridge({
        novelId, chapterId: document.chapterId, documentId,
        ...(restore ? { expectedCurrent: document.id } : {}),
      });
      setShown(restore ? undefined : revision);
      if (restore) onChanged();
    } catch (reason) {
      setError(saveErrorMessage(reason));
    } finally {
      setBusy(false);
    }
  }
  return (
    <details className="chapter-version-history">
      <summary>正文版本 · {versions.length} 份</summary>
      <ul>
        {versions.map(version => (
          <li key={version.id}>
            {version.isCurrent ? <span>第 {version.revision} 版 · 当前正文</span> :
              <button type="button" disabled={busy} onClick={() => void load(version.id)}>查看第 {version.revision} 版</button>}
          </li>
        ))}
      </ul>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      {shown ? (
        <section aria-label={`正文第 ${shown.revision} 版`}>
          <p>第 {shown.revision} 版 · {shown.issues?.filter(issue => issue.status === "closed").length ?? 0} 项待处理</p>
          <div className="prose-content">{shown.content ?? "正文文件缺失"}</div>
          <div className="chapter-editor-actions">
            <button type="button" onClick={() => setShown(undefined)}>收起历史正文</button>
            <button type="button" disabled={busy || disabled || shown.content === null} onClick={() => void load(shown.id, true)}>设为当前版</button>
          </div>
        </section>
      ) : null}
    </details>
  );
}
