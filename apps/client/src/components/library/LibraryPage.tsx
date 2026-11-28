import { useEffect } from "react";
import { ArrowLeft, BookOpen, CircleAlert, Library, LoaderCircle, Pin, RefreshCw, Star } from "lucide-react";
import type { NovelListItem } from "@novel/shared";
import { NovelActions } from "./NovelActions";

interface LibraryPageProps {
  /** null = 列表加载中 */
  novels: NovelListItem[] | null;
  error: string | null;
  selectedId: string | null;
  /** 选中小说：行点击即选中（与浏览页共用同一选中态），返回浏览页即生效 */
  onSelect: (id: string) => void;
  onRefresh: () => void;
  onRename: (id: string) => void;
  onSetPinned: (id: string, pinned: boolean) => void;
  onSetFavorite: (id: string, favorite: boolean) => void;
  onSetWritingPrefs: (id: string) => void;
  onDelete: (id: string) => void;
  /** 返回浏览页（返回按钮 / Esc） */
  onClose: () => void;
}

/**
 * 书库管理整页：在一处统一管理全部小说。列表沿用库内排序（置顶优先、
 * 组内按创建时间倒序），行点击即选中；**选中行下方展开该小说的管理操作**
 * （重命名 / 置顶 / 收藏 / 写作偏好 / 删除），与顶栏选中后的操作组同源同款，
 * 因此不再需要行内「⋯」或右键菜单。打开弹窗、空 / 加载 / 错误态与刷新入口保留。
 * 选中态与浏览页共用：在这里选中后返回，浏览页即为该本小说。
 */
export function LibraryPage({
  novels,
  error,
  selectedId,
  onSelect,
  onRefresh,
  onRename,
  onSetPinned,
  onSetFavorite,
  onSetWritingPrefs,
  onDelete,
  onClose,
}: LibraryPageProps) {
  // Esc 返回浏览页（与设置页一致：页面化后保留键盘退出习惯）
  useEffect(() => {
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      // 弹窗打开期间由弹窗自己处理 Esc（重命名 / 写作偏好 / 删除确认）
      if (document.querySelector(".dialog-backdrop")) return;
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div className="library-page">
      <header className="settings-header">
        <button className="icon-btn" onClick={onClose} title="返回浏览页" aria-label="返回浏览页">
          <ArrowLeft className="ic-btn" aria-hidden />
        </button>
        <strong>
          <Library className="ic" aria-hidden />
          书库管理
        </strong>
        {novels ? (
          <span className="browse-count" aria-label={`${novels.length} 本小说`}>
            {novels.length}
          </span>
        ) : null}
        <button className="icon-btn library-refresh" onClick={onRefresh} title="刷新列表" aria-label="刷新列表">
          <RefreshCw className="ic-btn" aria-hidden />
        </button>
      </header>

      <div className="library-page-body">
        <p className="library-page-hint">
          点击一本小说即可选中并切换，选中后可在该行下方管理——重命名、置顶、收藏、写作偏好与删除。
        </p>

        {novels === null ? (
          <p className="pane-hint library-page-state" role="status">
            <LoaderCircle className="ic browse-spinner" aria-hidden />
            正在加载书库…
          </p>
        ) : null}

        {novels !== null && error ? (
          <div className="pane-error library-page-state" role="alert">
            <CircleAlert className="ic" aria-hidden />
            <p>{error}</p>
            <button className="ghost" onClick={onRefresh}>
              重试
            </button>
          </div>
        ) : null}

        {novels !== null && !error && novels.length === 0 ? (
          <div className="pane-hint library-page-state library-page-empty">
            <BookOpen size={24} aria-hidden />
            <strong>还没有小说</strong>
            <p>回到浏览页，点击右上角「新建小说」开始第一本故事。</p>
          </div>
        ) : null}

        <ul className="library-page-list">
          {novels?.map((novel) => {
            const active = novel.id === selectedId;
            return (
              <li key={novel.id} className={`library-page-item${active ? " active" : ""}`}>
                <button
                  type="button"
                  className={`novel-item${active ? " active" : ""}`}
                  aria-current={active ? "true" : undefined}
                  aria-pressed={active}
                  title={novel.name ?? "未命名小说"}
                  onClick={() => onSelect(novel.id)}
                >
                  <span className="novel-cover" aria-hidden>
                    <BookOpen size={19} />
                  </span>
                  <span className="novel-name">{novel.name ?? "未命名小说"}</span>
                  {novel.pinned || novel.favorite ? (
                    <span className="novel-flags">
                      {novel.pinned ? <Pin size={12} aria-hidden /> : null}
                      {novel.favorite ? <Star size={12} aria-hidden /> : null}
                    </span>
                  ) : null}
                </button>
                {active ? (
                  <NovelActions
                    compact
                    novel={novel}
                    onRename={() => onRename(novel.id)}
                    onSetPinned={(pinned) => onSetPinned(novel.id, pinned)}
                    onSetFavorite={(favorite) => onSetFavorite(novel.id, favorite)}
                    onOpenWritingPrefs={() => onSetWritingPrefs(novel.id)}
                    onDelete={() => onDelete(novel.id)}
                  />
                ) : null}
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
