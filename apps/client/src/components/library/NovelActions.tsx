import { Pencil, Pin, Ruler, Star, Trash2 } from "lucide-react";
import type { NovelListItem } from "@novel/shared";

interface NovelActionsProps {
  /** 操作目标小说（只渲染当前选中小说，调用方保证非空） */
  novel: NovelListItem;
  /** 操作进行中（刷新列表 / 弹窗交互）：统一禁用避免重复提交 */
  disabled?: boolean;
  onRename: () => void;
  onSetPinned: (pinned: boolean) => void;
  onSetFavorite: (favorite: boolean) => void;
  onOpenWritingPrefs: () => void;
  onDelete: () => void;
  /** 紧凑尺寸（书库页行内动作）；默认与顶栏控件同高 */
  compact?: boolean;
}

/**
 * 当前选中小说的管理操作组：重命名 / 置顶 / 收藏 / 写作偏好 / 删除。
 * 只在选中一本小说后出现（顶栏紧随切换器、书库页跟随选中行），因此不再需要
 * 行内右键或「⋯」菜单；置顶与收藏是开关按钮，用 aria-pressed 表达当前状态，
 * 文案随状态切换（置顶↔取消置顶、收藏↔取消收藏）。
 */
export function NovelActions({
  novel,
  disabled = false,
  onRename,
  onSetPinned,
  onSetFavorite,
  onOpenWritingPrefs,
  onDelete,
  compact = false,
}: NovelActionsProps) {
  const title = novel.name ?? "未命名小说";
  return (
    <div
      className={`novel-actions${compact ? " compact" : ""}`}
      role="group"
      aria-label={`《${title}》的管理操作`}
    >
      <button
        type="button"
        className="icon-btn"
        title="重命名"
        aria-label={`重命名《${title}》`}
        disabled={disabled}
        onClick={onRename}
      >
        <Pencil className="ic-btn" aria-hidden />
      </button>
      <button
        type="button"
        className="icon-btn"
        title={novel.pinned ? "取消置顶" : "置顶"}
        aria-label={novel.pinned ? `取消置顶《${title}》` : `置顶《${title}》`}
        aria-pressed={novel.pinned}
        disabled={disabled}
        onClick={() => onSetPinned(!novel.pinned)}
      >
        <Pin className="ic-btn" aria-hidden />
      </button>
      <button
        type="button"
        className="icon-btn"
        title={novel.favorite ? "取消收藏" : "收藏"}
        aria-label={novel.favorite ? `取消收藏《${title}》` : `收藏《${title}》`}
        aria-pressed={novel.favorite}
        disabled={disabled}
        onClick={() => onSetFavorite(!novel.favorite)}
      >
        <Star className="ic-btn" aria-hidden />
      </button>
      <button
        type="button"
        className="icon-btn"
        title="写作偏好"
        aria-label={`设置《${title}》的写作偏好`}
        disabled={disabled}
        onClick={onOpenWritingPrefs}
      >
        <Ruler className="ic-btn" aria-hidden />
      </button>
      <span className="novel-actions-divider" aria-hidden />
      <button
        type="button"
        className="icon-btn danger"
        title="删除"
        aria-label={`删除《${title}》`}
        disabled={disabled}
        onClick={onDelete}
      >
        <Trash2 className="ic-btn" aria-hidden />
      </button>
    </div>
  );
}
