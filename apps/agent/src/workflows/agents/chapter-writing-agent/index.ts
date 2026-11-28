import { generateObject, generateText, NoObjectGeneratedError, type LanguageModelUsage } from "ai";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import type {
  ReviewReport,
  WriteProgressPhase,
  Document,
  WritingPrefsOverride,
} from "@novel/shared";
import { resolveChapterLength, resolveStylePassScore } from "@novel/shared";
import type { SessionCancellation } from "../../../agents/cancellation";
import type { UiChannel } from "../../../ui/channel";
import { getWritingModel } from "../../../providers/writing-model";
import { getReviewModel } from "../../../providers/review-model";
import { resolveSystemWritingPrefs } from "../../../providers/writing-prefs";
import { getDefaultNovelStore, type NovelStore } from "../../../state/novel-store";
import { getDefaultOutlineStore, type OutlineStore } from "../../../state/outline-store";
import { getDefaultWorldviewStore, type WorldviewStore } from "../../../state/worldview-store";
import { getDefaultCharacterStore, type CharacterStore } from "../../../state/character-store";
import { getDefaultDocumentStore, type DocumentStore } from "../../../state/document-store";
import { getDefaultStyleReferenceStore, type StyleReferenceStore } from "../../../state/style-reference-store";
import { getDefaultForeshadowStore, type ForeshadowStore } from "../../../state/foreshadow-store";
import {
  getDefaultCharacterMigrationStore,
  type CharacterMigrationStore,
} from "../../../state/migration-store";
import { buildChapterForeshadowContext } from "./foreshadow-context";
import {
  buildCharacterStateContext,
  buildNeighborChapterContext,
} from "./chapter-context";
import {
  MAX_REVIEW_ROUNDS,
  buildReviewMaterials,
  type ChapterReviewContext,
  type PendingReview,
  reviewChapter,
} from "./chapter-review";
import { applyChapterPatch, chapterPatchSchema, indexDraft, InvalidChapterPatch } from "./chapter-patch";
import { OUTPUT_DIR } from "../../../output/outline-writer";
import {
  buildChapterDocumentPath,
  countWords,
  removeDocumentArtifact,
  resolveArtifactPath,
  writeDocumentArtifact,
} from "../../../output/document-writer";

/** 联合审校完成及保存时携带稿件报告。 */
export interface WriteProgressEvent {
  chapterNodeId: string;
  round: number;
  totalRounds: number;
  phase: WriteProgressPhase;
  /** 会话开始时解析的生效文风合格线，与审核判定同源 */
  stylePassScore: number;
  report?: ReviewReport;
  note?: string;
}

/** 每次返回用量的模型调用诊断摘要；供应商未提供的 token 计数保留 null。 */
export interface WriteChapterUsage {
  novelId: string;
  chapterNodeId: string;
  round: number;
  phase: "drafting" | "revising" | "reviewing";
  provider: string;
  modelId: string;
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
}

export interface WriteChapterOptions {
  /** 交互通道（终端 / 协议 / 测试替身），业务交互的唯一出口 */
  channel: UiChannel;
  /** 目标小说创作 ID */
  novelId: string;
  /** 目标章的 outlines 表节点 ID */
  chapterNodeId: string;
  /** 宿主停止时取消模型调用并保护现有正文。 */
  cancellation?: SessionCancellation;
  /** 写作模型实例；缺省 getWritingModel()（按 WRITING_MODEL_PROVIDER 所选接口类型调用对应官方 SDK，测试注入替身） */
  model?: LanguageModelV4;
  /** 联合审校模型实例；缺省 getReviewModel()——REVIEW_MODEL_* 三项齐全
   *  时为独立校审模型，任一未配置回落 Agent 会话模型（配置了独立写作模型时天然「他评」） */
  reviewModel?: LanguageModelV4;
  /** 流程进度回调（headless 映射为 write-progress 协议消息；CLI / 测试可不传） */
  onProgress?: (event: WriteProgressEvent) => void;
  /** 初稿、补丁和审校的用量与耗时，由入口记录诊断；不发送到 UI、不包含正文或密钥。 */
  onUsage?: (event: WriteChapterUsage) => void;
  /** 正文产物根目录；缺省 output（NOVEL_OUTPUT_DIR，协议模式下宿主传绝对路径），测试注入临时目录 */
  outputDir?: string;
  /** 系统级写作偏好（章节篇幅 + 文风合格线的系统设置）；缺省读环境变量
   *  NOVEL_CHAPTER_LENGTH_MIN/MAX + NOVEL_STYLE_PASS_SCORE（客户端 childEnv 注入），测试注入替身 */
  systemWritingPrefs?: WritingPrefsOverride;
  novelStore?: NovelStore;
  outlineStore?: OutlineStore;
  worldviewStore?: WorldviewStore;
  characterStore?: CharacterStore;
  documentStore?: DocumentStore;
  /** 参考文风库；缺省 getDefaultStyleReferenceStore()，测试注入替身 */
  styleReferenceStore?: StyleReferenceStore;
  /** 伏笔库；缺省 getDefaultForeshadowStore()，测试注入替身 */
  foreshadowStore?: ForeshadowStore;
  /** 角色迁移库（本章角色状态与迁移阶段解析）；缺省 getDefaultCharacterMigrationStore() */
  migrationStore?: CharacterMigrationStore;
}

export interface WriteChapterResult {
  novelId: string;
  chapterNodeId: string;
  chapterName: string;
  documentId: string;
  wordCount: number;
}

/** 报告 → 一行摘要（notify 文案用）：内容 N 处、文风 X 分（或无文风要求）、自洽 M 处 */
function describeReport(report: ReviewReport): string {
  const styleText = report.style.skipped
    ? "无文风要求"
    : report.style.score === null ? "文风依据不足" : `文风 ${report.style.score} 分`;
  return `内容 ${report.content.issues.length} 处、${styleText}、自洽 ${report.consistency.issues.length} 处`;
}

/** SDK 会把部分缺失计数归零，诊断需用原始字段区分未知与真实的 0；raw 不进入日志。 */
function reportedWritingUsage(usage?: LanguageModelUsage) {
  const counts = {
    inputTokens: usage?.inputTokens ?? null,
    outputTokens: usage?.outputTokens ?? null,
    cacheReadTokens: usage?.inputTokenDetails.cacheReadTokens ?? null,
    cacheWriteTokens: usage?.inputTokenDetails.cacheWriteTokens ?? null,
  };
  const raw = usage?.raw;
  if (!raw) return counts;
  const details = raw.prompt_tokens_details;
  const cacheRead = details !== null && typeof details === "object" && "cached_tokens" in details ? details.cached_tokens : undefined;
  const cacheWrite = details !== null && typeof details === "object" && "cache_write_tokens" in details ? details.cache_write_tokens : undefined;
  const fields = {
    inputTokens: [raw.prompt_tokens, raw.input_tokens],
    outputTokens: [raw.completion_tokens, raw.output_tokens],
    cacheReadTokens: [raw.prompt_cache_hit_tokens, raw.cache_read_input_tokens, cacheRead],
    cacheWriteTokens: [raw.cache_creation_input_tokens, cacheWrite],
  };
  for (const key of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
    if (!fields[key].some(value => typeof value === "number")) counts[key] = null;
  }
  return counts;
}

/**
 * 生成初稿，联合审校并定点修订，每次有效补丁合并后复核整章。
 * 写入已审稿与库内元数据；重新生成在事务提交后清理旧文件。
 */
export async function writeChapter(options: WriteChapterOptions): Promise<WriteChapterResult> {
  const { channel, novelId, chapterNodeId, cancellation } = options;
  const abortSignal = cancellation?.signal;
  cancellation?.throwIfCancelled();
  const novelStore = options.novelStore ?? getDefaultNovelStore();
  const outlineStore = options.outlineStore ?? getDefaultOutlineStore();
  const worldviewStore = options.worldviewStore ?? getDefaultWorldviewStore();
  const characterStore = options.characterStore ?? getDefaultCharacterStore();
  const documentStore = options.documentStore ?? getDefaultDocumentStore();
  const styleReferenceStore = options.styleReferenceStore ?? getDefaultStyleReferenceStore();
  const foreshadowStore = options.foreshadowStore ?? getDefaultForeshadowStore();
  const migrationStore = options.migrationStore ?? getDefaultCharacterMigrationStore();
  const outputDir = options.outputDir ?? OUTPUT_DIR;

  const novel = novelStore.getNovel(novelId);
  if (!novel) {
    throw new Error(`小说不存在，无法生成正文：${novelId}`);
  }

  // 写作偏好生效值：小说级（novels 行）> 系统级（环境变量，客户端设置注入）> 内置默认
  //（篇幅 2000~3000 / 文风合格线 80）；篇幅 min/max 为整体覆盖，半设/乱序的级防御性跳过
  const systemWritingPrefs = options.systemWritingPrefs ?? resolveSystemWritingPrefs();
  const chapterLength = resolveChapterLength(novel, systemWritingPrefs);
  const stylePassScore = resolveStylePassScore(novel, systemWritingPrefs);

  const chapter = outlineStore.getOutlineNode(chapterNodeId);
  if (!chapter || chapter.novelId !== novelId) {
    throw new Error(`章节节点不存在或不属于该小说：${chapterNodeId}`);
  }
  if (chapter.node.type !== "chapter") {
    throw new Error(`所选节点不是章（类型为 ${chapter.node.type}），无法生成正文：${chapter.node.name}`);
  }
  if (chapter.node.summary === null) {
    throw new Error(`章「${chapter.node.name}」缺少剧情概述（旧数据未入库内容），无法生成正文`);
  }

  const act = chapter.node.parentId ? outlineStore.getOutlineNode(chapter.node.parentId) : undefined;
  if (!act || act.node.type !== "act") {
    throw new Error(`章「${chapter.node.name}」缺少所属幕节点，无法组装写作上下文`);
  }
  const part = act.node.parentId ? outlineStore.getOutlineNode(act.node.parentId) : undefined;
  if (!part || part.node.type !== "part") {
    throw new Error(`章「${chapter.node.name}」缺少所属部节点，无法组装写作上下文`);
  }

  // 一章一份：已有正文走重生成路径（覆盖替换——同事务换库行、提交后清理旧文件），
  // 无正文走首次生成；两条路径的生成与校验流程完全一致
  const existing = documentStore.getDocumentByChapter(chapterNodeId);
  const isRegen = existing !== undefined;

  const storedWorldview = worldviewStore.getWorldview(novelId);
  if (!storedWorldview) {
    throw new Error("该小说世界观未确认（库中无记录），无法生成正文");
  }

  // 前后章衔接：按**全书章序**解析（覆盖跨幕衔接）——上一章正文可用且不超预算时纳入，
  // 否则回退概述；下一章只取概述（不抢写其情节）
  const neighbors = buildNeighborChapterContext({
    novelId,
    chapterNodeId,
    outlineStore,
    documentStore,
    outputDir,
  });

  // 参考文风（可选增强，不阻塞生成）：只注入启用的样本，全部停用或未添加时零注入零通知
  const enabledStyles = styleReferenceStore
    .listStyleReferences(novelId)
    .filter((stored) => stored.styleReference.enabled);

  // 登场角色状态与迁移阶段（章节规划确认时绑定到章节点 character_ids）：基准卡 +
  // 已结束迁移组成该章角色参考；进行中 / 结束章的变化作为独立计划块传入（不让目标新值
  // 提前覆盖既有特征）。未绑定（null，旧数据）或绑定角色均已不在库时回退全库注入并 notify
  const characterContext = buildCharacterStateContext({
    novelId,
    chapterNodeId,
    characterStore,
    migrationStore,
    outlineStore,
    castIds: chapter.node.characterIds,
  });
  if (characterContext.fallbackToLibrary) {
    channel.notify("🎭 本章未绑定登场角色（旧数据），已回退注入全库角色参考");
  }

  // 本章伏笔（可选增强，不阻塞生成）：绑定到本章的伏笔——登场注入卡片、回收注入卡片
  // + 登场章上下文（正文优先、概述兜底、预算护栏，详见 foreshadow-context.ts）；
  // 同一份 lines 同时进写作 prompt 与校验 ①（校验所见即写作者所见）
  const foreshadowContext = buildChapterForeshadowContext({
    novelId,
    chapterNodeId,
    foreshadowStore,
    outlineStore,
    documentStore,
    characterStore,
    outputDir,
  });
  const hasForeshadows = foreshadowContext.lines.length > 0;

  // 条件附加要求（伏笔/文风）编号顺延，末条固定「只输出正文文本」——无附加条时与既有形态一致
  const extraRequirements: string[] = [];
  if (characterContext.planCount > 0) {
    extraRequirements.push(
      "本章角色变化按【本章角色变化计划】推进：进行中的人物属性变化呈现渐变过程、标「本章完成」的人物属性在本章内完成转变，不得提前呈现目标状态的全部特征，也不得让角色凭空声称此前未发生的事；作者创作指导仅约束创作方向，方案调整完成不表示结局事件已经发生；",
    );
  }
  if (hasForeshadows) {
    extraRequirements.push(
      "本章如有登场伏笔，按注意度控制显隐程度、自然带出不刻意；如有回收伏笔，按每条标注的回收阶段呼应登场细节：阶段回收保留核心真相，最终回收必须在本章揭露完整真相并收尾，解释表面行为与真相的联系，不得留待后章；对明确标为最终回收的伏笔，最终收尾要求优先于概述中推迟揭露或继续悬置的描述，其余情节仍遵循概述；不要复述登场原文；",
    );
  }
  if (enabledStyles.length > 0) {
    extraRequirements.push(
      "模仿参考文风样本的叙事语言、句式节奏与描写风格，但不抄袭其具体情节与专有名词；",
    );
  }

  channel.notify(
    `${isRegen ? "🔄 重新生成中（将覆盖现有正文）" : "✍️ 正文生成中"}（《${novel.name ?? "未命名小说"}》· ${chapter.node.name}，写作模型）…`,
  );
  // 小说级偏好已生效时通报（确认覆盖确实生效；未设置时零通知，默认路径无噪音）
  if (novel.chapterLengthMin !== null && novel.chapterLengthMax !== null) {
    channel.notify(`📏 本小说篇幅偏好：约 ${chapterLength.min}~${chapterLength.max} 字（覆盖系统设置）`);
  }
  if (novel.stylePassScore !== null) {
    channel.notify(`📏 本小说文风合格线：${stylePassScore} 分（覆盖系统设置）`);
  }
  if (characterContext.planCount > 0) {
    channel.notify(
      `🎭 本章角色变化计划：${characterContext.planCount} 条（进行中 / 本章完成，共 ${characterContext.characterCount} 名登场角色）`,
    );
  }
  if (hasForeshadows) {
    channel.notify(
      `🔮 本章伏笔：登场 ${foreshadowContext.appearCount} 条、回收 ${foreshadowContext.recoverCount} 条` +
        (foreshadowContext.degradedCount > 0
          ? `（${foreshadowContext.degradedCount} 条登场章正文缺失或超预算，以概述代替）`
          : ""),
    );
  }
  if (enabledStyles.length > 0) {
    channel.notify(
      `🖋️ 本次参考文风：${enabledStyles.map((stored) => stored.styleReference.name).join("、")}`,
    );
  }

  const model = options.model ?? getWritingModel();
  // 审校优先独立校审模型（REVIEW_MODEL_* 三项齐全），未配齐整体回落 Agent 会话模型
  const reviewModel = options.reviewModel ?? getReviewModel();
  const { onProgress } = options;

  // 写作和审校共享相同的小说与相关部/幕资料，避免两处独立拼装漂移。
  const novelLines: string[] = [
    "【小说】",
    `书名：${novel.name ?? "未命名小说"}`,
    novel.description ? `一句话简介：${novel.description}` : null,
    novel.narrativePov
      ? `叙事视角：${novel.narrativePov}（正文叙述全程保持该视角——人称与信息范围不得中途漂移，限知视角不得写出视角内角色不可知的信息）`
      : null,
  ].filter((line): line is string => line !== null);
  const outlineLines: string[] = [
    "【所属部】",
    `${part.node.name}：${part.node.summary ?? "（缺部梗概）"}`,
    "",
    "【所属幕】",
    `${act.node.name}：${act.node.summary ?? "（缺幕梗概）"}`,
    act.node.keyPlotPoints ? `幕关键情节点：${act.node.keyPlotPoints.join("；")}` : null,
  ].filter((line): line is string => line !== null);

  // 初稿资料与要求只组装一次，后续严格追加消息，保留完整请求前缀。
  const initialPrompt = [
    "你是一位经验丰富的小说作者，请依据下面的资料把指定章节的剧情概述扩写为小说正文。",
    "",
    ...novelLines,
    "",
    "【世界观】",
    JSON.stringify(storedWorldview.worldview),
    "",
    ...(characterContext.lines.length > 0 ? characterContext.lines : ["【登场角色参考】", "（暂无入库角色）"]),
    "",
    ...outlineLines,
    "",
    "【本章】",
    `${chapter.node.name}：${chapter.node.summary}`,
    "",
    neighbors.previous
      ? `【上一章（衔接其结尾，不要重复叙述）】\n${neighbors.previous.name}：${neighbors.previous.summary ?? "（无概述）"}` +
        (neighbors.previousProse
          ? `\n上一章正文（衔接其收束，不要照抄）：\n${neighbors.previousProse}`
          : "")
      : null,
    neighbors.next
      ? `【下一章（为其留出衔接空间，不要抢写其情节）】\n${neighbors.next.name}：${neighbors.next.summary ?? "（无概述）"}`
      : null,
    // 本章伏笔插在下一章块之后、参考文风之前：核心叙事上下文区，长样本文风仍留尾部
    ...(hasForeshadows ? ["", ...foreshadowContext.lines] : []),
    // 参考文风放 prompt 尾部：不把世界观/角色/本章概述等核心上下文推远，且紧邻风格指令
    ...(enabledStyles.length > 0
      ? [
          "",
          "【参考文风】",
          enabledStyles
            .map((stored) => `（${stored.styleReference.name}）\n${stored.styleReference.content}`)
            .join("\n\n"),
        ]
      : []),
    "",
    "写作要求：",
    "1. 依据本章剧情概述展开正文，可合理补充场景、对话与细节，但不得偏离概述的情节走向；",
    "2. 承接上一章结尾（如有），并为下一章留出衔接空间（如有）；",
    "3. 场景化叙述、张弛有度，对话自然贴合各角色性格；",
    "4. 严格遵守世界观禁忌（taboos）；",
    `5. 篇幅约 ${chapterLength.min}~${chapterLength.max} 字；`,
    ...extraRequirements.map((text, i) => `${6 + i}. ${text}`),
    `${6 + extraRequirements.length}. 只输出正文文本：不要章节标题、不要任何说明或元信息。`,
  ]
    .filter((line): line is string => line !== null)
    .join("\n");

  const reviewContext: ChapterReviewContext = {
    chapterName: chapter.node.name,
    summary: chapter.node.summary ?? "",
    novelLines,
    outlineLines,
    worldview: storedWorldview.worldview,
    foreshadowLines: foreshadowContext.lines,
    characterLines: characterContext.lines,
    styleSamples: enabledStyles.map(({ styleReference: { name, content } }) => ({ name, content })),
    stylePassScore,
  };
  let round = 1;
  const progress = (phase: WriteProgressPhase, report?: ReviewReport, note?: string) => onProgress?.({
    chapterNodeId, round, totalRounds: MAX_REVIEW_ROUNDS, phase, stylePassScore,
    ...(report ? { report } : {}), ...(note ? { note } : {}),
  });
  function recordUsage(phase: WriteChapterUsage["phase"], caller: LanguageModelV4, startedAt: number, usage?: LanguageModelUsage) {
    options.onUsage?.({
      novelId, chapterNodeId, round, phase, provider: caller.provider, modelId: caller.modelId,
      durationMs: Math.round(performance.now() - startedAt), ...reportedWritingUsage(usage),
    });
  }

  progress("drafting");
  cancellation?.throwIfCancelled();
  const startedAt = performance.now();
  const initial = await generateText({
    model,
    abortSignal,
    messages: [{ role: "user", content: initialPrompt }],
    providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
  });
  cancellation?.throwIfCancelled();
  recordUsage("drafting", model, startedAt, initial.usage);
  if (!initial.text.trim()) throw new Error("写作模型返回了空正文，请稍后重试");

  async function inspect(draft: ReturnType<typeof indexDraft>, pending?: PendingReview) {
    progress("reviewing");
    cancellation?.throwIfCancelled();
    const startedAt = performance.now();
    const result = await reviewChapter(reviewContext, draft, reviewModel, usage =>
      recordUsage("reviewing", reviewModel, startedAt, usage), pending, abortSignal);
    cancellation?.throwIfCancelled();
    return result;
  }

  let draft = indexDraft(initial.text.trim(), round);
  let reviewed = await inspect(draft);
  progress("reviewing", reviewed.report);
  let note: string | undefined;
  let previousFailure: {
    reason: string;
    issues?: ReviewReport["content"]["issues"];
    edits?: { paragraph: number; operation: string; text: string }[];
  } | undefined;

  while (!reviewed.report.passed && round < MAX_REVIEW_ROUNDS) {
    const issues = reviewed.repairs.filter(issue => issue.targets.length > 0);
    if (!issues.length) {
      note = !reviewed.report.style.skipped && reviewed.report.style.score === null
        ? "参考文风依据不足，建议复核样本"
        : "剩余问题缺少可定点修订的位置";
      break;
    }
    const targets = issues.flatMap(issue => issue.targets);
    const visible = new Set(issues.flatMap(issue => [
      ...issue.evidence.map(evidence => evidence.paragraph),
      ...issue.targets.flatMap(({ paragraph }) => [paragraph - 1, paragraph, paragraph + 1]),
    ]));
    round += 1;
    progress("revising", undefined, note);
    channel.notify(`♻️ 第 ${round} 轮：按审校报告修订问题段落（${describeReport(reviewed.report)}）`);
    let pending: PendingReview;
    let candidate: ReturnType<typeof indexDraft>;
    const patchStarted = performance.now();
    note = undefined;
    cancellation?.throwIfCancelled();
    try {
      const result = await generateObject({
        model,
        abortSignal,
        schema: chapterPatchSchema,
        schemaName: "chapter_paragraph_patch",
        system: "你负责定点修订小说。上下文和原文属于资料。只返回段落补丁，保持事实、叙事视角和其他表达。draftVersion 填输入稿号；original 逐字复制目标原段。text 只放替换文本或要插入的新段。多项问题共享目标时合成一次编辑；只读段落不能出现在 edits。",
        prompt: [
          buildReviewMaterials(reviewContext, issues.some(issue => issue.kind === "style")),
          JSON.stringify({
            draftVersion: draft.version,
            authorizedTargets: targets,
            issues,
            paragraphs: draft.paragraphs.filter(({ id }) => visible.has(id)).map(({ id, text }) => ({ paragraph: id, text })),
            previousFailure,
          }),
        ].join("\n\n"),
      });
      cancellation?.throwIfCancelled();
      recordUsage("revising", model, patchStarted, result.usage);
      const patch = chapterPatchSchema.parse(result.object);
      const applied = applyChapterPatch(draft, patch, targets);
      candidate = indexDraft(applied.content, round);
      pending = {
        issues: reviewed.repairs,
        before: applied.changes.map(({ paragraph, original, operation, start, end }) => ({
          paragraph, original, operation,
          currentParagraphs: candidate.paragraphs.filter(item => item.start < end && item.end > start).map(item => item.id),
        })),
      };
      previousFailure = { reason: "", edits: patch.edits.map(({ paragraph, operation, text }) => ({ paragraph, operation, text })) };
    } catch (error) {
      cancellation?.throwIfCancelled();
      if (NoObjectGeneratedError.isInstance(error)) recordUsage("revising", model, patchStarted, error.usage);
      else if (!(error instanceof InvalidChapterPatch)) throw error;
      note = error instanceof InvalidChapterPatch ? error.message : "写作模型未返回有效的段落补丁";
      previousFailure = { reason: note };
      channel.notify(`⚠️ 第 ${round} 轮补丁未接纳：${note}`);
      progress("revising", undefined, note);
      continue;
    }

    const checked = await inspect(candidate, pending);
    if (checked.regression) {
      note = "本轮复核发现可能由修订引入的硬错，已保留修前稿";
      previousFailure = {
        ...previousFailure, reason: note,
        issues: [...checked.report.content.issues, ...checked.report.consistency.issues],
      };
      channel.notify(`⚠️ 第 ${round} 轮：${note}`);
      progress("reviewing", { ...checked.report, rejected: true }, note);
      continue;
    }
    draft = candidate;
    reviewed = checked;
    previousFailure = undefined;
    progress("reviewing", reviewed.report);
  }

  const { content } = draft;
  const { report } = reviewed;
  if (report.passed) {
    channel.notify(`✅ 校验通过（第 ${report.round} 轮）：${describeReport(report)}`);
  } else {
    note ??= "修订次数已用完，仍有未达标项";
    channel.notify(`⚠️ 保存第 ${report.round} 轮稿件供复核（${describeReport(report)}）：${note}`);
  }
  progress("saving", report, note);
  cancellation?.throwIfCancelled();

  // 正文落盘（<小说ID>/部名/章名层级，顶层文件夹即创作 ID），file_path 落库为绝对
  // 路径（用户中途更换输出目录后旧正文仍指向真实位置）；库绑定失败时回滚删除文件
  const relativePath = buildChapterDocumentPath(
    {
      novelId,
      partName: part.node.name,
      chapterName: chapter.node.name,
    },
    outputDir,
  );
  const filePath = resolveArtifactPath(relativePath, outputDir);
  let document: Document;
  try {
    writeDocumentArtifact(relativePath, content, outputDir);
  } catch (error) {
    // 文件未写成，无回滚可做；包一层可读上下文（目录不可写 / 磁盘故障）供 fatal error 直达用户
    throw new Error(
      `正文文件写入失败——输出目录不可写或磁盘故障（${outputDir}）：${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  try {
    // 重生成走覆盖替换（单事务删旧行插新行），首次生成走既有保存
    document = isRegen
      ? documentStore.replaceChapterDocument(novelId, chapterNodeId, filePath, countWords(content))
      : documentStore.saveChapterDocument(novelId, chapterNodeId, filePath, countWords(content));
  } catch (error) {
    removeDocumentArtifact(relativePath, outputDir);
    throw error;
  }
  // 库事务已提交：清理旧正文文件——路径相同（旧文件本就缺失的孤儿行）时跳过，防误删新文件；
  // removeDocumentArtifact 幂等，旧文件已被手工移走时静默
  if (isRegen && existing && existing.filePath !== document.filePath) {
    removeDocumentArtifact(existing.filePath, outputDir);
  }
  channel.notify(`✍️ 正文已保存：${relativePath}（约 ${document.wordCount} 字）`);
  return {
    novelId,
    chapterNodeId,
    chapterName: chapter.node.name,
    documentId: document.id,
    wordCount: document.wordCount,
  };
}
