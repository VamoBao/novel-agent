import { useRef, useState } from "react";
import { documentStatusSchema, type DocumentStatus } from "@novel/shared";

const labels: Record<DocumentStatus, string> = {
  draft: "草稿",
  final: "定稿",
  published: "已发布",
};

export function ChapterDocumentStatus({ status, disabled, onChange }: {
  status: DocumentStatus;
  disabled: boolean;
  onChange: (status: DocumentStatus) => Promise<void>;
}) {
  const pending = useRef(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (next: DocumentStatus): Promise<void> => {
    if (pending.current || next === status) return;
    pending.current = true;
    setSaving(true);
    setError(null);
    try {
      await onChange(next);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };

  return (
    <div className="chapter-document-status">
      <label>
        正文状态
        <select value={status} disabled={disabled || saving}
          onChange={(event) => void save(documentStatusSchema.parse(event.target.value))}>
          {documentStatusSchema.options.map((option) => <option key={option} value={option}>{labels[option]}</option>)}
        </select>
      </label>
      {saving ? <span className="chapter-document-saving" role="status">保存中…</span> : null}
      {error ? <p className="form-error" role="alert">状态保存失败。{error}</p> : null}
    </div>
  );
}
