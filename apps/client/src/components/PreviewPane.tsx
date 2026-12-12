import { useEffect, useRef, useState } from "react";
import { BookOpen, CircleAlert, CircleCheck, CirclePause, LoaderCircle, Pencil } from "lucide-react";
import type { ReactElement } from "react";
import type {
  CharacterEntry,
  DocumentSaved,
  DocumentStatus,
  ForeshadowEntry,
  LocationEntry,
  NovelCreationParamsPatch,
  NovelDetail,
  NovelListItem,
  OutlineNodeEntry,
  StyleReferenceEntry,
} from "@novel/shared";
import { CharacterEditForm } from "./CharacterEditForm";
import { CharacterMigrationPanel } from "./CharacterMigrationPanel";
import { ChapterRegenDialog } from "./ChapterRegenDialog";
import { ForeshadowEditForm, recoveryLabel } from "./ForeshadowEditForm";
import { StyleEditForm } from "./StyleEditForm";
import { PlotVersions, PlotNotice } from "./library/PlotVersions";
import { CharacterProfile, PlotDirectionProfile, WorldviewProfile } from "./library/ReadOnlyProfiles";
import { NovelInfo } from "./library/NovelInfo";
import { OutlineNodeCard } from "./OutlineNodeCard";
import type { ChapterForeshadow } from "./OutlineNodeCard";
import { pruneEditDrafts } from "./chapter-writing/edit-drafts";
import { advanceWriteSession, getWriteSessionIssues, isWriting, type ChapterWriteSession } from "./chapter-writing/write-session";
import type { Selection } from "./StructureTreePanel";
import { chapterOptions } from "../chapter-options";
import { globalChapterOrder } from "../chapter-order";
import { staleCastMigrations } from "../character-staleness";

interface PreviewPaneProps {
  /** null = 未选中小说 */
  detail: NovelDetail | null;
  loading: boolean;
  error: string | null;
  selection: Selection | null;
  onPlotRefresh?: React.ComponentProps<typeof PlotVersions>["onRefresh"];
  onRegenOutline?: () => void;
  onNovelInfoSaved?: (novel: NovelListItem, patch: NovelCreationParamsPatch) => void;
  /** 幕节点「规划本幕章节」入口（App 接线到独立章节规划页）；不传则幕卡不显示入口 */
  onPlanChapters?: (node: OutlineNodeEntry) => void;
  /** 新建角色态（App 持有）：右栏渲染空表单；提交 / 取消 / 改选节点时退出 */
  creatingCharacter?: boolean;
  /** 书库「重试角色润色」的运行标识：随新建角色态进入表单，挂载即续跑 */
  resumePolishRunId?: string;
  onCreateCharacterSubmitted?: (entry: CharacterEntry) => void;
  onCreateCharacterCancelled?: () => void;
  /** 角色迁移增删改确认成功后刷新详情（角色 id 稳定，选中不失效） */
  onCharacterSaved?: () => void;
  /** 伏笔编辑提交成功后刷新详情（伏笔 id 稳定，选中不失效） */
  onForeshadowSaved?: () => void;
  /** 章节正文生成完成（run_finished）后刷新详情（章节点 id 稳定，选中保持） */
  onDocumentSaved?: () => void;
  onDocumentStatusChange?: (novelId: string, documentId: string, status: DocumentStatus) => Promise<void>;
  /** 放弃本章未完成的校审任务（工作稿不可恢复或确定性失败时的出口）；不传则不显示入口 */
  onAbandonReview?: ((novelId: string, chapterNodeId: string, runId: string) => Promise<boolean>) | undefined;
  /** 保存手动编辑后的正文（草稿 / 定稿）；不传则章卡不显示编辑入口。
   *  服务端可能新建人工修订版本——返回保存后的当前正文 ID 与修订号，供编辑器跟进 */
  onSaveDocumentContent?: (novelId: string, documentId: string, content: string) => Promise<DocumentSaved | void>;
  /** 新建文风态（App 持有，镜像新建角色）：提交 / 取消 / 改选节点时退出 */
  creatingStyle?: boolean;
  onStyleCreatedSubmitted?: (entry: StyleReferenceEntry) => void;
  onStyleCreatedCancelled?: () => void;
  /** 文风编辑提交成功后刷新详情（文风 id 稳定，选中不失效） */
  onStyleSaved?: () => void;
  /** 文风删除成功后重置选中并刷新详情（原 id 已不存在） */
  onStyleDeleted?: () => void;
}

/** 伏笔条目 → 章卡显示模型（badge 区分登场/回收；服务角色 ID 经详情 characters 解析名字，未匹配兜底原 ID） */
function toChapterForeshadow(
  f: ForeshadowEntry,
  badge: ChapterForeshadow["badge"],
  nameById: Map<string, string>,
): ChapterForeshadow {
  return {
    key: `${f.id}-${badge}`,
    badge,
    surfaceAction: f.surfaceAction,
    hiddenTruth: f.hiddenTruth,
    attentionLevel: f.attentionLevel,
    characterNames: (f.characterIds ?? []).map((id) => nameById.get(id) ?? id),
  };
}

/** 章节点 → 涉及的伏笔（登场 appearChapterId / 回收 recoverChapterIds 含本章；同一伏笔可两组各显示一条） */
function toChapterForeshadows(detail: NovelDetail, chapterId: string): ChapterForeshadow[] {
  const nameById = new Map(detail.characters.map((c) => [c.id, c.basicInfo.name]));
  const items: ChapterForeshadow[] = [];
  for (const f of detail.foreshadows) {
    if (f.appearChapterId === chapterId) {
      items.push(toChapterForeshadow(f, "登场", nameById));
    }
    if (f.recoverChapterIds?.includes(chapterId)) {
      items.push(toChapterForeshadow(f, "回收", nameById));
    }
  }
  return items;
}

/** 章节点 → 登场人物名（characterIds 经详情 characters 解析名字，未匹配兜底原 ID——
 *  对齐伏笔表单既有策略；未绑定（旧数据）返回 null 不渲染区块） */
function toChapterCastNames(node: OutlineNodeEntry, detail: NovelDetail): string[] | null {
  if (node.cast?.length) return node.cast.map(c => c.name);
  if (node.characterIds === null) return null;
  const nameById = new Map(detail.characters.map((c) => [c.id, c.basicInfo.name]));
  return node.characterIds.map((id) => nameById.get(id) ?? id);
}

function PreviewState({ loading, error }: { loading?: boolean; error?: string | null }) {
  const Icon = loading ? LoaderCircle : error ? CircleAlert : BookOpen;
  return <section className={`viewcard browse-empty${error ? " is-error" : ""}`} role={loading ? "status" : error ? "alert" : undefined}>
    <span className="browse-empty-icon"><Icon size={28} className={loading ? "browse-spinner" : undefined} aria-hidden /></span>
    <h2>{loading ? "正在载入故事资料" : error ? "资料暂时无法加载" : "在这里，展开你的故事"}</h2>
    <p>{loading ? "稍等片刻，即可继续浏览。" : error ?? "从书库选择一本小说，让世界设定、人物与故事脉络在这里展开。"}</p>
  </section>;
}

/**
 * 角色卡预览（固定基准，只读）：角色卡本体不再提供编辑入口——人物变化一律经
 * 迁移清单表达（CharacterMigrationPanel）。按 id 作 key，切换角色即退出迁移表单态。
 */
function CharacterPreview({
  novelId,
  entry,
  detail,
  onSaved,
}: {
  novelId: string;
  entry: CharacterEntry;
  detail: NovelDetail;
  onSaved: () => void;
}) {
  return (
    <>
      <CharacterProfile character={entry} />
      <CharacterMigrationPanel
        novelId={novelId}
        character={entry}
        detail={detail}
        onChanged={onSaved}
      />
    </>
  );
}

/** 伏笔卡预览（带编辑入口，镜像 CharacterPreview）：编辑态切换为 ForeshadowEditForm；
 *  预览态为 viewcard 只读卡——幕名 / 登场章名经 outlineNodes 解析，服务角色名经 characters 解析 */
function ForeshadowPreview({
  novelId,
  entry,
  detail,
  onSaved,
}: {
  novelId: string;
  entry: ForeshadowEntry;
  detail: NovelDetail;
  onSaved: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const chapters = chapterOptions(detail);
  const chapterOrder = globalChapterOrder(detail);
  const actName = detail.outlineNodes.find((n) => n.id === entry.actNodeId)?.name ?? "未绑幕";
  const appearName = detail.outlineNodes.find((n) => n.id === entry.appearChapterId)?.name ?? null;
  const recoverNames = (entry.recoverChapterIds ?? []).map(
    (cid) => detail.outlineNodes.find((n) => n.id === cid)?.name ?? cid,
  );
  const recoverActIds = entry.recoverActNodeIds ?? (entry.recoverActNodeId ? [entry.recoverActNodeId] : []);
  const recoveryPlan = recoverActIds.map((actId) => ({
    actId,
    actName: detail.outlineNodes.find((node) => node.id === actId)?.name ?? "（回收幕已归档）",
    chapterNames: (entry.recoverChapterIds ?? []).flatMap((chapterId) => {
      const chapter = detail.outlineNodes.find((node) => node.id === chapterId);
      return chapter?.parentId === actId ? [chapter.name] : [];
    }),
  }));
  const nameById = new Map(detail.characters.map((c) => [c.id, c.basicInfo.name]));
  if (editing) {
    return (
      <ForeshadowEditForm
        novelId={novelId}
        entry={entry}
        chapters={chapters}
        chapterOrder={chapterOrder}
        characters={detail.characters}
        onSubmitted={() => {
          setEditing(false);
          onSaved();
        }}
        onCancel={() => setEditing(false)}
      />
    );
  }
  return (
    <>
      <div className="preview-actions">
        <button onClick={() => setEditing(true)}>
          <Pencil className="ic" aria-hidden />
          编辑伏笔
        </button>
      </div>
      <section className="viewcard fs-card">
        <p className="card-label">伏笔 · {actName}</p>
        {/* 核心两块分区展示：表面行为 / 隐藏真相（内幕用强调底 + 左色条区分） */}
        <div className="fs-pair">
          <div className="fs-block">
            <p className="fs-block-label">表面行为</p>
            <p className="fs-block-text">{entry.surfaceAction}</p>
          </div>
          <div className="fs-block fs-truth">
            <p className="fs-block-label">隐藏真相</p>
            <p className="fs-block-text">{entry.hiddenTruth}</p>
          </div>
        </div>
        <dl className="fs-meta">
          <div className="fs-meta-item">
            <dt>注意度</dt>
            <dd>
              {entry.attentionLevel} / 10（1 最易发现，10 最难发现）
            </dd>
          </div>
          <div className="fs-meta-item">
            <dt>回收状态</dt>
            <dd>
              <span className={`fs-status ${entry.recoveryStatus}`}>
                {recoveryLabel(entry.recoveryStatus)}
              </span>
            </dd>
          </div>
          <div className="fs-meta-item">
            <dt>登场章</dt>
            <dd>{appearName ?? <span className="fs-empty">（未绑定）</span>}</dd>
          </div>
          <div className="fs-meta-item">
            <dt>回收章</dt>
            <dd>
              {recoverNames.length > 0 ? (
                recoverNames.join("、")
              ) : (
                <span className="fs-empty">（未规划）</span>
              )}
            </dd>
          </div>
          <div className="fs-meta-item">
            <dt>服务角色</dt>
            <dd>
              {(entry.characterIds ?? []).map((cid) => nameById.get(cid) ?? cid).join("、") || (
                <span className="fs-empty">（无）</span>
              )}
            </dd>
          </div>
          {entry.plantingMethod ? (
            <div className="fs-meta-item">
              <dt>埋线方式</dt>
              <dd>{entry.plantingMethod}</dd>
            </div>
          ) : null}
          {entry.purpose ? (
            <div className="fs-meta-item">
              <dt>创作目的</dt>
              <dd>{entry.purpose}</dd>
            </div>
          ) : null}
        </dl>
        {recoveryPlan.length > 0 ? (
          <div className="fs-recovery">
            <p className="card-label">回收计划</p>
            <ul className="fs-recovery-list">
              {recoveryPlan.map((recovery) => (
                <li key={recovery.actId}>
                  <span className="fs-recovery-act">{recovery.actName}：</span>
                  {recovery.chapterNames.length > 0
                    ? `已绑定回收章：${recovery.chapterNames.join("、")}`
                    : "待细化（尚未绑定回收章）"}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </section>
    </>
  );
}

/** 地点卡预览（只读，无编辑入口）：名字 + 定位 + 已设定的可选字段（属性表分区展示）；
 *  父级名经 detail.locations 解析（未匹配兜底原 ID）；坐标 / 图层 / 人口未设定不渲染——
 *  不展示 id（全页面去 ID 约定） */
function LocationPreview({ entry, detail }: { entry: LocationEntry; detail: NovelDetail }) {
  const parentName = entry.parentId
    ? detail.locations.find((l) => l.id === entry.parentId)?.name ?? entry.parentId
    : null;
  const hasCoords = entry.x !== undefined && entry.y !== undefined;
  const hasMeta = hasCoords || Boolean(entry.layer) || entry.population !== undefined || parentName !== null;
  return (
    <section className="viewcard">
      <p className="card-label">地点</p>
      <p className="part-name">{entry.name}</p>
      {entry.description ? <p className="outline-summary">{entry.description}</p> : null}
      {hasMeta ? (
        <dl className="fs-meta">
          {hasCoords ? (
            <div className="fs-meta-item">
              <dt>坐标</dt>
              <dd>（{entry.x}, {entry.y}）</dd>
            </div>
          ) : null}
          {entry.layer ? (
            <div className="fs-meta-item">
              <dt>图层</dt>
              <dd>{entry.layer}</dd>
            </div>
          ) : null}
          {entry.population !== undefined ? (
            <div className="fs-meta-item">
              <dt>主要物种数量</dt>
              <dd>{entry.population}</dd>
            </div>
          ) : null}
          {parentName ? (
            <div className="fs-meta-item">
              <dt>父级</dt>
              <dd>{parentName}</dd>
            </div>
          ) : null}
        </dl>
      ) : null}
    </section>
  );
}

/** 文风卡预览（带编辑入口，镜像 ForeshadowPreview）：启用徽标 + 内容全文（pre-wrap 滚动阅读）；
 *  编辑态切换 StyleEditForm，删除成功经 onDeleted 上抛（调用方重置选中并刷新详情） */
function StylePreview({
  novelId,
  entry,
  onSaved,
  onDeleted,
}: {
  novelId: string;
  entry: StyleReferenceEntry;
  onSaved: () => void;
  onDeleted: () => void;
}) {
  const [editing, setEditing] = useState(false);
  if (editing) {
    return (
      <StyleEditForm
        novelId={novelId}
        entry={entry}
        onSubmitted={() => {
          setEditing(false);
          onSaved();
        }}
        onDeleted={() => {
          setEditing(false);
          onDeleted();
        }}
        onCancel={() => setEditing(false)}
      />
    );
  }
  return (
    <>
      <div className="preview-actions">
        <button onClick={() => setEditing(true)}>
          <Pencil className="ic" aria-hidden />
          编辑文风
        </button>
      </div>
      <section className="viewcard">
        <p className="card-label">参考文风</p>
        <p className="part-name">{entry.name}</p>
        <p className="outline-summary">
          {entry.enabled ? (
            <>
              <CircleCheck className="ic" aria-hidden />
              启用中（生成正文时注入）
            </>
          ) : (
            <>
              <CirclePause className="ic" aria-hidden />
              已停用（生成正文时不注入）
            </>
          )}
        </p>
        <div className="prose-content">{entry.content}</div>
      </section>
    </>
  );
}

/**
 * 右栏内容预览：结构树选中节点的只读视图 / 角色与伏笔编辑表单 / 新建角色表单。
 * 章节正文生成会话（write-chapter）由本组件收口：目标章节点 id 记录生成态，
 * run_finished 后回调刷新详情（正文随 documents 到达，章节点 id 稳定选中保持）；
 * 生成中用户切换选中不打断会话，卸载（离开浏览页）时中止。
 */
export function PreviewPane({
  detail,
  loading,
  error,
  selection,
  onPlotRefresh, onRegenOutline,
  onNovelInfoSaved,
  onPlanChapters,
  creatingCharacter = false,
  resumePolishRunId,
  onCreateCharacterSubmitted,
  onCreateCharacterCancelled,
  onCharacterSaved,
  onForeshadowSaved,
  onDocumentSaved,
  onDocumentStatusChange,
  onAbandonReview,
  onSaveDocumentContent,
  creatingStyle = false,
  onStyleCreatedSubmitted,
  onStyleCreatedCancelled,
  onStyleSaved,
  onStyleDeleted,
}: PreviewPaneProps) {
  const [writeSession, setWriteSession] = useState<ChapterWriteSession | null>(null);
  const sessionRef = useRef<ChapterWriteSession | null>(null);
  const generationRef = useRef(0);
  const startingRef = useRef(false);
  const onSavedRef = useRef(onDocumentSaved);
  onSavedRef.current = onDocumentSaved;
  const [regenConfirmNode, setRegenConfirmNode] = useState<OutlineNodeEntry | null>(null);
  const writing = isWriting(writeSession);

  // 只清当前小说里已不存在且没有在途保存的正文草稿。
  useEffect(() => {
    if (detail) pruneEditDrafts(detail.novel.id, new Set(detail.documents.map((entry) => entry.id)));
  }, [detail]);
  const updateSession = (next: ChapterWriteSession): void => {
    sessionRef.current = next;
    setWriteSession(next);
  };

  // 订阅只读 ref 中的当前任务，切章不丢会话，也不因状态更新反复解绑。
  useEffect(() => {
    const offMessage = window.agent.onMessage((message) => {
      const current = sessionRef.current;
      if (!current || !isWriting(current)) return;
      if (message.type === "run_finished" && message.novelId === current.novelId) {
        updateSession({ ...current, status: "completed", endedAt: Date.now() });
        onSavedRef.current?.();
      } else if (message.type === "write-progress") {
        const next = advanceWriteSession(current, message);
        if (next === current) return;
        updateSession(next);
        // 初稿落盘即刷新章卡：drafting 已发出预分配的 documentId，此后只有 revision 增长——
        // 首个带「有效修订号」的进度事件才算真正落盘（任务首次出现版号），之后仅在换版本时再刷新。
        if (message.chapterNodeId === current.chapterNodeId && message.revision !== undefined) {
          const landedRevision = next.progress?.revision;
          const firstLanding = current.progress?.revision === undefined;
          const versionChanged = message.documentId !== undefined
            && message.documentId !== current.progress?.documentId;
          if ((firstLanding && landedRevision !== undefined) || versionChanged) onSavedRef.current?.();
        }
      } else if (message.type === "error" && message.fatal) {
        updateSession({ ...current, status: "failed", endedAt: Date.now(), error: message.message });
        if (current.progress?.reviewRunId) onSavedRef.current?.();
        void window.agent.stop();
      }
    });
    const offExit = window.agent.onExit(() => {
      const current = sessionRef.current;
      // start 可能等待上一任务退出；那次退出不属于新任务。
      if (!current || !isWriting(current) || startingRef.current) return;
      updateSession({ ...current, status: "failed", endedAt: Date.now(), error: "生成意外结束，未收到保存完成确认。请检查模型配置或稍后重试。" });
      if (current.progress?.reviewRunId) onSavedRef.current?.();
    });
    return () => { offMessage(); offExit(); };
  }, []);

  useEffect(() => () => {
    generationRef.current++;
    if (isWriting(sessionRef.current)) void window.agent.stop();
  }, []);

  const startWriteChapter = (novelId: string, chapterNodeId: string): void => {
    if (isWriting(sessionRef.current)) return;
    const generation = ++generationRef.current;
    const session: ChapterWriteSession = {
      novelId, chapterNodeId, status: "preparing", startedAt: Date.now(),
      replacing: detail?.documents.some((document) => document.chapterId === chapterNodeId) ?? false,
      progress: null, reports: [], jointReview: true,
    };
    startingRef.current = true;
    updateSession(session);
    void (async () => {
      try {
        await window.agent.start({ mode: "write-chapter", novelId, chapterNodeId });
      } catch (error) {
        if (generation !== generationRef.current || !isWriting(sessionRef.current)) return;
        updateSession({ ...sessionRef.current!, status: "failed", endedAt: Date.now(), error: error instanceof Error ? error.message : String(error) });
      } finally {
        if (generation === generationRef.current) startingRef.current = false;
      }
    })();
  };

  let body: ReactElement;
  if (!detail) {
    body = <PreviewState loading={loading} error={loading ? null : error} />;
  } else if (creatingCharacter) {
    body = (
      <CharacterEditForm
        novelId={detail.novel.id}
        hasWorldview={detail.worldview !== null}
        {...(resumePolishRunId === undefined ? {} : { resumePolishRunId })}
        onSubmitted={onCreateCharacterSubmitted ?? (() => {})}
        onCancel={onCreateCharacterCancelled ?? (() => {})}
      />
    );
  } else if (creatingStyle) {
    body = (
      <StyleEditForm
        novelId={detail.novel.id}
        onSubmitted={onStyleCreatedSubmitted ?? (() => {})}
        onCancel={onStyleCreatedCancelled ?? (() => {})}
      />
    );
  } else if (!selection || selection.kind === "novel-info") {
    body = <NovelInfo key={detail.novel.id} novel={detail.novel} onSaved={(novel, patch) => onNovelInfoSaved?.(novel, patch)} />;
  } else if (selection.kind === "outline") {
    const node = detail.outlineNodes.find((n) => n.id === selection.outlineNodeId);
    const document = detail.documents.find((entry) => entry.chapterId === selection.outlineNodeId);
    const review = detail.chapterReviews?.find(entry => entry.chapterId === selection.outlineNodeId);
    const pendingReview = review && (review.active ?? review.stage !== "complete");
    const abandoned = review?.active === false && review.stage !== "complete";
    const live = writeSession?.novelId === detail.novel.id && writeSession.chapterNodeId === node?.id ? writeSession : undefined;
    body = node ? (
      <>
        <OutlineNodeCard
          key={node.id}
          node={node}
          novelId={detail.novel.id}
          hasChapters={detail.outlineNodes.some(
            (n) => n.parentId === node.id && n.type === "chapter",
          )}
          onPlanChapters={onPlanChapters ? () => onPlanChapters(node) : undefined}
          document={document}
          styleEnabled={detail.styleReferences.some((reference) => reference.enabled)}
          onChangeDocumentStatus={document && onDocumentStatusChange
            ? (status) => onDocumentStatusChange(detail.novel.id, document.id, status)
            : undefined}
          pendingReview={pendingReview}
          versions={detail.documentHistory?.filter(version => version.chapterId === node.id)}
          onRevisionSaved={window.agent.editDocumentRevision ? onDocumentSaved : undefined}
          onSaveDocumentContent={document && onSaveDocumentContent
            ? (content, documentId) => onSaveDocumentContent(detail.novel.id, documentId, content)
            : undefined}
          castNames={node.type === "chapter" ? toChapterCastNames(node, detail) : undefined}
          staleMigrations={
            node.type === "chapter" ? staleCastMigrations(node, detail) : undefined
          }
          foreshadows={
            node.type === "chapter" ? toChapterForeshadows(detail, node.id) : undefined
          }
          writing={writing}
          writeSession={live && (!abandoned || isWriting(live) || live.progress?.reviewRunId !== review.id)
            ? { ...live, issues: getWriteSessionIssues(live, review) }
            : review ? {
            novelId: detail.novel.id, chapterNodeId: node.id, replacing: Boolean(document),
            status: pendingReview ? "failed" : abandoned ? "abandoned" : "completed", startedAt: 0,
            ...(pendingReview ? { error: "校审尚未结束，继续后将从已保存的步骤恢复。" } : {}),
            progress: { round: Math.min(review.round, review.limit), totalRounds: review.limit,
              phase: review.stage === "basic" ? "review-basic" : review.stage === "logic" ? "review-logic"
                : review.stage === "repair" ? "revising" : review.stage === "verify" ? "review-verification"
                  : review.stage === "style" ? "review-style" : review.stage === "draft" ? "drafting" : "saving",
              stageResults: [], reviewRunId: review.id, documentId: review.documentId, note: review.note },
            reports: [], issues: review.issues,
          } : undefined}
          {...(pendingReview ? {
            onResumeReview: () => startWriteChapter(detail.novel.id, node.id),
            ...(onAbandonReview ? { onAbandonReview: async () => {
              const session = sessionRef.current;
              if (await onAbandonReview(detail.novel.id, node.id, review.id)
                  && live && sessionRef.current === session && session === live) {
                sessionRef.current = null;
                setWriteSession(null);
              }
            } } : {}),
          } : {})}
          onWriteChapter={
            node.type === "chapter"
              ? () => startWriteChapter(detail.novel.id, node.id)
              : undefined
          }
          onRegenerateChapter={
            node.type === "chapter" && node.summary !== null
              ? () => setRegenConfirmNode(node)
              : undefined
          }
        />
      </>
    ) : (
      <p className="pane-error">该节点内容未能加载（数据缺失）。</p>
    );
  } else if (selection.kind === "plot-direction") {
    body = detail.plotDirection && detail.plotDirectionMeta && onPlotRefresh ? (
      <PlotVersions key={detail.novel.id} detail={detail} meta={detail.plotDirectionMeta}
        onRefresh={onPlotRefresh} onRegen={onRegenOutline} />
    ) : detail.plotDirection ? (
      <PlotDirectionProfile direction={detail.plotDirection} />
    ) : (
      <p className="pane-error">剧情走向尚未确认（未提交草稿不会显示）。</p>
    );
  } else if (selection.kind === "character") {
    const entry = detail.characters.find((c) => c.id === selection.characterId);
    body = entry ? (
      <CharacterPreview
        key={entry.id}
        novelId={detail.novel.id}
        entry={entry}
        detail={detail}
        onSaved={() => onCharacterSaved?.()}
      />
    ) : (
      <p className="pane-error">该节点内容未能加载（数据缺失）。</p>
    );
  } else if (selection.kind === "foreshadow") {
    const entry = detail.foreshadows.find((f) => f.id === selection.foreshadowId);
    body = entry ? (
      <ForeshadowPreview
        key={entry.id}
        novelId={detail.novel.id}
        entry={entry}
        detail={detail}
        onSaved={onForeshadowSaved ?? (() => {})}
      />
    ) : (
      <p className="pane-error">该伏笔内容未能加载（数据缺失）。</p>
    );
  } else if (selection.kind === "location") {
    const entry = detail.locations.find((l) => l.id === selection.locationId);
    body = entry ? (
      <LocationPreview key={entry.id} entry={entry} detail={detail} />
    ) : (
      <p className="pane-error">该地点内容未能加载（数据缺失）。</p>
    );
  } else if (selection.kind === "style") {
    const entry = detail.styleReferences.find((s) => s.id === selection.styleId);
    body = entry ? (
      <StylePreview
        key={entry.id}
        novelId={detail.novel.id}
        entry={entry}
        onSaved={() => onStyleSaved?.()}
        onDeleted={() => onStyleDeleted?.()}
      />
    ) : (
      <p className="pane-error">该文风内容未能加载（数据缺失或已删除）。</p>
    );
  } else {
    body = detail.worldview ? (
      <WorldviewProfile worldview={detail.worldview} />
    ) : (
      <p className="pane-error">该节点内容未能加载（数据缺失）。</p>
    );
  }

  // 不再展示小说名标题行——左栏书库选中高亮已表明当前小说，右栏只留内容
  return (
    <section className="preview">
      {selection?.kind === "outline" && !creatingCharacter && !creatingStyle && detail?.plotDirectionMeta &&
        <PlotNotice meta={detail.plotDirectionMeta} onRegen={onRegenOutline} />}
      {body}
      {regenConfirmNode && detail ? (
        <ChapterRegenDialog
          chapterName={regenConfirmNode.name}
          onCancel={() => setRegenConfirmNode(null)}
          onConfirm={() => {
            const target = regenConfirmNode;
            setRegenConfirmNode(null);
            startWriteChapter(detail.novel.id, target.id);
          }}
        />
      ) : null}
    </section>
  );
}
