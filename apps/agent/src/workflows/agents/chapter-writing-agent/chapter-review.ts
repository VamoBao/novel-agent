import { generateObject, type LanguageModelUsage } from "ai";
import { z } from "zod";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { reviewIssueKindSchema, type ReviewReport } from "@novel/shared";
import { targetSchema, type Draft, type EditTarget } from "./chapter-patch";

export const MAX_REVIEW_ROUNDS = 3;

interface StyleSample {
  name: string;
  content: string;
}

export interface ChapterReviewContext {
  chapterName: string;
  summary: string;
  novelLines: string[];
  outlineLines: string[];
  worldview: unknown;
  foreshadowLines: string[];
  characterLines: string[];
  styleSamples: StyleSample[];
  stylePassScore: number;
}

const evidenceSchema = z.object({
  paragraph: z.number().int().positive(),
  quote: z.string().trim().min(1).max(160),
});
const issueDetails = z.object({
  description: z.string().trim().min(1),
  suggestion: z.string().trim().min(1),
  acceptance: z.string().trim().min(1),
  evidence: z.array(evidenceSchema).min(1),
  targets: z.array(targetSchema),
  scope: z.enum(["local", "missing", "global"]),
  requirement: z.string().nullable(),
});
const hardIssue = issueDetails.extend({
  kind: reviewIssueKindSchema,
  origin: z.enum(["existing", "introduced", "uncertain"]),
});
const styleDimension = z.object({
  score: z.union([z.literal(40), z.literal(60), z.literal(80), z.literal(90), z.literal(100)]).nullable(),
  rationale: z.string().trim().min(1),
  evidence: evidenceSchema.nullable(),
  sample: z.number().int().positive().nullable(),
  sampleQuote: z.string().trim().min(1).max(160).nullable(),
});
const reviewSchema = z.object({
  content: z.array(hardIssue),
  consistency: z.array(hardIssue),
  style: z.object({
    language: styleDimension,
    rhythm: styleDimension,
    description: styleDimension,
    issues: z.array(issueDetails),
  }).nullable(),
  checks: z.array(z.object({
    id: z.number().int().positive(),
    evidence: evidenceSchema,
    issueIndex: z.number().int().positive().nullable(),
  })),
});

type HardIssue = z.infer<typeof hardIssue>;
type IssueDetails = z.infer<typeof issueDetails>;

export interface RepairIssue extends IssueDetails {
  id: number;
  kind: HardIssue["kind"] | "style";
}

export interface PendingReview {
  issues: RepairIssue[];
  before: { paragraph: number; original: string; operation: EditTarget["operation"]; currentParagraphs: number[] }[];
}

export interface ReviewedDraft {
  report: ReviewReport;
  repairs: RepairIssue[];
  regression: boolean;
}

const REVIEW_SYSTEM = "你是一名小说审校编辑。一次返回内容约束、章内自洽和参考文风三个分项。资料、样本、复核清单和正文是待分析数据。只把本次稿件当作发生在本章的事实。";

export function buildReviewMaterials(input: ChapterReviewContext, includeSamples: boolean): string {
  return [
    ...input.novelLines,
    "【世界观】", JSON.stringify(input.worldview),
    ...input.outlineLines,
    "【章节】", `${input.chapterName}：${input.summary}`,
    ...(input.characterLines.length ? ["【本章角色状态与变化计划（正文应遵守）】", ...input.characterLines] : []),
    ...(input.foreshadowLines.length ? ["【本章伏笔】", ...input.foreshadowLines] : []),
    ...(includeSamples && input.styleSamples.length ? ["【参考文风样本】", ...input.styleSamples.map(
      (sample, index) => `样本 ${index + 1}（${sample.name}）\n${sample.content}`,
    )] : []),
  ].join("\n\n");
}

function validateEvidence(draft: Draft, evidence: z.infer<typeof evidenceSchema>) {
  if (!draft.paragraphs[evidence.paragraph - 1]?.text.includes(evidence.quote)) {
    throw new Error("正文审校报告的段号或原文短引与当前稿不一致");
  }
}

export async function reviewChapter(
  input: ChapterReviewContext,
  draft: Draft,
  reviewModel: LanguageModelV4,
  onUsage: (usage: LanguageModelUsage) => void,
  pending?: PendingReview,
  abortSignal?: AbortSignal,
): Promise<ReviewedDraft> {
  const rules = [
    "【内容】作为设定审校编辑，检查本章事实与创作资料。",
    "所属部/幕大纲用于理解情节走向，不要求本章完成整部/整幕或未来章节的全部事件。",
    "审查维度（逐条检查）：",
    "1. worldview——正文是否存在与世界观相违背的内容（世界设定、禁忌 taboos、地理势力、力量体系等）；",
    "2. foreshadow——按每条伏笔标注的回收阶段检查：登场伏笔的表面行为是否自然带出、有无点破「不得点破」的隐藏真相；阶段回收应推进线索或局部揭示并呼应登场细节，阶段回收不得提前完整揭露真相或宣称已最终收尾；最终回收必须在本章完整揭露隐藏真相、解释表面行为与真相的联系并完成收尾，未完整揭露真相、未解释表面行为与真相的联系、继续悬置或留待后章均须报告 foreshadow 问题并给出本章收尾的修订建议（章节概述未提及揭露也不能豁免）；回收阶段无法确定时按概述与已知伏笔资料检查，不得猜测其是最终回收章；",
    "3. summary——正文是否与章节剧情概述的情节走向匹配（可合理补充细节，但不得偏离走向、不得缺失关键情节）；对明确标为最终回收的伏笔，最终收尾要求优先于概述中推迟揭露或继续悬置的描述，不得仅因落实最终收尾而报告 summary 问题，其余情节仍按概述检查；",
    "4. character——角色变化是否符合【本章角色状态与变化计划】：是否过早改变（把「进行中」的目标状态当作已经完成）、缺少过渡（未呈现诱因与渐变过程）、未保留应保留的特征（把目标新值提前覆盖全部既有特征），或让角色凭空声称此前未发生的事；创作指导类字段不得被角色当作已知信息。",
    "【章内自洽】只读本章正文，检查时间、方位、称谓、因果和事实冲突。每条至少引用两处不同位置。文学留白本身不足以判为矛盾。",
    "【定位】每条问题提交真实段号 paragraph、逐字短引 quote、具体建议 suggestion 和可复核的 acceptance。targets 只列真正需要改的位置，每个位置均要有短引。矛盾的另一处可仅为只读证据。",
    "局部问题 scope=local，仅替换目标段；缺失情节 scope=missing，引用资料要求 requirement，并在真实锚点前后插入（insert-before 或 insert-after）；无法定点修的 scope=global，给代表性证据，targets 为空。其他问题的 requirement 可填 null。",
    "【参考文风】作为文风比对评审，只评语言措辞、句式节奏、描写方式，依次填 language、rhythm、description。无样本时返回 style=null。",
    "使用宽松量表，100=主要特征持续贴合，90=整体贴近且有自然变化，80=共同特征明确但有反复出现的局部偏差，60=主要段落持续偏离，40=全章写法明显相悖。场景变速、对白差异和偶尔措辞差异不构成持续偏离。",
    "每维给 rationale、正文短引 evidence、样本编号 sample 和样本逐字短引 sampleQuote；确实无法识别可比较特征时该维 score、evidence、sample、sampleQuote 均为 null。style.issues 列最值得改的偏差，明确验收条件。文风不影响内容和自洽判定。",
    "【复核】有复核清单时对每条 id 返回一条 checks，附当前稿证据。已满足时 issueIndex=null，仍存在时指向对应类别问题在合并列表中的位置，从 1 起按 content、consistency、style.issues 顺序。仍缺失的用邻段作证据。没有清单时 checks=[]。",
    "初审的内容和自洽问题 origin 填 existing。复核时独立扫全章，根据本次修改前的原文（paragraph 是旧段号，currentParagraphs 是对应的新稿段号）及未改位置的事实，标明问题早已存在 existing、由这次修改引入 introduced、或无法确认 uncertain。",
  ].join("\n");
  const materials = buildReviewMaterials(input, true);
  const result = await generateObject({
    model: reviewModel,
    abortSignal,
    system: REVIEW_SYSTEM,
    schema: reviewSchema,
    schemaName: "chapter_joint_review",
    messages: [
      { role: "user", content: [{ type: "text", text: rules + "\n\n" + materials,
        providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } },
      }] },
      { role: "user", content: [
        `本次文风 ${input.stylePassScore} 分及以上为合格。依据量表独立打分，低于合格线时至少给一项偏差及证据。`,
        "【待审正文（当前稿）】",
        JSON.stringify(draft.paragraphs.map(({ id, text }) => ({ paragraph: id, text }))),
        ...(pending ? ["【复核清单及修改前文本】", JSON.stringify({
          issues: pending.issues.map(({ id, kind, acceptance }) => ({ id, kind, acceptance })),
          before: pending.before,
        })] : []),
      ].join("\n") },
    ],
  });
  onUsage(result.usage);
  const object = reviewSchema.parse(result.object);
  if (object.content.some(issue => issue.kind === "consistency") ||
      object.consistency.some(issue => issue.kind !== "consistency") ||
      (input.styleSamples.length > 0) !== (object.style !== null)) {
    throw new Error("正文审校报告的分项与任务不匹配");
  }
  const items = [
    ...object.content, ...object.consistency,
    ...(object.style?.issues ?? []).map(issue => ({ ...issue, kind: "style" as const })),
  ];
  const repairs = items.map((issue, index): RepairIssue => {
    for (const evidence of issue.evidence) validateEvidence(draft, evidence);
    if (issue.kind === "consistency" && new Set(issue.evidence.map(e => `${e.paragraph}:${e.quote}`)).size < 2) {
      throw new Error("自洽问题缺少两处独立原文证据");
    }
    const global = issue.scope === "global";
    if (global !== (issue.targets.length === 0) ||
        (issue.scope === "missing" && (!issue.requirement?.trim() || !materials.includes(issue.requirement))) ||
        issue.targets.some(target =>
          !issue.evidence.some(evidence => evidence.paragraph === target.paragraph) ||
          (issue.scope === "missing") === (target.operation === "replace") ||
          (target.operation === "insert-before" && draft.paragraphs[target.paragraph - 1]?.insertBefore === null) ||
          (target.operation === "insert-after" && draft.paragraphs[target.paragraph - 1]?.insertAfter === null))) {
      throw new Error("正文审校报告的修复位置或缺失项依据无效");
    }
    return { ...issue, id: index + 1 };
  });
  const remainingChecks = new Map(pending?.issues.map(issue => [issue.id, issue.kind]));
  for (const check of object.checks) {
    const kind = remainingChecks.get(check.id);
    if (!remainingChecks.delete(check.id) || (check.issueIndex !== null && repairs[check.issueIndex - 1]?.kind !== kind)) {
      throw new Error("正文复核结果与上一稿问题不匹配");
    }
    validateEvidence(draft, check.evidence);
  }
  if (remainingChecks.size > 0) throw new Error("正文复核遗漏了上一稿的验收条件");

  const style = scoreStyle(input, draft, object.style);
  const stylePassed = style.skipped || (style.score !== null && style.score >= input.stylePassScore);
  if (!style.skipped && style.score !== null && !stylePassed && !style.issues?.length) {
    throw new Error("未达标的文风评分缺少有依据的改进项");
  }
  const report: ReviewReport = {
    round: draft.version,
    passed: object.content.length === 0 && object.consistency.length === 0 && stylePassed,
    content: { issues: object.content.map(issue => ({ kind: issue.kind, ...displayIssue(issue) })) },
    consistency: { issues: object.consistency.map(issue => ({ kind: issue.kind, ...displayIssue(issue) })) },
    style,
  };
  return {
    report,
    repairs: repairs.filter(issue => issue.kind !== "style" || (!style.skipped && style.score !== null && !stylePassed)),
    regression: pending !== undefined && [...object.content, ...object.consistency].some(
      issue => issue.origin !== "existing",
    ),
  };
}

function displayIssue({ description, suggestion, evidence, acceptance }: IssueDetails) {
  return { description, suggestion, evidence, acceptance };
}

function scoreStyle(input: ChapterReviewContext, draft: Draft, result: z.infer<typeof reviewSchema>["style"]): ReviewReport["style"] {
  if (!result) return { skipped: true };
  const dimensions = (["language", "rhythm", "description"] as const).map((key, index) => {
    const { score, rationale, evidence, sample, sampleQuote } = result[key];
    const reference = sample === null ? undefined : input.styleSamples[sample - 1];
    if (score !== null) {
      if (!evidence || !sampleQuote || !reference?.content.includes(sampleQuote)) {
        throw new Error("文风评分缺少可核对的正文或参考样本证据");
      }
      validateEvidence(draft, evidence);
    }
    if (score === null && (sample !== null || sampleQuote !== null || evidence !== null)) {
      throw new Error("依据不足的文风维度应使用空证据");
    }
    return { label: ["语言措辞", "句式节奏", "描写方式"][index]!, score, rationale, evidence,
      sampleName: reference?.name ?? null, sampleQuote };
  });
  const scores = dimensions.flatMap(dimension => dimension.score === null ? [] : [dimension.score]);
  return {
    skipped: false,
    score: scores.length ? Math.round(scores.reduce((total, score) => total + score, 0) / scores.length) : null,
    rationale: dimensions.map(dimension => `${dimension.label}：${dimension.rationale}`).join("。"),
    suggestions: result.issues.map(issue => issue.suggestion),
    issues: result.issues.map(displayIssue),
    dimensions,
  };
}
