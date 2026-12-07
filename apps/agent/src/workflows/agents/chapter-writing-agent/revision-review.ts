import { generateObject, tool, type LanguageModelUsage } from "ai";
import type { LanguageModelV4 } from "@ai-sdk/provider";
import { dirname, join } from "node:path";
import { rmSync } from "node:fs";
import { z } from "zod";
import {
  chapterIssueKindSchema, DEFAULT_CHAPTER_REPAIR_ATTEMPTS, type ChapterIssue, type Document,
  type WriteProgressPhase,
} from "@novel/shared";
import { runReactAgent } from "../../../agents/react";
import { generateUuidV7 } from "../../../state/id";
import { ChapterReviewStore, type IssueAttempt, type ReviewParagraph, type ReviewReference, type ReviewRun, type StoredIssue } from "../../../state/chapter-review-store";
import type { DocumentStore } from "../../../state/document-store";
import { readDocumentArtifact, writeFileAtomically, type ChapterDocumentPathInput } from "../../../output/document-writer";
import type { ChapterReviewContext } from "./chapter-review";
import { indexDraft } from "./chapter-patch";

const quoteSchema = z.object({ paragraph: z.number().int().positive(), quote: z.string().min(1) });
const proposalSchema = z.object({
  kind: chapterIssueKindSchema,
  description: z.string().min(1),
  guidance: z.string().min(1),
  acceptance: z.string().min(1),
  evidence: z.array(quoteSchema),
  references: z.array(z.object({ key: z.string(), quote: z.string().min(1) })),
  targets: z.array(quoteSchema.extend({ operation: z.enum(["replace", "insertBefore", "insertAfter"]) })),
  repairType: z.enum(["replace", "insert", "edit"]),
});

const rules = [
  "文本错误：错名、错称谓、错写物件的局部笔误。角色故意叫错、对白引用旧称不成立。",
  "设定错误：文本违背世界观禁忌、明确物品属性、角色身份或叙事视角。限知叙事可根据动作推测，不能直接知道未表达的他人内心。梗概约束本章关键情节，允许合理细节。",
  "事实错误：与前章已写正文中的事实冲突，引用前章与本章原文。钥匙已交出后又被原持有人取出，先核对是否归还。概述和迁移计划只代表计划，不证明事件发生。",
  "逻辑矛盾：本章前后至少两处互不相容。四人变三人先核对是否离场，或是否只写其中几人。留白本身不成立。",
  "伏笔错误：有兑现文本但与伏笔绑定的真相或阶段冲突，例如把凶手师傅写成师叔。阶段回收提前揭底也归此类。",
  "伏笔未兑现：绑定本章的登场、推进或最终回收缺失。最终回收须揭露真相并解释线索，阶段回收只须推进。可无正文引文，但须引用资料要求。后续回收幕待细化时不能推测本章是最终回收。",
].join("\n");

interface RevisionReviewOptions {
  store: DocumentStore;
  chapter: ChapterDocumentPathInput & { chapterId: string };
  outputDir: string;
  existingId: string | null;
  context: ChapterReviewContext;
  neighbors: ReviewReference[];
  model: LanguageModelV4;
  reviewModel: LanguageModelV4;
  signal?: AbortSignal;
  generate: () => Promise<string>;
  usage: (phase: "reviewing" | "revising", caller: LanguageModelV4, round: number,
    startedAt: number, usage: LanguageModelUsage) => void;
  progress: (phase: WriteProgressPhase, run: ReviewRun, issue?: StoredIssue) => void;
  /** 恢复 / 降级等需要作者知晓的提示（可选，缺省静默） */
  notify?: (message: string) => void;
}

function loadText(path: string): string {
  const content = readDocumentArtifact(path);
  if (content === null) throw new Error("校审稿件文件无法读取");
  return content;
}

/** 文本是否可读（恢复判断用，不抛错） */
function readTextOrNull(path: string): string | null {
  return readDocumentArtifact(path);
}

function locateUnique(text: string, quote: string): number | null {
  const offset = text.indexOf(quote);
  return offset < 0 || text.indexOf(quote, offset + 1) >= 0 ? null : offset;
}

function toIssue(run: ReviewRun, document: Document, text: string, references: ReviewReference[], raw: z.infer<typeof proposalSchema>): StoredIssue {
  const paragraphs = indexDraft(text, 1).paragraphs;
  function anchor(item: z.infer<typeof quoteSchema>) {
    const paragraph = paragraphs[item.paragraph - 1];
    const offset = paragraph ? locateUnique(paragraph.text, item.quote) : null;
    if (!paragraph || offset === null) throw new Error("审校问题引用的原文无法唯一定位");
    return {
      documentId: document.id, revision: document.revision, paragraphId: String(paragraph.id),
      quote: item.quote, prefix: paragraph.text.slice(Math.max(0, offset - 32), offset),
      suffix: paragraph.text.slice(offset + item.quote.length, offset + item.quote.length + 32),
    };
  }
  const evidence: ChapterIssue["evidence"] = raw.evidence.map(item => ({ source: "prose", anchor: anchor(item) }));
  for (const reference of raw.references) {
    const source = references.find(item => item.key === reference.key);
    if (!source?.content.includes(reference.quote)) throw new Error("校审问题引用的资料与原文不一致");
    evidence.push({ source: "reference", recordId: source.recordId, field: source.field, quote: reference.quote });
  }
  if (!evidence.length || (raw.kind === "contradiction" &&
      new Set(raw.evidence.map(item => `${item.paragraph}:${item.quote}`)).size < 2) ||
      (raw.kind === "fact" && (!raw.evidence.length || !raw.references.some(reference =>
        references.some(source => source.key === reference.key && source.field === "previousProse")))) ||
      (raw.kind === "foreshadow-missing" && !raw.references.some(reference =>
        references.some(source => source.key === reference.key && source.field === "foreshadows")))) {
    throw new Error("校审问题缺少该类型所需的证据");
  }
  return {
    id: generateUuidV7(), reviewRunId: run.id, novelId: run.novelId, chapterId: run.chapterId,
    stage: run.stage === "basic" ? "basic" : "logic",
    kind: raw.kind, description: raw.description, guidance: raw.guidance, acceptance: raw.acceptance,
    repairType: raw.repairType, evidence, targets: raw.targets.map(item => ({
      targetId: generateUuidV7(), anchor: anchor(item), operation: item.operation,
    })), attempts: 0, status: "pending", history: [],
  };
}

function suggestedOrder(issue: StoredIssue): number {
  const evidence = issue.evidence.find(item => item.source === "prose");
  return evidence?.source === "prose" ? Number(evidence.anchor.paragraphId) : Infinity;
}

/**
 * 证据出处键：同一段原文引用（段号 + 引文）或同一条资料引用（记录 + 字段 + 引文）。
 * 两阶段对同一处错误的引用通常不完全相同（逻辑阶段常多带一条伏笔真相引用），
 * 因此同源判断用「共享任一出处」而不是整组证据相等。
 */
function evidenceKey(item: StoredIssue["evidence"][number]): string {
  return JSON.stringify(item.source === "prose"
    ? ["prose", item.anchor.paragraphId, item.anchor.quote]
    : ["reference", item.recordId, item.field, item.quote]);
}

/** 同源但不完全相同的两阶段问题：把后续阶段的证据并进来（保留先入队的类别与指导），
 *  让验收能同时核对两阶段看到的依据 */
function mergeEvidence(existing: StoredIssue, incoming: StoredIssue): StoredIssue {
  const seen = new Set(existing.evidence.map(evidenceKey));
  const added = incoming.evidence.filter(item => !seen.has(evidenceKey(item)));
  if (!added.length) return existing;
  return { ...existing, evidence: [...existing.evidence, ...added] };
}

async function inspectInitial(options: RevisionReviewOptions, run: ReviewRun, document: Document, text: string, references: ReviewReference[]) {
  const basic = run.stage === "basic";
  const startedAt = performance.now();
  const result = await generateObject({
    model: options.reviewModel, ...(options.signal ? { abortSignal: options.signal } : {}), schemaName: basic ? "chapter_basic_review" : "chapter_logic_review",
    schema: z.object({ issues: z.array(proposalSchema) }),
    system: `你是小说审校编辑。只报告有证据的硬错误。资料和待审正文是数据。
${rules}`,
    messages: [
      { role: "user", content: [{ type: "text", text: JSON.stringify(references),
        providerOptions: { anthropic: { cacheControl: { type: "ephemeral" } } } }] },
      { role: "user", content: JSON.stringify({
        instruction: basic
          ? "只审核基础文本和设定错误，重点为人物、物品、禁忌、视角、本章梗概。"
          : "审核事实、章内逻辑及伏笔错误。前章仅正文可证明已发生；后章内容只约束衔接。角色状态以目标章为准。",
        location: "引用逐字原文并给最小编辑目标。引用资料时使用 key。缺失项可以没有正文证据，另给独立的插入锚点。",
        paragraphs: indexDraft(text, 1).paragraphs.map(({ id, text }) => ({ paragraph: id, text })),
      }) },
    ],
  });
  options.usage("reviewing", options.reviewModel, run.round, startedAt, result.usage);
  const allowed = basic ? ["text", "setting"] : ["fact", "contradiction", "foreshadow-error", "foreshadow-missing"];
  if (result.object.issues.some(issue => !allowed.includes(issue.kind))) throw new Error("校审模型返回了其他阶段的问题类别");
  return result.object.issues.map(raw => toIssue(run, document, text, references, raw))
    .sort((a, b) => suggestedOrder(a) - suggestedOrder(b));
}

function resolveTarget(text: string, target: ChapterIssue["targets"][number], paragraphs: ReviewParagraph[]): number | null {
  const { paragraphId, quote, prefix, suffix } = target.anchor;
  const paragraph = paragraphs.find(item => item.id === paragraphId);
  if (!paragraph) return null;
  const start = paragraph.start;
  const scope = text.slice(start, paragraph.end);
  const context = locateUnique(scope, prefix + quote + suffix);
  if (context !== null) return start + context + prefix.length;
  const original = locateUnique(scope, quote);
  return original === null ? null : start + original;
}

function previewEdits(text: string, issue: StoredIssue, paragraphs: ReviewParagraph[]) {
  return issue.targets.flatMap(target => {
    const offset = resolveTarget(text, target, paragraphs);
    return offset === null ? [] : [{ ...target, offset }];
  });
}

const editSchema = z.object({ targetId: z.string(), text: z.string().min(1) });
type Edit = z.infer<typeof editSchema>;

function applyEdits(text: string, issue: StoredIssue, edits: Edit[], paragraphs: ReviewParagraph[]) {
  const authorized = previewEdits(text, issue, paragraphs);
  const ranges = edits.map(edit => {
    const target = authorized.find(item => item.targetId === edit.targetId);
    if (!target || !edit.text.trim()) throw new Error("补丁定位不唯一或超出授权");
    const endOfQuote = target.offset + target.anchor.quote.length;
    const start = target.operation === "insertAfter" ? endOfQuote : target.offset;
    const end = target.operation === "replace" ? endOfQuote : start;
    const newline = text.includes("\r\n") ? "\r\n" : "\n";
    const replacement = edit.text.replace(/\r?\n/g, newline);
    const after = target.operation === "insertBefore" ? replacement + newline.repeat(2) :
      target.operation === "insertAfter" ? newline.repeat(2) + replacement : replacement;
    return { start, end, after, before: text.slice(start, end) };
  }).sort((a, b) => a.start - b.start);
  let position = 0;
  let content = "";
  for (const [index, range] of ranges.entries()) {
    if (range.start < position || (index > 0 && range.start === ranges[index - 1]?.start)) throw new Error("补丁范围重叠");
    content += text.slice(position, range.start) + range.after;
    position = range.end;
  }
  content += text.slice(position);
  if (content === text) throw new Error("补丁没有改变正文");
  function shifted(offset: number, end: boolean) {
    let current = offset;
    for (const range of ranges) {
      if (range.end < offset || (range.end === offset && (!end || range.start < range.end))) {
        current += range.after.length - (range.end - range.start);
      } else if (range.start < offset && offset < range.end) {
        return current - (offset - range.start) + (end ? range.after.length : 0);
      }
    }
    return current;
  }
  const mapped = paragraphs.map(paragraph => ({
    id: paragraph.id, start: shifted(paragraph.start, false), end: shifted(paragraph.end, true),
  }));
  const inserted = indexDraft(content, 1).paragraphs.filter(item => !mapped.some(paragraph =>
    item.start < paragraph.end && item.end > paragraph.start,
  )).map(({ start, end }) => ({ id: generateUuidV7(), start, end }));
  return { content, paragraphs: [...mapped, ...inserted], changes: ranges.map(({ before, after }) => ({ before, after })) };
}

async function repairIssue(options: RevisionReviewOptions, queue: ChapterReviewStore, run: ReviewRun, issue: StoredIssue, document: Document) {
  const work = loadText(run.workPath ?? document.filePath);
  const initial = options.store.getDocument(run.initialId);
  if (!initial) throw new Error("初稿版本缺失");
  let done = false;
  let authorized = issue;
  let preview: Edit[] | undefined;
  const paragraphs = run.paragraphs ?? [];
  function save(proposal: IssueAttempt["proposal"], reason: string, edits: Edit[]) {
    if (done) return { saved: true };
    options.signal?.throwIfAborted();
    let nextPath: string | undefined;
    let changes: IssueAttempt["changes"] = [];
    let updatedParagraphs = paragraphs;
    if (proposal === "patched") {
      const patch = applyEdits(work, authorized, edits, paragraphs);
      changes = patch.changes;
      updatedParagraphs = patch.paragraphs;
      nextPath = join(dirname(document.filePath), `.${run.id}-${run.step + 1}.work`);
      writeFileAtomically(nextPath, patch.content);
    }
    const updated = { ...run, paragraphs: updatedParagraphs, step: run.step + 1, ...(nextPath ? { workPath: nextPath } : {}) };
    queue.transaction(() => {
      // unresolved 不是一次有效修复（没有补丁，验收也必然不通过）：不消耗业务尝试次数，
      // 只把工作稿步号与记录往前推，交给有限的执行重试——否则连续三次「定位不到」会把
      // 一条从未收到有效补丁的记录直接关闭。
      const attempt = { round: run.round, proposal, reason, changes };
      if (proposal === "unresolved") {
        queue.saveIssue({ ...issue, status: "pending", reason,
          history: [...issue.history, attempt] });
      } else {
        queue.saveIssue({ ...issue, attempts: issue.attempts + 1, status: "awaitingVerification",
          history: [...issue.history, attempt] });
      }
      queue.saveRun(updated);
    });
    if (nextPath && run.workPath && run.workPath !== nextPath) rmSync(run.workPath, { force: true });
    Object.assign(run, updated);
    done = true;
    return { saved: true };
  }
  const startedAt = performance.now();
  await runReactAgent({
    onUsage: usage => options.usage("revising", options.model, run.round, startedAt, usage),
    model: options.model, ...(options.signal ? { abortSignal: options.signal } : {}),
    system: "你负责修一个小说问题。先判断问题在当前稿是否成立；若不成立，引用原文说明理由。确实存在又无法安全定位时提交 unresolved，说明缺失的证据。修改只使用授权目标。缺失或原锚点已变时可申请按当前原句重新定位。保留无关文句。",
    prompt: JSON.stringify({ issue, initial: loadText(initial.filePath), current: work, authorized: previewEdits(work, issue, paragraphs) }),
    isDone: () => done,
    tools: {
      locate: tool({
        description: "读取当前可写位置。旧锚点无法定位时，可提供与问题相关且唯一的当前原句申请定位。",
        inputSchema: z.object({ quote: z.string().nullable(), operation: z.enum(["replace", "insertBefore", "insertAfter"]) }),
        execute: ({ quote, operation }) => {
          if (quote && !done) {
            const stillLocated = previewEdits(work, issue, paragraphs);
            const offset = locateUnique(work, quote);
            const scope = paragraphs.find(paragraph => offset !== null &&
              paragraph.start <= offset && offset + quote.length <= paragraph.end);
            const matchesOriginalScope = !issue.targets.length && operation !== "replace" ||
              issue.targets.some(target => target.anchor.paragraphId === scope?.id);
            if (stillLocated.length || (operation !== "replace") !== (issue.repairType === "insert") ||
                quote.length > 240 || offset === null || !scope || !matchesOriginalScope) throw new Error("请使用已有位置或提供符合修复类型的唯一原句");
            authorized = { ...issue, targets: [{
              targetId: generateUuidV7(), operation,
              anchor: { documentId: document.id, revision: document.revision, paragraphId: scope.id, quote, prefix: "", suffix: "" },
            }] };
          }
          return previewEdits(work, authorized, paragraphs);
        },
      }),
      preview_replace: tool({
        description: "预览章内固定文本或全局正则替换。列出命中上下文，只有本问题授权的目标能提交。",
        inputSchema: z.object({
          original: z.string().min(1).max(160), replacement: z.string().min(1),
          regexp: z.boolean().optional(),
        }),
        execute: ({ original, replacement, regexp }) => {
          if (issue.repairType !== "replace") throw new Error("该问题应使用片段补丁");
          const targets = previewEdits(work, authorized, paragraphs).filter(item => item.operation === "replace");
          if (regexp && /[()*+?{}]/.test(original)) throw new Error("请使用无分组和量词的短正则，或固定文本");
          const pattern = regexp ? original : original.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const matcher = new RegExp(pattern, "gu");
          preview = [];
          const hits = Array.from(work.matchAll(matcher)).slice(0, 100).map(match => {
            const offset = match.index;
            const quote = match[0];
            if (!quote.length) throw new Error("替换模式命中了空文本");
            const target = targets.find(item => item.offset === offset && item.anchor.quote === quote);
            if (target) preview!.push({ targetId: target.targetId, text: replacement });
            return {
              quote, context: work.slice(Math.max(0, offset - 32), offset + quote.length + 32),
              targetId: target?.targetId ?? null,
            };
          });
          return { hits, edits: preview };
        },
      }),
      submit_repair: tool({
        description: "提交授权补丁或不成立提议。使用批量替换时用预览返回的目标。",
        inputSchema: z.object({ proposal: z.enum(["patched", "dismiss", "unresolved"]), reason: z.string().min(1), edits: z.array(editSchema) }),
        execute: ({ proposal, reason, edits }) => {
          if (proposal === "patched" && issue.repairType === "replace" && (!preview?.length ||
            !edits.length || edits.some(edit => !preview?.some(item => item.targetId === edit.targetId && item.text === edit.text)))) {
            throw new Error("请先预览并使用获准的替换目标");
          }
          return save(proposal, reason, edits);
        },
      }),
    },
  });
  if (!done) throw new Error("修复 Agent 未提交有效结果，可恢复校审");
}

/**
 * 本轮（run.round）补丁触达的原文范围：改动前后文本 + 目标锚点的段号与引文。
 * 用于判断本轮编辑是否触及先前已通过项——只看「上一轮验收短引是否从全文消失」不够：
 * 同一句仍可能在别段出现，或相关事实被改写而短引保留（正文被改坏但引文没动）。
 */
interface TouchedEvidence {
  changed: string[];
  paragraphIds: Set<string>;
  quotes: Set<string>;
}

function collectTouchedEvidence(issues: StoredIssue[], round: number): TouchedEvidence {
  const changed: string[] = [];
  const paragraphIds = new Set<string>();
  const quotes = new Set<string>();
  for (const issue of issues) {
    for (const attempt of issue.history) {
      if (attempt.proposal !== "patched" || attempt.round !== round) continue;
      for (const change of attempt.changes) {
        if (change.before) changed.push(change.before);
        if (change.after) changed.push(change.after);
      }
      for (const target of issue.targets) {
        paragraphIds.add(target.anchor.paragraphId);
        quotes.add(target.anchor.quote);
      }
      for (const item of issue.evidence) {
        if (item.source === "prose") {
          paragraphIds.add(item.anchor.paragraphId);
          quotes.add(item.anchor.quote);
        }
      }
    }
  }
  return { changed, paragraphIds, quotes };
}

/** 本轮改动是否触及该已通过项：命中同一段、引用同一原句，或改动文本里带着它的原句 */
function issueTouched(issue: StoredIssue, touched: TouchedEvidence): boolean {
  const anchors = [
    ...issue.targets.map(target => target.anchor),
    ...issue.evidence.flatMap(item => item.source === "prose" ? [item.anchor] : []),
  ];
  return anchors.some(anchor =>
    touched.paragraphIds.has(anchor.paragraphId)
    || touched.quotes.has(anchor.quote)
    || touched.changed.some(change => change.includes(anchor.quote)));
}

/** 该问题历史尾部连续「定位失败」的次数（跨轮累计，遇到任何有效提交即清零） */
function trailingUnresolved(issue: StoredIssue | undefined): number {
  if (!issue) return 0;
  let count = 0;
  for (let index = issue.history.length - 1; index >= 0; index -= 1) {
    if (issue.history[index]!.proposal !== "unresolved") break;
    count += 1;
  }
  return count;
}

async function verifyIssue(options: RevisionReviewOptions, queue: ChapterReviewStore, run: ReviewRun, issue: StoredIssue, text: string, references: ReviewReference[], recheck = false) {
  const attempt = issue.history.at(-1);
  if (!attempt) throw new Error("缺少待验收的修复记录");
  let done = false;
  const startedAt = performance.now();
  await runReactAgent({
    onUsage: usage => options.usage("reviewing", options.reviewModel, run.round, startedAt, usage),
    model: options.reviewModel, ...(options.signal ? { abortSignal: options.signal } : {}),
    system: "你是独立验收编辑。验证单个问题的验收条件及改动涉及的相关事实。用最新版原文作证。对不成立提议独立检查解释。发现独立的新疑点可记录其原文与原因。不要修改正文。",
    prompt: JSON.stringify({ text, issue, attempt, references, recheck }),
    isDone: () => done,
    tools: {
      verify: tool({
        description: "提交本问题验收，引用最新版原文。",
        inputSchema: z.object({
          passed: z.boolean(), reason: z.string().min(1), quotes: z.array(z.string().min(1)),
          observations: z.array(z.object({ quote: z.string().min(1), description: z.string().min(1) })).optional(),
        }),
        execute: ({ passed, reason, quotes, observations }) => {
          if (done) return { saved: true };
          options.signal?.throwIfAborted();
          if ([...quotes, ...(observations ?? []).map(item => item.quote)].some(quote => !text.includes(quote)) || (passed && !quotes.length)) throw new Error("请引用当前稿件的真实证据");
          if (passed && attempt.proposal === "unresolved") throw new Error("本次没有提交可验收的修复");
          const status = passed ? (attempt.proposal === "dismiss" ? "dismissed" : "fixed") : "verificationFailed";
          const conclusion = { outcome: status, verification: reason, quotes,
            verifiedRound: run.round, ...(observations ? { observations } : {}) } as const;
          // 首次验收：把结论写进最近一次修复记录。复验（后续轮次复查已通过项）：
          // 追加一条只带结论的复验记录——原修复轮次的验收理由、引文与轮次不被覆盖，
          // 过程卡按轮次展示「首轮通过 → 后续复验推翻」的完整轨迹。
          const history = recheck && attempt.outcome !== undefined
            ? [...issue.history, { round: run.round, proposal: attempt.proposal, reason: "复验已通过项",
                changes: [], ...conclusion }]
            : [...issue.history.slice(0, -1), { ...attempt, ...conclusion }];
          queue.saveIssue({ ...issue, status, reason, history });
          done = true;
          return { saved: true };
        },
      }),
    },
  });
  if (!done) throw new Error("验收 Agent 未提交有效结论，可恢复校审");
}

export async function runRevisionReview(options: RevisionReviewOptions): Promise<Document> {
  const { store, chapter, context, signal, progress } = options;
  const queue = new ChapterReviewStore(store.database);
  const initialId = generateUuidV7();
  const configured = Number(process.env.NOVEL_CHAPTER_REPAIR_ATTEMPTS);
  const limit = Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_CHAPTER_REPAIR_ATTEMPTS;
  const run = queue.claim({
    id: generateUuidV7(), novelId: chapter.novelId, chapterId: chapter.chapterId,
    expectedCurrent: options.existingId, initialId, documentId: initialId, stage: "draft", limit, round: 1, step: 0,
  });
  const reference = (field: string, content: string): ReviewReference => ({
    key: field, recordId: chapter.chapterId, field, content,
  });
  const references = run.references ?? [
    reference("chapter", context.summary),
    reference("outline", context.outlineLines.join("\n")),
    reference("worldview", JSON.stringify(context.worldview)),
    reference("characters", context.characterLines.join("\n")),
    reference("foreshadows", context.foreshadowLines.join("\n")),
    reference("novel", context.novelLines.join("\n")),
    ...options.neighbors,
  ].filter(item => item.content.length);

  function update(next: Partial<ReviewRun>) {
    const changed = { ...run, ...next };
    queue.saveRun(changed);
    Object.assign(run, changed);
  }

  function saveVersion(id: string, parentId: string | null, content: string, source: "generated" | "reviewed",
    next: Partial<ReviewRun>, closed: StoredIssue[] = []) {
    return store.createRevision({
      id, parentId, content, source, ownerId: run.id, path: chapter, outputDir: run.outputDir ?? options.outputDir,
      novelId: chapter.novelId, chapterId: chapter.chapterId,
      ...(run.expectedCurrent === null ? { currentFrom: parentId } : {}),
    }, document => {
      const issues = queue.issues(run.id);
      for (const issue of closed) {
        queue.saveIssue({ ...issue, status: "closed", closedRevision: document.revision }, document.id);
      }
      queue.saveIssueSnapshot(document.id, [...issues.filter(item => item.status === "closed"), ...closed].map(item => item.id));
      const changed = { ...run, ...next, documentId: document.id };
      delete changed.workPath;
      delete changed.nextDocumentId;
      queue.saveRun(changed);
      delete run.workPath;
      delete run.nextDocumentId;
      Object.assign(run, changed);
    });
  }

  try {
    if (run.stage === "draft") {
      progress("drafting", run);
      const content = (await options.generate()).trim();
      signal?.throwIfAborted();
      if (!content) throw new Error("写作模型返回了空正文，请稍后重试");
      const paragraphs = indexDraft(content, 1).paragraphs.map(({ id, start, end }) => ({ id: String(id), start, end }));
      saveVersion(run.initialId, run.expectedCurrent, content, "generated", {
        stage: "basic", paragraphs, references, styleSamples: context.styleSamples, outputDir: options.outputDir,
      });
    }
    while (run.stage !== "complete") {
      signal?.throwIfAborted();
      const document = store.getDocument(run.documentId);
      if (!document) throw new Error("本轮正文版本缺失");
      const text = loadText(document.filePath);
      switch (run.stage) {
        case "basic":
        case "logic": {
          progress(run.stage === "basic" ? "review-basic" : "review-logic", run);
          const issues = await inspectInitial(options, run, document, text, references);
          signal?.throwIfAborted();
          queue.transaction(() => {
            const existing = queue.issues(run.id);
            /** 同源 = 共享任一证据出处；命中即并入先入队的那条，不重复排队 */
            const match = (issue: StoredIssue) => {
              const keys = new Set(issue.evidence.map(evidenceKey));
              return existing.find(prior => prior.evidence.some(item => keys.has(evidenceKey(item))));
            };
            for (const issue of issues) {
              const prior = match(issue);
              if (prior) {
                const merged = mergeEvidence(prior, issue);
                if (merged !== prior) {
                  queue.saveIssue(merged);
                  existing[existing.indexOf(prior)] = merged;
                }
                continue;
              }
              queue.saveIssue(issue);
              existing.push(issue);
            }
            update({ stage: run.stage === "basic" ? "logic" : existing.length ? "repair" : "style" });
          });
          break;
        }
        case "repair": {
          for (const issue of queue.issues(run.id)) {
            if (issue.status !== "pending" && issue.status !== "verificationFailed") continue;
            progress("revising", run, issue);
            await repairIssue(options, queue, run, issue, document);
            const latest = queue.issues(run.id).find(item => item.id === issue.id);
            const unresolved = trailingUnresolved(latest);
            if (latest && latest.status === "pending" && unresolved >= run.limit) {
              // 连续定位失败已到执行重试上限：标记为本次结算的失败项，由结算统一转人工并
              // 绑定版本（不消耗业务尝试——该问题从未收到有效补丁）
              queue.saveIssue({ ...latest, status: "verificationFailed",
                reason: `连续 ${unresolved} 次无法定位可修改位置：${latest.history.at(-1)?.reason ?? ""}` });
              options.notify?.(`⚠️ 有一项问题连续 ${unresolved} 次无法定位，将转人工处理`);
            }
          }
          update({ stage: "verify" });
          break;
        }
        case "verify": {
          const workPath = run.workPath;
          // 工作稿检查点被移走（磁盘清理、外部移动）时不再反复失败锁章：
          // 退回本轮已落盘的完整版本（document）继续结算，丢弃未结算的待验收项
          const work = workPath ? readTextOrNull(workPath) : text;
          const workMissing = work === null;
          if (workMissing) {
            options.notify?.("⚠️ 校审工作稿已不可读，已回退到最近完整版本继续结算");
            for (const issue of queue.issues(run.id)) {
              if (issue.status === "awaitingVerification") {
                queue.saveIssue({ ...issue, status: "pending" });
              }
            }
          }
          const settled = work ?? text;
          for (const issue of queue.issues(run.id)) {
            if (issue.status !== "awaitingVerification") continue;
            progress("review-verification", run, issue);
            await verifyIssue(options, queue, run, issue, settled, references);
            progress("review-verification", run, queue.issues(run.id).find(item => item.id === issue.id));
          }
          // 已通过项复验：本轮编辑触及它的目标或相关证据时必须复查——同一句可能仍在
          // 别段出现，或相关事实被改写而验收短引照旧保留（正文改坏但引文没动）。
          const touched = collectTouchedEvidence(queue.issues(run.id), run.round);
          for (const issue of queue.issues(run.id)) {
            const attempt = issue.history.at(-1);
            if (issue.status !== "fixed" || attempt?.verifiedRound === run.round) continue;
            const citeGone = (attempt?.quotes ?? []).some(quote => !settled.includes(quote));
            if (!citeGone && !issueTouched(issue, touched)) continue;
            await verifyIssue(options, queue, run, issue, settled, references, true);
          }
          const failed = queue.issues(run.id).filter(issue => issue.status === "verificationFailed");
          // 关闭条件：修满业务尝试次数，或定位失败已达执行重试上限（attempts 为 0 也不卡住）
          const closed = failed.filter(issue =>
            issue.attempts >= run.limit || trailingUnresolved(issue) >= run.limit);
          // 仍有待修复项（本轮定位失败等未提交有效补丁的）时回到修复阶段，不提前进文风评分
          const stillPending = queue.issues(run.id).some(issue => issue.status === "pending");
          signal?.throwIfAborted();
          if (!run.nextDocumentId) update({ nextDocumentId: generateUuidV7() });
          saveVersion(run.nextDocumentId!, document.id, settled, "reviewed", {
            stage: failed.length > closed.length || stillPending ? "repair" : "style",
            round: run.round + Number(failed.length > closed.length),
          }, closed);
          if (workPath) rmSync(workPath, { force: true });
          break;
        }
        case "style": {
          let score: number | null = null;
          let note = "未启用参考文风";
          const samples = run.styleSamples ?? context.styleSamples;
          if (samples.length) {
            progress("review-style", run);
            try {
              const startedAt = performance.now();
              const result = await generateObject({
                model: options.reviewModel, ...(signal ? { abortSignal: signal } : {}), schemaName: "chapter_style_score",
                schema: z.object({ score: z.number().int().min(0).max(100).nullable() }),
                system: "对照样本文风，按措辞、节奏和描写方式评估正文匹配度。只评分，依据不足填 null。",
                prompt: JSON.stringify({ samples, text }),
              });
              options.usage("reviewing", options.reviewModel, run.round, startedAt, result.usage);
              score = result.object.score;
              note = score === null ? "文风依据不足" : `文风匹配 ${score}/100`;
            } catch (error) {
              signal?.throwIfAborted();
              note = `文风评分未完成：${error instanceof Error ? error.message : String(error)}`;
            }
          }
          signal?.throwIfAborted();
          queue.transaction(() => {
            store.setStyleScore(document.id, score);
            update({ stage: "finish", note });
          });
          break;
        }
        case "finish":
          progress("saving", run);
          queue.transaction(() => {
            store.promote(chapter.novelId, chapter.chapterId, document.id, run.expectedCurrent);
            update({ stage: "complete" });
          });
          break;
        default:
          throw new Error(`无法恢复校审阶段：${run.stage}`);
      }
    }
    const final = store.getDocument(run.documentId);
    if (!final) throw new Error("最终正文版本缺失");
    return final;
  } finally {
    const stored = queue.active(run.chapterId);
    if (stored?.id === run.id) {
      delete stored.worker;
      queue.saveRun(stored);
    }
  }
}
