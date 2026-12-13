import type { OutlineTask } from "@novel/shared";
import { useEffect } from "react";
import { RefreshCw } from "lucide-react";

interface OutlineRegenDialogProps {
  novelName: string;
  plotVersion?: number | null;
  action?: OutlineTask["action"];
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * 重新生成大纲确认弹框：说明旧大纲与已生成章节将在换版后归档
 * （归档为历史版本，库中保留；世界观与角色不受影响），
 * 且新大纲须经用户预览确认后才入库。Esc / 遮罩 / 取消关闭。
 */
export function OutlineRegenDialog({ novelName, plotVersion, action, onCancel, onConfirm }: OutlineRegenDialogProps) {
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
          重新生成大纲
        </h3>
        <p className="dialog-lead">
          即将为 <strong>《{novelName}》</strong> 重新生成大纲。
        </p>
        {plotVersion != null && <p>将结合剧情走向第 {plotVersion} 版、创作条件、世界观和角色等设定生成大纲。</p>}
        {action === "replace" && <p className="plot-conflict">
          剧情走向或大纲已变更。重新生成将替换上次任务，历史记录会保留。
        </p>}
        {action === "resume" && <p>将继续上次任务，沿用当时的设定。</p>}
        <p className="dialog-hint">
          你可以预览并提出修改意见。确认新大纲后，旧大纲及其章节将归档保留，已有正文不会自动迁入新大纲。
        </p>
        <div className="dialog-actions">
          <button autoFocus onClick={onCancel}>取消</button>
          <button className="primary" onClick={onConfirm}>
            {action === "resume" ? "继续上次任务" : "开始重新生成"}
          </button>
        </div>
      </section>
    </div>
  );
}
