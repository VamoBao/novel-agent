import { ChapterVersionHistory } from "./chapter-writing/ChapterVersionHistory";
import type { DocumentRevisionHistoryEntry } from "@novel/shared";
import { ChapterRevisionEditor } from "./chapter-writing/ChapterRevisionEditor";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  CircleAlert,
  Drama,
  ListOrdered,
  Pencil,
  RefreshCw,
  TriangleAlert,
} from "lucide-react";
import type { DocumentEntry, DocumentSaved, DocumentStatus, OutlineNodeEntry } from "@novel/shared";
import { ChapterDocumentEditor } from "./chapter-writing/ChapterDocumentEditor";
import { ChapterDocumentStatus } from "./chapter-writing/ChapterDocumentStatus";
import { ChapterWritingProgress } from "./chapter-writing/ChapterWritingProgress";
import {
  editIsDirty,
  getEditDraft,
  subscribeEditDrafts,
} from "./chapter-writing/edit-drafts";
import { isWriting, type ChapterWriteProgress, type ChapterWriteSession } from "./chapter-writing/write-session";
export type { ChapterWriteProgress } from "./chapter-writing/write-session";
import type { StaleCastMigration } from "../character-staleness";
import { locateQuote } from "../quote-locate";

/**
 * 未在编辑中、但草稿仓仍有该正文的未保存修改（离开编辑器时保存失败或仍在保存）：
 * 正文卡顶部提示原因，并可回到编辑器继续——修改没有丢。
 */
function DocumentDraftBanner({ documentId, onContinue }: { documentId: string; onContinue: () => void }) {
  const draft = useSyncExternalStore(subscribeEditDrafts, () => getEditDraft(documentId), () => undefined);
  if (!draft || (!editIsDirty(draft) && draft.status !== "error")) return null;
  return (
    <p className="chapter-draft-banner" role={draft.status === "error" ? "alert" : "status"}>
      <CircleAlert className="ic" aria-hidden />
      {draft.status === "error"
        ? `有未保存的修改未能保存：${draft.error ?? "未知原因"}。`
        : "正在保存未保存的修改…"}
      <button type="button" onClick={onContinue}>继续编辑</button>
    </p>
  );
}

/** 章卡伏笔显示模型（PreviewPane 过滤登场/回收两组并解析角色名后传入，卡片纯渲染） */
export interface ChapterForeshadow {
  /** React key（同一伏笔可同时命中登场与回收两组，各显示一条） */
  key: string;
  badge: "登场" | "回收";
  surfaceAction: string;
  hiddenTruth: string;
  attentionLevel: number;
  characterNames: string[];
}

interface OutlineNodeCardProps {
  node: OutlineNodeEntry;
  /** 所属小说 ID：正文编辑的草稿按「小说 + 正文」登记；浏览页总是传入 */
  novelId?: string;
  /** 幕下已有章节点时不再显示生成入口（重新规划/修订流为后续需求） */
  hasChapters?: boolean;
  /** 触发本幕章节规划（浏览页接线到独立章节规划页）；不传则不显示入口 */
  onPlanChapters?: () => void;
  /** 本章已生成的正文（详情 documents 按 chapterId 匹配）；无则显示生成入口 */
  document?: DocumentEntry;
  /** 本小说是否有启用的参考文风样本：与正文评分同时非空才展示评分（评分本身即
   *  「本次生成启用了文风」的落库结果，此处再校一次现状可避免用户停用全部文风后
   *  仍看到旧分数而误以为当前仍按文风审校） */
  styleEnabled?: boolean;
  onChangeDocumentStatus?: ((status: DocumentStatus) => Promise<void>) | undefined;
  /** 保存手动编辑后的正文（草稿 / 定稿）；不传则不显示编辑入口 */
  onRevisionSaved?: (() => void) | undefined;
  versions?: DocumentRevisionHistoryEntry[] | undefined;
  pendingReview?: boolean | undefined;
  onResumeReview?: () => void;
  /** 放弃未完成的校审（工作稿不可恢复 / 确定性失败的出口）；不传则不显示 */
  onAbandonReview?: (() => Promise<void>) | undefined;
  onSaveDocumentContent?: ((content: string, documentId: string) => Promise<DocumentSaved | void>) | undefined;
  /** 本章登场人物名（章节规划确认时绑定的 characterIds 经详情 characters 解析，
   *  未匹配兜底原 ID；未绑定（旧数据）传 null/undefined 不渲染区块） */
  castNames?: string[] | null;
  /** 影响本章的已确认迁移（详情按迁移影响范围得出）；有则在正文卡给出
   *  「建议重新生成」提示，不做自动重写 */
  staleMigrations?: StaleCastMigration[];
  /** 正文生成会话进行中（单例 agent：进行中禁用各章入口，目标章显示生成中） */
  writing?: boolean;
  /** 本章正文生成进度（write-progress 消息；仅目标章传入，其余章 undefined） */
  writeProgress?: ChapterWriteProgress;
  /** 目标章本次会话，包含准备/完成/失败与各轮报告。 */
  writeSession?: ChapterWriteSession;
  /** 触发本章正文生成（write-chapter 会话）；不传则不显示入口 */
  onWriteChapter?: () => void;
  /** 触发本章正文重新生成（覆盖替换，经弹框确认后调用）；有正文且传入时显示入口 */
  onRegenerateChapter?: () => void;
  /** 本章涉及的伏笔（详情 foreshadows 过滤登场/回收两组；无则不渲染区块） */
  foreshadows?: ChapterForeshadow[];
}

/**
 * 大纲节点只读预览：梗概与关键情节点（仅幕节点有）分上下两张卡片展示，
 * 「规划本幕章节」入口固定在两张卡片下方右对齐——节点名与类型以左栏结构
 * 树为准（点击时已高亮），右栏不再重复；入口仅未规划过章节的幕显示，旧数
 * 据幕缺梗概/情节点（无规划种子内容），禁用并提示原因。
 * 章节点：无正文时同样右对齐显示「生成本章正文」入口（写作模型生成，
 * write-chapter 会话）；chapter-writing/ChapterWritingProgress 在章卡顶部呈现准备、
 * 五步流程、分项校验、各轮报告与完成/失败状态；已有正文则在梗概卡下追加正文卡
 * （约 N 字 + 全文——内容存 output 落盘文件，库内只留元数据；重新生成经覆盖确认）。
 * 草稿与定稿可点「编辑正文」在卡内原位修改（ChapterDocumentEditor）：已发布、正文文件
 * 缺失或本章生成中时入口禁用并说明原因；编辑中隐藏「重新生成」、禁用重试生成与状态下拉
 * （重新生成会换掉正文记录，与在编辑的草稿冲突）。离开编辑器时未保存的修改自动保存，
 * 失败时草稿保留并由卡顶横幅提示。按节点 key 挂载，切换节点即退出编辑态。
 * 浏览路径专用，不进 shared 的 View 体系——
 * 避免浏览专用视图渗入创作流协议（protocol.ts 内嵌 viewSchema）。
 * 历史数据（6 版迁移前入库）summary / keyPlotPoints 为 null，展示空占位。
 */
export function OutlineNodeCard({
  node,
  novelId,
  hasChapters = false,
  onPlanChapters,
  document,
  styleEnabled = false,
  onChangeDocumentStatus,
  onSaveDocumentContent,
  onRevisionSaved,
  versions,
  pendingReview,
  onResumeReview,
  onAbandonReview,
  castNames,
  staleMigrations,
  writing = false,
  writeProgress,
  writeSession,
  onWriteChapter,
  onRegenerateChapter,
  foreshadows,
}: OutlineNodeCardProps) {
  const legacy = node.summary === null || node.keyPlotPoints === null;
  /** 本章是否处于正文编辑态（仅章卡自身的界面状态；草稿文本在草稿仓） */
  const [editing, setEditing] = useState(false);
  /** 已定位的原文区间（按锚点核对后的位置，不用短引二次搜索——避免跳到别处同款短引） */
  const [focusedQuote, setFocusedQuote] = useState<{
    documentId: string; revision: number | undefined; content: string; start: number; end: number;
  }>();
  const quoteMark = useRef<HTMLElement | null>(null);
  const prose = document?.content ?? "";
  const quote = focusedQuote && focusedQuote.documentId === document?.id
    && focusedQuote.revision === document.revision && focusedQuote.content === prose ? focusedQuote : undefined;
  useEffect(() => {
    if (quote) quoteMark.current?.scrollIntoView({ block: "center" });
    else if (focusedQuote) setFocusedQuote(undefined);
  }, [quote, focusedQuote]);
  const showEntry = node.type === "act" && !hasChapters && onPlanChapters !== undefined;
  const session = writeSession ?? (writing && writeProgress ? {
    novelId: "", chapterNodeId: node.id, status: "running" as const, replacing: !!document,
    startedAt: Date.now(), progress: writeProgress, reports: writeProgress.report ? [writeProgress.report] : [],
  } : undefined);
  const targetActive = isWriting(session);
  const missingCast = node.cast?.length === 0 && !pendingReview;
  const showWriteEntry = node.type === "chapter" && !document && onWriteChapter !== undefined;
  const showProgress = node.type === "chapter" && (session !== undefined || showWriteEntry);
  const showRegenEntry = node.type === "chapter" && document !== undefined && onRegenerateChapter !== undefined
    && !targetActive && !pendingReview && session?.status !== "failed" && !editing;
  /** 正文编辑入口不可用时的原因（null = 可编辑）：已发布 / 文件缺失 / 本章生成中 */
  const editBlockReason = document === undefined ? null
    : document.status === "published" ? "已发布的正文不可编辑；把正文状态改为「定稿」后可编辑"
    : document.content === null ? "正文文件缺失或已被移动，无法编辑"
    : targetActive || pendingReview ? "正文校审完成后可编辑"
    : null;
  const showEditEntry = node.type === "chapter" && document !== undefined
    && (onSaveDocumentContent !== undefined || onRevisionSaved !== undefined) && novelId !== undefined && !editing;

  return (
    <>
      {showProgress ? <ChapterWritingProgress chapterName={node.name} session={session}
        disabled={(writing && !targetActive) || node.summary === null || editing || missingCast}
        disabledReason={missingCast ? "缺少完整登场名单，无法生成正文" : node.summary === null ? "缺少章节概述"
          : editing ? "正文编辑中，请先完成编辑" : undefined}
        currentIssueCount={document?.issues?.filter(issue => issue.status === "closed").length}
        onStart={showWriteEntry ? onWriteChapter : undefined}
        onRetry={onResumeReview ?? (document ? onRegenerateChapter : onWriteChapter)}
        {...(pendingReview && onAbandonReview ? { onAbandon: onAbandonReview } : {})} /> : null}
      <section className="viewcard">
        <p className="card-label">梗概</p>
        {node.summary ? (
          <p className="outline-summary">{node.summary}</p>
        ) : (
          <p className="dim">（暂无梗概——旧数据未入库内容）</p>
        )}
      </section>
      {node.type === "act" ? (
        <section className="viewcard">
          <p className="card-label">关键情节点</p>
          {node.keyPlotPoints ? (
            <ol className="plot-list">
              {node.keyPlotPoints.map((point, index) => (
                <li key={index}>{point}</li>
              ))}
            </ol>
          ) : (
            <p className="dim">（暂无关键情节点——旧数据未入库内容）</p>
          )}
        </section>
      ) : null}
      {node.type === "chapter" && castNames && castNames.length > 0 ? (
        <section className="viewcard">
          <p className="card-label">
            <Drama className="ic" aria-hidden />
            登场人物
          </p>
          {node.cast?.length ? node.cast.map(c => (
            <p className="outline-summary" key={c.characterId}><strong>{c.name}</strong> · {c.role}</p>
          )) : <p className="outline-summary">{castNames.join("、")}</p>}
        </section>
      ) : null}
      {node.type === "chapter" && document ? (
        <section className="viewcard">
          <div className="chapter-document-header">
            <p className="card-label">
              正文{document.revision ? ` · 第 ${document.revision} 版` : ""} · 约 {document.wordCount} 字
              {document.styleScore !== null && styleEnabled ? ` · 文风评分 ${document.styleScore} 分` : ""}
              {editing ? " · 编辑中" : ""}
            </p>
            <div className="chapter-document-tools">
              {showEditEntry ? (
                <button
                  type="button"
                  disabled={editBlockReason !== null}
                  title={editBlockReason ?? "修改本章正文：自动暂存，⌘S / Ctrl+S 立即暂存"}
                  onClick={() => setEditing(true)}
                >
                  <Pencil className="ic" aria-hidden />
                  编辑正文
                </button>
              ) : null}
              {onChangeDocumentStatus ? <ChapterDocumentStatus key={document.id}
                status={document.status} disabled={targetActive || editing} onChange={onChangeDocumentStatus} /> : null}
            </div>
          </div>
          {/* 横幅只在未编辑时显示：编辑中的保存状态由编辑器自己的状态行表达 */}
          {editing ? null : (
            <DocumentDraftBanner documentId={document.id} onContinue={() => setEditing(true)} />
          )}
          {editing && novelId && onRevisionSaved && window.agent.editDocumentRevision ? (
            <ChapterRevisionEditor key={document.id} novelId={novelId} document={document}
              onSaved={onRevisionSaved} onFinished={() => setEditing(false)} />
          ) : editing && novelId !== undefined && onSaveDocumentContent !== undefined ? (
            <ChapterDocumentEditor
              novelId={novelId}
              document={document}
              onSave={onSaveDocumentContent}
              onFinished={() => setEditing(false)}
            />
          ) : (
            <>
              {staleMigrations && staleMigrations.length > 0 ? (
                <p className="cast-stale">
                  <TriangleAlert className="ic" aria-hidden />
                  登场角色的迁移计划已更新（
                  {staleMigrations
                    .map((m) => `${m.name} ${m.fieldLabel} 第 ${m.sequence} 条`)
                    .join("、")}
                  ）——本章正文生成于该计划确认之前，如需保持一致建议「重新生成」
                </p>
              ) : null}
              {document.content ? (
                <div className="prose-content">{quote ? <>
                  {prose.slice(0, quote.start)}<mark ref={quoteMark}>{prose.slice(quote.start, quote.end)}</mark>{prose.slice(quote.end)}
                </> : prose}</div>
              ) : (
                <p className="dim">（正文文件缺失或已被移动）</p>
              )}
            </>
          )}
        </section>
      ) : null}
      {document && novelId && versions && versions.length > 1 && onRevisionSaved && window.agent.documentHistory ? (
        <section className="viewcard">
          <ChapterVersionHistory key={document.id} novelId={novelId} document={document}
            versions={versions} disabled={editing || Boolean(pendingReview) || targetActive || document.status === "published"}
            onChanged={onRevisionSaved} />
        </section>
      ) : null}
      {document?.issues?.some(issue => issue.status === "closed") ? (
        <section className="viewcard">
          <p className="card-label">待人工处理 · {document.issues.filter(issue => issue.status === "closed").length} 项</p>
          {document.issues.filter(issue => issue.status === "closed").map(issue => (
            <details key={issue.id}>
              <summary>{issue.description}</summary>
              <p>{issue.reason ?? issue.guidance}</p>
              {issue.evidence.map((evidence, index) => {
                const quote = evidence.source === "prose" ? evidence.anchor.quote : evidence.quote;
                // 按锚点核对原位置：原位置已变时不猜跳转（避免跳到别段的同款短引）
                const located = evidence.source === "prose" && !editing
                  ? locateQuote(prose, evidence.anchor, document)
                  : undefined;
                return <blockquote key={index}>{quote}
                  {located?.kind === "located" ? <button type="button" onClick={() => setFocusedQuote({
                    documentId: document.id, revision: document.revision, content: prose,
                    start: located.start, end: located.end,
                  })}>定位原文</button> : null}
                  {located?.kind === "moved" ? <span className="dim">（原位置已变化，无法精确定位）</span> : null}
                  {located?.kind === "changed" ? <span className="dim">（正文已改动，原句不在当前正文中）</span> : null}
                </blockquote>;
              })}
              <p className="dim">第 {issue.closedRevision} 版转人工处理。可在编辑正文时标记已修复。</p>
            </details>
          ))}
        </section>
      ) : null}
      {node.type === "chapter" && foreshadows && foreshadows.length > 0 ? (
        <section className="viewcard">
          <p className="card-label">伏笔</p>
          {foreshadows.map((f) => (
            <p key={f.key} className="outline-summary">
              [{f.badge}] {f.surfaceAction} ⇢ {f.hiddenTruth}（注意度 {f.attentionLevel}
              {f.characterNames.length > 0 ? `，服务：${f.characterNames.join("、")}` : ""}）
            </p>
          ))}
        </section>
      ) : null}
      {showEntry ? (
        <div className="act-actions">
          <button
            className={legacy ? undefined : "primary"}
            disabled={legacy}
            title={legacy ? "旧数据未入库幕梗概/关键情节点，无法规划章节" : undefined}
            onClick={onPlanChapters}
          >
            <ListOrdered className="ic" aria-hidden />
            规划本幕章节
          </button>
        </div>
      ) : null}
      {showRegenEntry ? (
        <div className="act-actions">
          <button
            disabled={writing || missingCast}
            title={missingCast ? "缺少完整登场名单，无法重新生成" : writing ? "正文生成中…" : "重新生成并覆盖现有正文（会先弹出确认）"}
            onClick={onRegenerateChapter}
          >
            <RefreshCw className="ic" aria-hidden />
            {writing ? "其他章节正在生成…" : "重新生成"}
          </button>
        </div>
      ) : null}
    </>
  );
}
