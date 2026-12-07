import { useEffect } from "react";
import { RefreshCw } from "lucide-react";

interface ChapterRegenDialogProps {
  chapterName: string;
  onCancel: () => void;
  onConfirm: () => void;
}

/** 重新生成确认。校审期间当前正文仍可阅读，校审完成后保留历史稿。 */
export function ChapterRegenDialog({ chapterName, onCancel, onConfirm }: ChapterRegenDialogProps) {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onCancel();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onCancel]);

  return (
    <div className="dialog-backdrop" onClick={onCancel}>
      <section
        className="dialog"
        role="dialog"
        aria-modal="true"
        onClick={(event) => event.stopPropagation()}
      >
        <h3>
          <RefreshCw className="ic" aria-hidden />
          重新生成本章正文
        </h3>
        <p className="dialog-lead">
          即将为 <strong>「{chapterName}」</strong> 重新生成正文。
        </p>
        <p className="dialog-hint">
          重新生成会创建新的正文版本。校审完成后，新稿会设为当前正文，现有稿保留为历史版本。
        </p>
        <div className="dialog-actions">
          <button onClick={onCancel}>取消</button>
          <button className="primary" onClick={onConfirm}>
            开始重新生成
          </button>
        </div>
      </section>
    </div>
  );
}
