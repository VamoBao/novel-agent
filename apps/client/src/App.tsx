import { useCallback, useEffect, useRef, useState } from "react";
import { Library, PanelLeftClose, PanelLeftOpen, Play, Plus, Settings } from "lucide-react";
import type {
  CharacterEntry,
  DocumentSaved,
  DocumentStatus,
  NovelCreationParamsPatch,
  NovelDetail,
  NovelListItem,
  OutlineNodeEntry,
  StyleReferenceEntry,
} from "@novel/shared";
import { ChapterPlanFlow } from "./components/ChapterPlanFlow";
import { CreationFlow } from "./components/CreationFlow";
import { DeleteNovelDialog } from "./components/DeleteNovelDialog";
import { LibraryPage } from "./components/library/LibraryPage";
import { NovelActions } from "./components/library/NovelActions";
import { NovelSwitcher } from "./components/library/NovelSwitcher";
import { RenameNovelDialog } from "./components/library/RenameNovelDialog";
import { OutlineRegenDialog } from "./components/OutlineRegenDialog";
import { OutlineRegenFlow } from "./components/OutlineRegenFlow";
import { PreviewPane } from "./components/PreviewPane";
import { SettingsPage } from "./components/SettingsPage";
import { StructureTreePanel, type Selection } from "./components/StructureTreePanel";
import { WritingPrefsDialog } from "./components/WritingPrefsDialog";
import { plotState, type PlotVersion, type OutlineTask, type RegenExpectation } from "@novel/shared";
import { requestPlotEditorLeave } from "./components/library/PlotVersions";
import { requestChapterEditorLeave } from "./components/chapter-writing/ChapterRevisionEditor";
import { flushAllEditDrafts, handoffEditDraft } from "./components/chapter-writing/edit-drafts";
import "./components/library/library-workspace.css";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function afterEditorLeave(action: () => void): void {
  const confirmation = requestPlotEditorLeave() ?? requestChapterEditorLeave();
  if (confirmation) void confirmation.then(allowed => { if (allowed) action(); });
  else action();
}

/**
 * 「上次选中的小说」读写：界面状态属会话痕迹，读写失败只影响下次启动的默认选中，
 * 不回显错误、不阻塞浏览（因此这里吞掉异常并回落到「无记录」）。
 */
async function readLastNovelId(): Promise<string | null> {
  try {
    const state = await window.agent.getUiState();
    return state.lastNovelId;
  } catch {
    return null;
  }
}

async function writeLastNovelId(novelId: string | null): Promise<void> {
  try {
    await window.agent.setLastNovelId(novelId);
  } catch {
    // 忽略：下次启动回到未选中，不影响任何创作数据
  }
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
  action?: OutlineTask["action"];
  expected?: RegenExpectation;
  novelId: string;
  novelName: string;
}

/**
 * 页面级切换：两栏浏览主页（顶栏左上角小说切换器 + 选中后紧随的管理操作组，
 * 工作区为结构树 / 右栏内容预览）、书库管理整页（全部小说的统一管理入口）
 * 与三个独立整页会话：创作页（CreationFlow 新建小说问答流）、章节规划页
 * （ChapterPlanFlow 单幕章节规划问答流）与大纲重生成页。会话完成后返回浏览页
 * 并刷新对应数据。
 */
export function App() {
  /** 顶栏切换下拉开合（与设置页 / 书库页等整页互斥，null = 收起） */
  const [popover, setPopover] = useState<"switcher" | null>(null);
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
  /** 书库管理页（true 时整页呈现 LibraryPage：全部小说的选中与统一管理） */
  const [libraryOpen, setLibraryOpen] = useState(false);
  /** 写作偏好弹窗目标（书库右键「写作偏好」，非 null 时渲染 WritingPrefsDialog） */
  const [writingPrefs, setWritingPrefs] = useState<{ novelId: string; novelName: string } | null>(null);
  /** 重命名弹窗目标（顶栏与书库页的操作入口共用；非 null 时渲染 RenameNovelDialog） */
  const [renaming, setRenaming] = useState<NovelListItem | null>(null);
  /** 删除强确认目标（顶栏与书库页的删除入口共用；非 null 时渲染 DeleteNovelDialog） */
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  /** 结构侧栏整栏收起（true 时整栏隐藏，预览区占满）；会话内保持，与分组折叠一样不入界面状态文件 */
  const [structureCollapsed, setStructureCollapsed] = useState(false);

  /** null = 列表加载中 */
  const [novels, setNovels] = useState<NovelListItem[] | null>(null);
  const [libraryError, setLibraryError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const selectedIdRef = useRef(selectedId);
  const savingDocumentStatuses = useRef(new Set<string>());

  const [detail, setDetail] = useState<NovelDetail | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [selection, setSelection] = useState<Selection | null>(null);
  /** 最新详情与「换小说后要定位到的节点」（关窗前保存失败时回到浏览页定位到该章） */
  const detailRef = useRef(detail);
  detailRef.current = detail;
  const pendingSelectionRef = useRef<Selection | null>(null);
  // 更新的查询未返回时仍可显示初稿，应用新详情或本地操作后则跳过此前的查询结果。
  const detailRequests = useRef(0);
  const appliedDetailRequest = useRef(0);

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

  /** 上次写回记录：首次挂载不写（启动恢复正在读，避免用初始 null 覆盖记录）；
   *  恢复路径在选中前同步该值，避免把刚读到的记录原样写回一遍 */
  const lastPersistedRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    void (async () => {
      const [list, lastNovelId] = await Promise.all([refreshList(), readLastNovelId()]);
      // 无头冒烟钩子：AUTOSTART 等价点击「新建小说」（agent 始终由 CreationFlow 挂载时发起）；
      // SELECT 自动选中指定小说（详情加载后自动预览首个可用节点）；SETTINGS 自动打开设置页
      if (window.agent.isAutostart()) setCreating(true);
      if (window.agent.isSettingsOpen()) setSettingsOpen(true);
      const autoSelect = window.agent.autoSelectNovelId();
      if (autoSelect) {
        lastPersistedRef.current = autoSelect;
        setSelectedId(autoSelect);
        return;
      }
      // 启动恢复：上次选中的小说仍在库里才恢复；已被删除则清空记录（下次启动不再尝试）
      if (!lastNovelId) return;
      if (list?.some((novel) => novel.id === lastNovelId)) {
        lastPersistedRef.current = lastNovelId;
        setSelectedId(lastNovelId);
      } else if (list !== undefined) {
        void writeLastNovelId(null);
      }
    })();
  }, [refreshList]);

  // 选中变化即写回「上次选中的小说」：每次切换写回（含删除当前小说导致选中变 null）；
  // 首次挂载与启动恢复本身不写（见上）
  useEffect(() => {
    const previous = lastPersistedRef.current;
    lastPersistedRef.current = selectedId;
    if (previous === undefined) return;
    if (previous === selectedId) return;
    void writeLastNovelId(selectedId);
  }, [selectedId]);  // 选中小说变化 → 重新加载详情；切换时清空上一次的结构树选中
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
    const request = ++detailRequests.current;
    appliedDetailRequest.current = request;
    setDetailLoading(true);
    setDetailError(null);
    window.agent
      .getNovelDetail(selectedId)
      .then((loaded) => {
        if (cancelled) return;
        if (request >= appliedDetailRequest.current) setDetail(loaded);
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
          // 换小说前约定的定位（关窗前保存失败 → 定位到该章）在此落实，否则清空选中
          const pending = pendingSelectionRef.current;
          pendingSelectionRef.current = null;
          setSelection(pending ?? null);
        }
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        pendingSelectionRef.current = null;
        if (request >= appliedDetailRequest.current) {
          setDetail(null);
          setDetailError(errorMessage(error));
        }
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedId]);

  /** 结构树选中：同时退出新建角色 / 新建文风态（新建中点击其他节点视为取消） */
  const handleSelect = (next: Selection): void => afterEditorLeave(() => {
    setCreatingCharacter(false);
    setResumePolishRunId(null);
    setCreatingStyle(false);
    setSelection(next);
  });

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

  const handleNovelInfoSaved = (novel: NovelListItem, patch: NovelCreationParamsPatch): void => {
    setDetail((current) => current?.novel.id === novel.id
      ? { ...current, novel: { ...current.novel, ...patch, updatedAt: novel.updatedAt } }
      : current);
    void refreshList();
  };

  /** 章节正文生成完成：刷新详情（章节点 id 稳定，选中保持，正文随 documents 到达） */
  const handleDocumentSaved = (): void => {
    if (selectedId) void reloadDetail(selectedId);
  };

  const handleDocumentStatusChange = async (novelId: string, documentId: string, status: DocumentStatus): Promise<void> => {
    if (savingDocumentStatuses.current.has(documentId)) throw new Error("此正文的状态正在保存，请稍后重试。");
    savingDocumentStatuses.current.add(documentId);
    try {
      const saved = await window.agent.setDocumentStatus(novelId, documentId, status);
      setDetail((current) => current?.novel.id === novelId ? {
        ...current,
        documents: current.documents.map((entry) => entry.id === documentId ? { ...entry, status: saved } : entry),
      } : current);
    } finally {
      savingDocumentStatuses.current.delete(documentId);
    }
  };

  /** 放弃本章未完成的校审：二次确认后置任务不活动（解锁章卡，已落盘版本与问题清单
   *  保留），随后刷新详情——校审状态从「未完成」变为可按历史查看。 */
  const handleAbandonReview = async (novelId: string, chapterNodeId: string, runId: string): Promise<boolean> => {
    if (!window.agent.abandonChapterReview) throw new Error("当前宿主不支持放弃校审。");
    if (!window.confirm("放弃本次校审？已保存的正文版本与问题清单会保留，本章将解锁编辑与重新生成。")) return false;
    const abandoned = await window.agent.abandonChapterReview(novelId, chapterNodeId, runId).catch((error: unknown) => {
      void reloadDetail(novelId);
      throw error;
    });
    if (selectedIdRef.current !== novelId) return true;
    appliedDetailRequest.current = ++detailRequests.current;
    setDetail((current) => current?.novel.id === novelId ? {
      ...current,
      chapterReviews: current.chapterReviews?.map((review) =>
        review.id === abandoned.runId && review.chapterId === abandoned.chapterId
          ? { ...review, active: false } : review),
    } : current);
    void reloadDetail(novelId);
    return true;
  };

  /** 正文手动编辑保存成功：保存链路新建人工修订版本并提升为当前版（旧版保留可回溯），
   *  返回的 ID 已不是基版 ID——先按返回 ID 更新本章正文的字数、内容与清空的文风评分
   *  （编辑体验即时），再整份刷新详情：版本列表、问题快照与章节点绑定都变了。
   *  返回值交给草稿仓，后续保存自动跟到新版本 ID。 */
  const handleDocumentContentSave = async (
    novelId: string,
    documentId: string,
    content: string,
  ): Promise<DocumentSaved> => {
    const saved = await window.agent.saveDocumentContent(novelId, documentId, content);
    // 先迁移在途草稿，再切换章卡的正文 ID，避免详情清理误删尚未续存的输入。
    if (saved.id !== documentId) handoffEditDraft(documentId, saved.id, content);
    if (selectedIdRef.current === novelId) appliedDetailRequest.current = ++detailRequests.current;
    setDetail((current) => current?.novel.id === novelId ? {
      ...current,
      documents: current.documents.map((entry) => entry.id === documentId
        ? { ...entry, id: saved.id, revision: saved.revision ?? entry.revision, wordCount: saved.wordCount, styleScore: null, content }
        : entry),
    } : current);
    if (saved.id !== documentId && selectedIdRef.current === novelId) void reloadDetail(novelId);
    return saved;
  };
  const saveContentRef = useRef(handleDocumentContentSave);
  saveContentRef.current = handleDocumentContentSave;

  /**
   * 关闭窗口前保存全部未保存的正文修改：全部成功才退出；有未能保存的则留在应用内，
   * 回到浏览页并定位到该章——章卡横幅给出原因，修改仍保留在草稿仓里可继续编辑。
   * （主进程拦下关闭事件后通知，见 electron/close-coordinator.ts）
   */
  // 宿主未提供关窗协调（旧版本 preload / 测试替身）时跳过订阅，编辑功能本身不受影响
  useEffect(() => window.agent.onCloseRequested?.(() => {
    const confirmation = requestPlotEditorLeave() ?? requestChapterEditorLeave();
    if (confirmation) {
      void window.agent.deferClose?.();
      void confirmation.then(allowed => window.agent.resolveClose(allowed));
      return;
    }
    void (async () => {
      const failures = await flushAllEditDrafts({
        save: (novelId, documentId, content) => saveContentRef.current(novelId, documentId, content),
        resolveNewId: (saved) => (saved as DocumentSaved).id,
      });
      if (failures.length === 0) {
        await window.agent.resolveClose(true);
        return;
      }
      const first = failures[0]!;
      try {
        const current = selectedIdRef.current === first.novelId ? detailRef.current : null;
        const loaded = current?.novel.id === first.novelId
          ? current
          : await window.agent.getNovelDetail(first.novelId);
        const chapterId = loaded.documents.find((entry) => entry.id === first.documentId)?.chapterId;
        // 回到浏览页（其他整页关闭），定位到保存失败的章
        setCreating(false);
        setResumeRunId(null);
        setChapterPlan(null);
        setOutlineRegen(null);
        setSettingsOpen(false);
        setLibraryOpen(false);
        setCreatingCharacter(false);
        setResumePolishRunId(null);
        setCreatingStyle(false);
        const target = chapterId ? { kind: "outline" as const, outlineNodeId: chapterId } : null;
        if (selectedIdRef.current === first.novelId) {
          setSelection(target);
        } else {
          pendingSelectionRef.current = target;
          setSelectedId(first.novelId);
        }
      } catch {
        // 定位失败（如小说已被删除）：仍留在应用内，草稿保留
      }
      await window.agent.resolveClose(false);
    })();
  }), []);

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
    const request = ++detailRequests.current;
    try {
      const loaded = await window.agent.getNovelDetail(id);
      if (selectedIdRef.current !== id || request < appliedDetailRequest.current) return;
      appliedDetailRequest.current = request;
      setDetail(loaded);
      setDetailError(null);
    } catch (error) {
      if (selectedIdRef.current === id && request === detailRequests.current) setDetailError(errorMessage(error));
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

  /** 保存回执先更新本书的当前版。即使后续详情请求失败，也不把旧稿显示为当前版。 */
  const refreshPlot = async (id: string, saved?: PlotVersion): Promise<boolean> => {
    const current = detailRef.current;
    if (selectedIdRef.current !== id || current?.novel.id !== id) return false;
    const request = ++detailRequests.current;
    appliedDetailRequest.current = request;
    const meta = current.plotDirectionMeta ?? current.plotCreation;
    if (saved && meta && saved.version > (current.plotDirectionMeta?.version ?? 0)) {
      const task = current.plotDirectionMeta?.task ?? current.outlineRecovery?.task ?? null;
      const next: NovelDetail = { ...current, plotCreation: undefined, outlineRecovery: undefined,
        plotDirection: saved.direction, plotDirectionMeta: {
        source: meta.source, outlineVersion: meta.outlineVersion,
        version: saved.version, createdAt: saved.createdAt, state: plotState(saved.version, meta.source),
        task: task?.kind === "regen-outline" && task.action === "resume"
          ? { ...task, action: "replace" } : task,
      } };
      detailRef.current = next;
      setDetail(next);
    }
    try {
      const loaded = await window.agent.getNovelDetail(id);
      if (selectedIdRef.current !== id || request < appliedDetailRequest.current) return false;
      detailRef.current = loaded;
      setDetail(loaded);
      setDetailError(null);
      return true;
    } catch {
      return false;
    }
  };

  /** 大纲组头刷新按钮：打开重生成警告弹框（不动当前状态） */
  const handleRegenOutline = (): void => {
    const current = detailRef.current;
    if (!current || current.novel.id !== selectedIdRef.current) return;
    const meta = current.plotDirectionMeta;
    const recovery = meta ?? current.outlineRecovery;
    const task = recovery?.task;
    if (task?.action === "finish" || task?.kind === "create") {
      setResumeRunId(task.id);
      return;
    }
    setRegenConfirm({
      novelId: current.novel.id, novelName: current.novel.name ?? "未命名小说",
      action: task?.action,
      expected: (recovery || current.plotCreation) && {
        plotVersion: meta?.version ?? null,
        outlineVersion: recovery?.outlineVersion ?? current.plotCreation?.outlineVersion ?? null,
        ...(task?.action === "replace" ? { replaceRunId: task.id } : {}),
      },
    });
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

  /** 书库页管理操作：失败回显到书库错误区，成功后刷新列表保持选中 */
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

  /** 打开重命名弹窗（顶栏与书库页操作入口共用） */
  const handleOpenRename = (id: string): void => {
    const novel = novels?.find((item) => item.id === id);
    if (novel) setRenaming(novel);
  };

  /** 重命名提交：先关弹窗再落库，失败回显到书库错误区 */
  const handleRenameConfirmed = (name: string): void => {
    const target = renaming;
    setRenaming(null);
    if (target) void handleRename(target.id, name);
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

  /** 当前选中的小说条目（顶栏操作组与删除确认按它取目标；列表刷新后随列表更新） */
  const selectedNovel = novels?.find((item) => item.id === selectedId) ?? null;
  const confirmDeleteNovel = confirmDeleteId
    ? novels?.find((item) => item.id === confirmDeleteId)
    : undefined;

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
          expected={outlineRegen.expected}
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
  // 书库管理页：独立整页（全部小说在一处选中与管理），选中态与浏览页共用
  if (libraryOpen) {
    return (
      <div className="app create-app">
        <LibraryPage
          novels={novels}
          error={libraryError}
          selectedId={selectedId}
          onSelect={id => afterEditorLeave(() => setSelectedId(id))}
          onRefresh={() => void refreshList()}
          onRename={handleOpenRename}
          onSetPinned={(id, pinned) => void handleSetPinned(id, pinned)}
          onSetFavorite={(id, favorite) => void handleSetFavorite(id, favorite)}
          onSetWritingPrefs={handleOpenWritingPrefs}
          onDelete={(id) => setConfirmDeleteId(id)}
          onClose={() => setLibraryOpen(false)}
        />
        {/* 弹窗挂载在页面内：写作偏好 / 重命名 / 删除确认均从书库页发起，关闭后回到本页 */}
        {writingPrefs ? (
          <WritingPrefsDialog
            novelId={writingPrefs.novelId}
            novelName={writingPrefs.novelName}
            onClose={() => setWritingPrefs(null)}
            onSaved={handleWritingPrefsSaved}
          />
        ) : null}
        {renaming ? (
          <RenameNovelDialog
            novel={renaming}
            onConfirm={handleRenameConfirmed}
            onCancel={() => setRenaming(null)}
          />
        ) : null}
        {confirmDeleteNovel ? (
          <DeleteNovelDialog
            novel={confirmDeleteNovel}
            onCancel={() => setConfirmDeleteId(null)}
            onConfirm={(id) => {
              setConfirmDeleteId(null);
              void handleDelete(id);
            }}
          />
        ) : null}
      </div>
    );
  }

  return (
    <div className={`app browse-app${structureCollapsed ? " structure-collapsed" : ""}`}>
      <header className="header">
        <div className="header-left">
          {/* 结构侧栏开关：布局控件，放在属于当前小说的切换器与操作组之前 */}
          <button className="icon-btn structure-toggle" title={structureCollapsed ? "展开结构侧栏" : "收起结构侧栏"}
            aria-label={structureCollapsed ? "展开结构侧栏" : "收起结构侧栏"} aria-expanded={!structureCollapsed}
            aria-controls="structure-pane" onClick={() => setStructureCollapsed((previous) => !previous)}>
            {structureCollapsed ? <PanelLeftOpen className="ic-btn" aria-hidden /> : <PanelLeftClose className="ic-btn" aria-hidden />}
          </button>
          <NovelSwitcher
            novels={novels}
            error={libraryError}
            selectedId={selectedId}
            open={popover === "switcher"}
            onOpenChange={(next) => setPopover(next ? "switcher" : null)}
            onSelect={id => afterEditorLeave(() => setSelectedId(id))}
            onRefresh={() => void refreshList()}
          />
          {selectedNovel ? (
            <NovelActions
              novel={selectedNovel}
              onRename={() => handleOpenRename(selectedNovel.id)}
              onSetPinned={(pinned) => void handleSetPinned(selectedNovel.id, pinned)}
              onSetFavorite={(favorite) => void handleSetFavorite(selectedNovel.id, favorite)}
              onOpenWritingPrefs={() => handleOpenWritingPrefs(selectedNovel.id)}
              onDelete={() => afterEditorLeave(() => setConfirmDeleteId(selectedNovel.id))}
            />
          ) : null}
        </div>
        <div className="header-actions">
          <button
            className="icon-btn"
            onClick={() => afterEditorLeave(() => setLibraryOpen(true))}
            title="书库管理"
            aria-label="书库管理"
          >
            <Library className="ic-btn" aria-hidden />
          </button>
          <button className="icon-btn" onClick={() => afterEditorLeave(() => setSettingsOpen(true))} title="设置" aria-label="设置">
            <Settings className="ic-btn" aria-hidden />
          </button>
          <button className="primary" onClick={() => afterEditorLeave(() => setCreating(true))}>
            <Plus className="ic" aria-hidden />
            新建小说
          </button>
        </div>
      </header>

      <div className="workspace">
        <nav id="structure-pane" className="tree-pane" aria-label="小说资料与结构">
          <div className="tree-pane-content">
            {detail?.novel.id === selectedId && !detailLoading && !detailError && detail.pendingRuns?.length ? (
              <section className="resume-card">
                <p className="resume-card-title"><Play className="ic" aria-hidden />继续上次创作</p>
                {detail.pendingRuns.map((run) => {
                  const actName = run.kind === "plan-chapters"
                    ? detail.outlineNodes.find((node) => node.id === run.targetId)?.name
                    : undefined;
                  const task = detail.plotDirectionMeta?.task ?? detail.outlineRecovery?.task;
                  const action = task?.id === run.id ? task.action : undefined;
                  const label = run.kind === "create"
                    ? "继续新建小说"
                    : run.kind === "plan-chapters"
                      ? `继续本幕章节规划${actName ? ` · ${actName}` : ""}`
                      : run.kind === "polish-character"
                        ? "重试角色润色"
                        : action === "replace" ? "按当前设定重新生成大纲"
                        : action === "finish" ? "继续完成大纲资料" : "继续大纲重生成";
                  // 失败运行给出可读原因，用户据此决定是否重试（主动停止不显示原因）
                  const failed = run.status === "failure";
                  return (
                    <button
                      key={run.id}
                      className="tree-node resume-entry"
                      onClick={() => afterEditorLeave(() => {
                        // 润色是表单级请求：进入新增角色表单并由它续跑，结果回填该表单；
                        // 其余三类是整页会话，走创作页恢复
                        if (run.kind === "polish-character") {
                          setResumePolishRunId(run.id);
                          setCreatingCharacter(true);
                          return;
                        }
                        if (run.kind === "regen-outline" && action) {
                          handleRegenOutline();
                          return;
                        }
                        setResumeRunId(run.id);
                      })}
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
              onRegenOutline={() => afterEditorLeave(handleRegenOutline)}
              onAddCharacter={detail ? () => afterEditorLeave(() => setCreatingCharacter(true)) : undefined}
              onAddStyle={detail ? () => afterEditorLeave(() => setCreatingStyle(true)) : undefined}
            />
          </div>
        </nav>
        <main className="preview-pane">
          <PreviewPane
            detail={detail}
            loading={detailLoading}
            error={detailError}
            selection={selection}
            onPlotRefresh={refreshPlot}
            onRegenOutline={() => afterEditorLeave(handleRegenOutline)}
            onNovelInfoSaved={handleNovelInfoSaved}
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
            onDocumentStatusChange={handleDocumentStatusChange}
            onAbandonReview={handleAbandonReview}
            onSaveDocumentContent={handleDocumentContentSave}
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
          plotVersion={regenConfirm.expected?.plotVersion}
          action={regenConfirm.action}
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

      {renaming ? (
        <RenameNovelDialog
          novel={renaming}
          onConfirm={handleRenameConfirmed}
          onCancel={() => setRenaming(null)}
        />
      ) : null}

      {confirmDeleteNovel ? (
        <DeleteNovelDialog
          novel={confirmDeleteNovel}
          onCancel={() => setConfirmDeleteId(null)}
          onConfirm={(id) => {
            setConfirmDeleteId(null);
            void handleDelete(id);
          }}
        />
      ) : null}
    </div>
  );
}
