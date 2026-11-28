import { useEffect, useRef, useState } from "react";
import { Pencil } from "lucide-react";
import type { NovelListItem } from "@novel/shared";

interface RenameNovelDialogProps {
  novel: NovelListItem;
  /** 提交重命名（trim 后非空且与原名不同；调用方负责落库与刷新） */
  onConfirm: (name: string) => void;
  onCancel: () => void;
}

/**
 * 重命名弹窗（顶栏与书库页的管理操作共用）：预填当前名称，默认选中便于整体替换。
 * 名称 trim 后为空禁用提交；与原值相同视为取消（零写入）。Enter 提交、Esc / 遮罩关闭。
 * 改名不影响正文文件（正文按创作 ID 分文件夹落盘）。
 */
export function RenameNovelDialog({ novel, onConfirm, onCancel }: RenameNovelDialogProps) {
  const current = novel.name ?? "";
  const [value, setValue] = useState(current);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onCancel]);

  const trimmed = value.trim();
  const canSubmit = trimmed.length > 0;

  const submit = (): void => {
    if (!canSubmit) return;
    if (trimmed === current) {
      onCancel();
      return;
    }
    onConfirm(trimmed);
  };

  return (
    <div className="dialog-backdrop" onClick={onCancel}>
      <section
        className="dialog"
        role="dialog"
        aria-label="重命名小说"
        aria-modal="true"
        onClick={(event) => event.stopPropagation()}
      >
        <h3>
          <Pencil className="ic" aria-hidden />
          重命名小说
        </h3>
        <p className="dialog-lead">改名称不影响已生成的正文与资料，正文按创作 ID 归档。</p>
        <div className="field">
          <label htmlFor="novel-rename-input">小说名</label>
          <input
            id="novel-rename-input"
            ref={inputRef}
            value={value}
            placeholder="未命名小说"
            onChange={(event) => setValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") submit();
            }}
          />
        </div>
        {canSubmit ? null : <p className="form-error" role="alert">小说名不能为空</p>}
        <div className="dialog-actions">
          <button className="primary" disabled={!canSubmit} onClick={submit}>
            保存
          </button>
          <button onClick={onCancel}>取消</button>
        </div>
      </section>
    </div>
  );
}
