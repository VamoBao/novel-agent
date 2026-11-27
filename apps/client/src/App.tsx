import { useCallback, useEffect, useRef, useState } from "react";
import { Play, Plus, Settings } from "lucide-react";
import type {
  CharacterEntry,
  NovelDetail,
  NovelListItem,
  OutlineNodeEntry,
  StyleReferenceEntry,
} from "@novel/shared";
import { ChapterPlanFlow } from "./components/ChapterPlanFlow";
import { CreationFlow } from "./components/CreationFlow";
import { LibraryManager } from "./components/library/LibraryManager";
import { NovelSwitcher } from "./components/library/NovelSwitcher";
import { OutlineRegenDialog } from "./components/OutlineRegenDialog";
import { OutlineRegenFlow } from "./components/OutlineRegenFlow";
import { PreviewPane } from "./components/PreviewPane";
import { SettingsPage } from "./components/SettingsPage";
import { StructureTreePanel, type Selection } from "./components/StructureTreePanel";
import { WritingPrefsDialog } from "./components/WritingPrefsDialog";
import "./components/library/library-workspace.css";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 单幕章节规划页目标：小说 + 幕节点定位（页面生命周期内不变） */
interface ChapterPlanTarget {
  novelId: string;
  novelName: string;
  actNodeId: string;
  actName: string;
  partName?: string;
  actSummary: string | null;
  keyPlotPoints: string[] | null;
}

/** 大纲重新生成会话目标（弹框确认后转入会话页） */
interface OutlineRegenTarget {
  novelId: string;
  novelName: string;
}

/**
 * 页面级切换：两栏浏览主页（顶栏左上角小说切换器 + 书库管理弹层，工作区为
 * 结构树 / 右栏内容预览）与两个独立整页会话：创作页（CreationFlow 新建小说
 * 问答流）和章节规划页（ChapterPlanFlow 单幕章节规划问答流）。会话完成后
 * 返回浏览页并刷新对应数据。
 */
export function App() {
  /** 顶栏弹层开合（切换下拉与书库管理互斥，null = 全收起） */
  const [popover, setPopover] = useState<"switcher" | "manager" | null>(null);
  const [creating, setCreating] = useState(false);
  const [resumeRunId, setResumeRunId] = useState<string | null>(null);
  const [chapterPlan, setChapterPlan] = useState<ChapterPlanTarget | null>(null);
  /** 右栏新建角色态（角色组头「＋」进入；提交/取消/改选节点退出） */
  const [creatingCharacter, setCreatingCharacter] = useState(false);
  /** 「重试角色润色」带入的运行标识：进入新增角色表单并由它续跑，结果回填该表单 */
  const [resumePolishRunId, setResumePolishRunId] = useState<string | null>(null);
  /** 右栏新建文风态（文风组头「＋」进入；提交/取消/改选节点退出） */
  const [creatingStyle, setCreatingStyle] = useState(false);
  /** 弹框确认中的重生成目标（非 null 时渲染 OutlineRegenDialog） */
  const [regenConfirm, setRegenConfirm] = useState<OutlineRegenTarget | null>(null);
  const [outlineRegen, setOutlineRegen] = useState<OutlineRegenTarget | null>(null);
  /** 设置页（true 时整页呈现 SettingsPage：左导航分类 + 右设置项） */
  const [settingsOpen, setSettingsOpen] = useState(false);
  /** 写作偏好弹窗目标（书库右键「写作偏好」，非 null 时渲染 WritingPrefsDialog） */
  const [writingPrefs, setWritingPrefs] = useState<{ novelId: string; novelName: string } | null>(null);

  /** null = 列表加载中 */
  const [novels, setNovels] = useState<NovelListItem[] | null>(null);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef(selectedId);

  const [detail, setDetail] = useState<NovelDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);

  const refreshList = useCallback(async (): Promise<NovelListItem[] | undefined> => {
    setLibraryError(null);
    try {
      const list = await window.agent.listNovels();
      setNovels(list);
      return list;
    } catch (error) {
      setLibraryError(errorMessage(error));
      setNovels([]);
      return undefined;
    }
  }, []);

  useEffect(() => {
    void refreshList();
    // 无头冒烟钩子：AUTOSTART 等价点击「新建小说」（agent 始终由 CreationFlow 挂载时发起）；
    // SELECT 自动选中指定小说（详情加载后自动预览首个可用节点）；SETTINGS 自动打开设置页
    if (window.agent.isAutostart()) setCreating(true);
    if (window.agent.isSettingsOpen()) setSettingsOpen(true);
    const autoSelect = window.agent.autoSelectNovelId();
    if (autoSelect) setSelectedId(autoSelect);
  }, [refreshList]);

  // 选中小说变化 → 重新加载详情；切换时清空上一次的结构树选中
  useEffect(() => {
    selectedIdRef.current = selectedId;
    if (!selectedId) {
        setDetail(null);
        setDetailError(null);
        setCreatingCharacter(false);
        setResumePolishRunId(null);
        setCreatingStyle(false);
        return;
    }
    let cancelled = false;
    setDetailLoading(true);
    setDetailError(null);
    window.agent
      .getNovelDetail(selectedId)
      .then((loaded) => {
        if (cancelled) return;
        setDetail(loaded);
        // 冒烟诊断：自动预览首个可用节点（世界观 → 首个大纲节点）
        if (window.agent.autoSelectNovelId()) {
          const firstOutlineNode = loaded.outlineNodes[0];
          setSelection(
            loaded.worldview
              ? { kind: "worldview" }
              : firstOutlineNode
                ? { kind: "outline", outlineNodeId: firstOutlineNode.id }
                : null,
          );
        } else {
          setSelection(null);
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setDetail(null);
        setDetailError(errorMessage(error));
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  /** 结构树选中：同时退出新建角色 / 新建文风态（新建中点击其他节点视为取消） */
  const handleSelect = (next: Selection): void => {
    setCreatingCharacter(false);
    setResumePolishRunId(null);
    setCreatingStyle(false);
    setSelection(next);
  };

  /** 新增角色提交成功：退出新建态、刷新详情并自动选中新角色 */
  const handleCharacterCreated = (entry: CharacterEntry): void => {
    setCreatingCharacter(false);
    setResumePolishRunId(null);
    setSelection({ kind: "character", characterId: entry.id });
    if (selectedId) void reloadDetail(selectedId);
  };

  /** 角色编辑提交成功：刷新详情（角色 id 稳定，选中与编辑态由 PreviewPane 收口） */
  const handleCharacterSaved = (): void => {
    if (selectedId) void reloadDetail(selectedId);
  };

  /** 章节正文生成完成：刷新详情（章节点 id 稳定，选中保持，正文随 documents 到达） */
  const handleDocumentSaved = (): void => {
    if (selectedId) void reloadDetail(selectedId);
  };

  /** 伏笔编辑提交成功：刷新详情（伏笔 id 稳定，选中与编辑态由 PreviewPane 收口） */
  const handleForeshadowSaved = (): void => {
    if (selectedId) void reloadDetail(selectedId);
  };

  /** 新增文风提交成功：退出新建态、刷新详情并自动选中新条目 */
  const handleStyleCreated = (entry: StyleReferenceEntry): void => {
    setCreatingStyle(false);
    setSelection({ kind: "style", styleId: entry.id });
    if (selectedId) void reloadDetail(selectedId);
  };

  /** 文风编辑提交成功：刷新详情（文风 id 稳定，选中与编辑态由 PreviewPane 收口） */
  const handleStyleSaved = (): void => {
    if (selectedId) void reloadDetail(selectedId);
  };

  /** 文风删除成功：重置选中（原 id 已不存在）并刷新详情 */
  const handleStyleDeleted = (): void => {
    setSelection(null);
    if (selectedId) void reloadDetail(selectedId);
  };

  /** 创作完成：回浏览页 → 刷新书库 → 自动选中新作（列表已含新作时） */
  const handleFinished = (novelId: string): void => {
    setCreating(false);
    setResumeRunId(null);
    setSelection(null);
    setCreatingCharacter(false);
    setResumePolishRunId(null);
    setCreatingStyle(false);
    if (selectedId === novelId) void reloadDetail(novelId);
    void refreshList().then((list) => {
      if (list?.some((novel) => novel.id === novelId)) setSelectedId(novelId);
    });
  };

  /** 返回书库：终止 agent（已增量落库）并刷新书库（中途成果可见） */
  const handleCloseCreation = (): void => {
    setCreating(false);
    setResumeRunId(null);
    setSelection(null);
    setCreatingCharacter(false);
    setResumePolishRunId(null);
    void refreshList();
    if (selectedId) void reloadDetail(selectedId);
  };

  /** 幕卡「规划本幕章节」：进入独立章节规划页（目标幕定位自当前选中小说） */
  const handlePlanChapters = (node: OutlineNodeEntry): void => {
    if (!selectedId || !detail) return;
    setChapterPlan({
      novelId: selectedId,
      novelName: detail.novel.name ?? "未命名小说",
      actNodeId: node.id,
      actName: node.name,
      partName: detail.outlineNodes.find((item) => item.id === node.parentId)?.name,
      actSummary: node.summary,
      keyPlotPoints: node.keyPlotPoints,
    });
  };

  /** 重载当前详情（不动选中状态）：章节规划完成后结构树出现章节点，保持选中该幕 */
  const reloadDetail = useCallback(async (id: string): Promise<void> => {
    if (selectedIdRef.current !== id) return;
    try {
      const loaded = await window.agent.getNovelDetail(id);
      if (selectedIdRef.current !== id) return;
      setDetail(loaded);
      setDetailError(null);
    } catch (error) {
      if (selectedIdRef.current === id) setDetailError(errorMessage(error));
    }
  }, []);

  /** 章节规划完成：回浏览页并刷新详情（已确认入库的章节即刻可见） */
  const handlePlanFinished = (novelId: string): void => {
    setChapterPlan(null);
    void reloadDetail(novelId);
  };

  /** 返回浏览页：终止 agent（未确认的规划不入库）并刷新详情（中途成果可见） */
  const handleCloseChapterPlan = (): void => {
    setChapterPlan(null);
    if (selectedId) void reloadDetail(selectedId);
  };

  /** 大纲组头刷新按钮：打开重生成警告弹框（不动当前状态） */
  const handleRegenOutline = (): void => {
    if (!selectedId || !detail) return;
    setRegenConfirm({ novelId: selectedId, novelName: detail.novel.name ?? "未命名小说" });
  };

  /** 弹框确认：进入大纲重新生成会话页 */
  const handleRegenConfirmed = (): void => {
    if (regenConfirm) setOutlineRegen(regenConfirm);
    setRegenConfirm(null);
  };

  /** 大纲重生成完成：回浏览页刷新详情并重置选中（旧节点 ID 已降级失效，结构树显示新版本） */
  const handleRegenFinished = (novelId: string): void => {
    setOutlineRegen(null);
    setSelection(null);
    void reloadDetail(novelId);
  };

  /** 返回浏览页：终止 agent 并刷新详情（若已换版同样重置选中） */
  const handleCloseRegen = (): void => {
    setOutlineRegen(null);
    setSelection(null);
    if (selectedId) void reloadDetail(selectedId);
  };

  /** 书库管理操作：失败回显到书库错误区，成功后刷新列表保持选中 */
  const handleOpenWritingPrefs = (id: string): void => {
    const novel = novels?.find((item) => item.id === id);
    setWritingPrefs({ novelId: id, novelName: novel?.name ?? "未命名小说" });
  };

  /** 写作偏好保存成功：关弹窗并刷新详情（生效值随下次生成）与书库列表（updated_at） */
  const handleWritingPrefsSaved = (): void => {
    const id = writingPrefs?.novelId;
    setWritingPrefs(null);
    if (id === selectedId && id) void reloadDetail(id);
    void refreshList();
  };

  const handleRename = async (id: string, name: string): Promise<void> => {
    try {
      await window.agent.renameNovel(id, name);
      await refreshList();
    } catch (error) {
      setLibraryError(errorMessage(error));
    }
  };

  const handleSetPinned = async (id: string, pinned: boolean): Promise<void> => {
    try {
      await window.agent.setNovelPinned(id, pinned);
      await refreshList();
    } catch (error) {
      setLibraryError(errorMessage(error));
    }
  };

  const handleSetFavorite = async (id: string, favorite: boolean): Promise<void> => {
    try {
      await window.agent.setNovelFavorite(id, favorite);
      await refreshList();
    } catch (error) {
      setLibraryError(errorMessage(error));
    }
  };

  const handleDelete = async (id: string): Promise<void> => {
    try {
      await window.agent.deleteNovel(id);
      if (id === selectedId) setSelectedId(null);
      await refreshList();
    } catch (error) {
      setLibraryError(errorMessage(error));
    }
  };

  // 会话页：独立整页呈现（不带浏览页的汉堡 / 三栏结构），与浏览页互斥
  if (creating || resumeRunId) {
    return (
      <div className="app create-app">
        <CreationFlow
          resumeRunId={resumeRunId ?? undefined}
          onFinished={handleFinished}
          onClose={handleCloseCreation}
        />
      </div>
    );
  }
  if (chapterPlan) {
    return (
      <div className="app create-app">
        <ChapterPlanFlow
          novelId={chapterPlan.novelId}
          novelName={chapterPlan.novelName}
          actNodeId={chapterPlan.actNodeId}
          actName={chapterPlan.actName}
          partName={chapterPlan.partName}
          actSummary={chapterPlan.actSummary}
          keyPlotPoints={chapterPlan.keyPlotPoints}
          onFinished={handlePlanFinished}
          onClose={handleCloseChapterPlan}
        />
      </div>
    );
  }
  if (outlineRegen) {
    return (
      <div className="app create-app">
        <OutlineRegenFlow
          novelId={outlineRegen.novelId}
          novelName={outlineRegen.novelName}
          onFinished={handleRegenFinished}
          onClose={handleCloseRegen}
        />
      </div>
    );
  }
  // 设置页：独立整页呈现（头部返回按钮 / Esc 返回浏览页），与浏览页互斥
  if (settingsOpen) {
    return (
      <div className="app create-app">
        <SettingsPage onClose={() => setSettingsOpen(false)} />
      </div>
    );
  }

  return (
    <div className="app browse-app">
      <header className="header">
        <div className="header-left">
          <NovelSwitcher
            novels={novels}
            error={libraryError}
            selectedId={selectedId}
            open={popover === "switcher"}
            onOpenChange={(next) => setPopover(next ? "switcher" : null)}
            onSelect={setSelectedId}
            onRefresh={() => void refreshList()}
          />
          <LibraryManager
            novels={novels}
            error={libraryError}
            selectedId={selectedId}
            open={popover === "manager"}
            onOpenChange={(next) => setPopover(next ? "manager" : null)}
            onSelect={setSelectedId}
            onRefresh={() => void refreshList()}
            onRename={(id, name) => void handleRename(id, name)}
            onSetPinned={(id, pinned) => void handleSetPinned(id, pinned)}
            onSetFavorite={(id, favorite) => void handleSetFavorite(id, favorite)}
            onSetWritingPrefs={handleOpenWritingPrefs}
            onDelete={(id) => void handleDelete(id)}
          />
        </div>
        <div className="header-actions">
          <button className="icon-btn" onClick={() => setSettingsOpen(true)} title="设置" aria-label="设置">
            <Settings className="ic-btn" aria-hidden />
          </button>
          <button className="primary" onClick={() => setCreating(true)}>
            <Plus className="ic" aria-hidden />
            新建小说
          </button>
        </div>
      </header>

      <div className="workspace">
        <nav className="tree-pane" aria-label="小说资料与结构">
          {detail?.novel.id === selectedId && !detailLoading && !detailError && detail.pendingRuns?.length ? (
            <section className="resume-card">
              <p className="resume-card-title"><Play className="ic" aria-hidden />继续上次创作</p>
              {detail.pendingRuns.map((run) => {
                const actName = run.kind === "plan-chapters"
                  ? detail.outlineNodes.find((node) => node.id === run.targetId)?.name
                  : undefined;
                const label = run.kind === "create"
                  ? "继续新建小说"
                  : run.kind === "plan-chapters"
                    ? `继续本幕章节规划${actName ? ` · ${actName}` : ""}`
                    : run.kind === "polish-character"
                      ? "重试角色润色"
                      : "继续大纲重生成";
                // 失败运行给出可读原因，用户据此决定是否重试（主动停止不显示原因）
                const failed = run.status === "failure";
                return (
                  <button
                    key={run.id}
                    className="tree-node resume-entry"
                    onClick={() => {
                      // 润色是表单级请求：进入新增角色表单并由它续跑，结果回填该表单；
                      // 其余三类是整页会话，走创作页恢复
                      if (run.kind === "polish-character") {
                        setResumePolishRunId(run.id);
                        setCreatingCharacter(true);
                        return;
                      }
                      setResumeRunId(run.id);
                    }}
                    title={failed ? `上次运行失败：${run.reason ?? "未知原因"}（点击重试）` : label}
                  >
                    <Play className="ic" aria-hidden />
                    {label}
                    {failed ? <span className="creation-muted">（失败，可重试）</span> : null}
                  </button>
                );
              })}
            </section>
          ) : null}
          <StructureTreePanel
            detail={detail}
            loading={detailLoading}
            error={detailError}
            selection={selection}
            onSelect={handleSelect}
            onRegenOutline={handleRegenOutline}
            onAddCharacter={detail ? () => setCreatingCharacter(true) : undefined}
            onAddStyle={detail ? () => setCreatingStyle(true) : undefined}
          />
        </nav>
        <main className="preview-pane">
          <PreviewPane
            detail={detail}
            loading={detailLoading}
            error={detailError}
            selection={selection}
            onPlanChapters={handlePlanChapters}
            creatingCharacter={creatingCharacter}
            {...(resumePolishRunId === null ? {} : { resumePolishRunId })}
            onCreateCharacterSubmitted={handleCharacterCreated}
            onCreateCharacterCancelled={() => {
              setCreatingCharacter(false);
              setResumePolishRunId(null);
            }}
            onCharacterSaved={handleCharacterSaved}
            onForeshadowSaved={handleForeshadowSaved}
            onDocumentSaved={handleDocumentSaved}
            creatingStyle={creatingStyle}
            onStyleCreatedSubmitted={handleStyleCreated}
            onStyleCreatedCancelled={() => setCreatingStyle(false)}
            onStyleSaved={handleStyleSaved}
            onStyleDeleted={handleStyleDeleted}
          />
        </main>
      </div>

      {regenConfirm ? (
        <OutlineRegenDialog
          novelName={regenConfirm.novelName}
          onCancel={() => setRegenConfirm(null)}
          onConfirm={handleRegenConfirmed}
        />
      ) : null}

      {writingPrefs ? (
        <WritingPrefsDialog
          novelId={writingPrefs.novelId}
          novelName={writingPrefs.novelName}
          onClose={() => setWritingPrefs(null)}
          onSaved={handleWritingPrefsSaved}
        />
      ) : null}
    </div>
  );
}
