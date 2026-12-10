import { z } from "zod";
import type { ModelMessage } from "ai";
import {
  worldviewChangeSchema,
  worldviewIgnoredFeedbackSchema,
  worldviewSchema,
  type Worldview,
  type WorldviewChange,
  type WorldviewIgnoredFeedback,
  type WorldviewView,
} from "@novel/shared";

/**
 * 世界观确认门与按反馈修订的纯函数层（零模型调用、零 UiChannel）。
 *
 * 职责：
 * - 首次提交入参的校验与转换（两个可选字段必须显式给出，值为内容或 null）；
 * - 反馈按标点切成带序号的短句（只做文本标签，不做语义拆分）；
 * - 批量修改的校验与应用（整批成功或整批拒绝，禁忌按序号加原文定位）；
 * - 从已落库的消息重建循环状态（工具结果携带草稿快照，取版本号最大者）；
 * - 确认视图组装。
 */

/** 首次提交的入参：两个可选字段必须给出键，值为非空文本或 null，不得省略 */
export const worldviewSubmissionSchema = z.object({
  background: z.object({
    geography: z.string().trim().min(1).describe("背景地理位置"),
    fantasyAttributes: z.string().trim().min(1).nullable()
      .describe("架空属性；世界观基于现实时填 null，不要省略或留空串"),
    realWorldMapping: z.string().trim().min(1).nullable()
      .describe("现实世界映射；不适用时填 null，不要省略或留空串"),
  }),
  taboos: z.array(z.string().trim().min(1)).min(1).describe("世界观禁忌，至少一条"),
});
export type WorldviewSubmission = z.infer<typeof worldviewSubmissionSchema>;

/** 提交入参 → 世界观的存储结构（null 表示未设定） */
export function toWorldview(submission: WorldviewSubmission): Worldview {
  return {
    background: {
      geography: submission.background.geography,
      ...(submission.background.fantasyAttributes === null
        ? {}
        : { fantasyAttributes: submission.background.fantasyAttributes }),
      ...(submission.background.realWorldMapping === null
        ? {}
        : { realWorldMapping: submission.background.realWorldMapping }),
    },
    taboos: [...submission.taboos],
  };
}

/** 草稿快照：工具结果携带，恢复时按版本号取最新一份；禁忌带序号便于按序号修改 */
export const worldviewSnapshotSchema = z.object({
  geography: z.string().min(1),
  fantasyAttributes: z.string().min(1).nullable(),
  realWorldMapping: z.string().min(1).nullable(),
  taboos: z.array(z.object({ at: z.number().int().positive(), text: z.string().min(1) })),
});
export type WorldviewSnapshot = z.infer<typeof worldviewSnapshotSchema>;

export function snapshotOf(draft: Worldview): WorldviewSnapshot {
  return {
    geography: draft.background.geography,
    fantasyAttributes: draft.background.fantasyAttributes ?? null,
    realWorldMapping: draft.background.realWorldMapping ?? null,
    taboos: draft.taboos.map((text, index) => ({ at: index + 1, text })),
  };
}

export function draftOf(snapshot: WorldviewSnapshot): Worldview {
  return {
    background: {
      geography: snapshot.geography,
      ...(snapshot.fantasyAttributes === null ? {} : { fantasyAttributes: snapshot.fantasyAttributes }),
      ...(snapshot.realWorldMapping === null ? {} : { realWorldMapping: snapshot.realWorldMapping }),
    },
    taboos: snapshot.taboos.map((taboo) => taboo.text),
  };
}

/** 反馈短句：带序号与原文 */
export interface FeedbackClause {
  index: number;
  text: string;
}

/** 一轮反馈：原文与按标点切出的短句 */
export const feedbackRoundSchema = z.object({
  text: z.string(),
  clauses: z.array(z.object({ index: z.number().int().positive(), text: z.string() })),
});
export type FeedbackRound = z.infer<typeof feedbackRoundSchema>;

const CLAUSE_SEPARATORS = /[\n\r。！？!?；;，,]+/u;

/**
 * 按换行与中文标点切分反馈；丢弃空片段；一个都切不出时整段作为第 1 句。
 * 英文句点不参与切分（误伤小数与缩写）。切分只给文本贴标签，不做语义拆分。
 */
export function splitFeedbackClauses(text: string): string[] {
  const parts = text
    .split(CLAUSE_SEPARATORS)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  return parts.length > 0 ? parts : [text.trim()];
}

export function feedbackClauses(text: string): FeedbackClause[] {
  return splitFeedbackClauses(text).map((clause, index) => ({ index: index + 1, text: clause }));
}

/** 尚未被处理、也未标为无需修改的短句 */
export function unaddressedClauses(
  feedback: FeedbackRound,
  cited: ReadonlySet<number>,
  ignored: Readonly<{ has(index: number): boolean }>,
): FeedbackClause[] {
  return feedback.clauses.filter((clause) => !cited.has(clause.index) && !ignored.has(clause.index));
}

export const WORLDVIEW_FIELDS = [
  "geography",
  "fantasyAttributes",
  "realWorldMapping",
  "taboos",
] as const;
export type WorldviewField = (typeof WORLDVIEW_FIELDS)[number];

export const REVISION_OPS = ["set", "clear", "update", "remove", "add"] as const;
export type RevisionOp = (typeof REVISION_OPS)[number];

export interface RevisionEdit {
  sources: number[];
  field: WorldviewField;
  op: RevisionOp;
  at?: number;
  expected?: string;
  value?: string;
}

export interface RevisionIgnored {
  sources: number[];
  reason: string;
}

/** 批量修改入参：扁平结构，字段之间的关系统一由 applyRevision 校验 */
export const revisionSchema = z.object({
  edits: z
    .array(
      z.object({
        sources: z.array(z.number().int().positive()).min(1)
          .describe("响应的反馈短句序号（从 1 起），至少一个"),
        field: z.enum(WORLDVIEW_FIELDS),
        op: z.enum(REVISION_OPS),
        at: z.number().int().positive().optional().describe("禁忌序号，从 1 起"),
        expected: z.string().min(1).optional().describe("该条禁忌在批内的当前原文；同批先改后删时用改后的文本，序号仍按批开始编号"),
        value: z.string().min(1).optional().describe("新内容"),
      }),
    )
    .describe("本批修改，一条修改只动一个字段"),
  ignored: z
    .array(
      z.object({
        sources: z.array(z.number().int().positive()).min(1),
        reason: z.string().trim().min(1).describe("为什么这句反馈无需修改"),
      }),
    )
    .optional()
    .describe("不需要修改的反馈短句及原因"),
});
export type Revision = z.infer<typeof revisionSchema>;

/** 校验错误：index 为本批第几条修改（0 表示整批层面的问题） */
export interface RevisionError {
  index: number;
  message: string;
}

export type ApplyRevisionResult =
  | { ok: true; draft: Worldview; changes: WorldviewChange[]; ignored: WorldviewIgnoredFeedback[] }
  | { ok: false; errors: RevisionError[] };

const FIELD_LABELS: Record<WorldviewField, string> = {
  geography: "地理位置",
  fantasyAttributes: "架空属性",
  realWorldMapping: "现实映射",
  taboos: "禁忌",
};

const SCALAR_FIELDS = ["geography", "fantasyAttributes", "realWorldMapping"] as const;
type ScalarField = (typeof SCALAR_FIELDS)[number];

function isScalarField(field: WorldviewField): field is ScalarField {
  return (SCALAR_FIELDS as readonly string[]).includes(field);
}

/**
 * 校验并应用一批修改。整批校验通过才写入；任一条不合法时返回全部错误、草稿不变。
 *
 * 禁忌的序号以调用开始时的草稿为准；批内按编辑顺序在「删除标记为 null」的工作副本上
 * 依次应用，因此同一批里先改后删、或两条修改指向同一条禁忌时，后一条的 expected 必须
 * 与前一条的结果一致。
 */
export function applyRevision(
  draft: Worldview,
  clauses: readonly FeedbackClause[],
  revision: Revision,
): ApplyRevisionResult {
  const errors: RevisionError[] = [];
  const clauseCount = clauses.length;
  const edits = revision.edits ?? [];
  const ignored = revision.ignored ?? [];

  const workingBackground: Worldview["background"] = { ...draft.background };
  const workingTaboos: (string | null)[] = [...draft.taboos];
  const changes: WorldviewChange[] = [];

  const checkSources = (index: number, sources: readonly number[]): void => {
    if (sources.length === 0) {
      errors.push({ index, message: "sources 至少引用一个反馈短句序号" });
      return;
    }
    const seen = new Set<number>();
    for (const source of sources) {
      if (source < 1 || source > clauseCount) {
        errors.push({ index, message: `引用了不存在的反馈短句：${source}（共 ${clauseCount} 句）` });
      } else if (seen.has(source)) {
        errors.push({ index, message: `重复引用反馈短句：${source}` });
      }
      seen.add(source);
    }
  };

  /** 禁忌原文按去首尾空白比较；返回该序号当前可用的原文（已删除或越界返回 undefined） */
  const tabooAt = (at: number): string | undefined => {
    if (!Number.isInteger(at) || at < 1 || at > workingTaboos.length) return undefined;
    return workingTaboos[at - 1] ?? undefined;
  };

  edits.forEach((edit, index) => {
    checkSources(index, edit.sources);
    const value = edit.value?.trim();
    const hasAt = edit.at !== undefined;
    const hasExpected = edit.expected !== undefined;
    const field = edit.field;

    if (isScalarField(field)) {
      if (!hasAt && !hasExpected) {
        if (edit.op === "set") {
          if (value === undefined || value.length === 0) {
            errors.push({ index, message: `${FIELD_LABELS[field]}的 set 需要非空的 value` });
          } else {
            const before = workingBackground[field];
            changes.push({
              sources: [...edit.sources],
              field,
              op: "set",
              ...(before === undefined ? {} : { before }),
              after: value,
            });
            workingBackground[field] = value;
          }
        } else if (edit.op === "clear") {
          if (field === "geography") {
            errors.push({ index, message: "地理位置不能清除，只能设置新内容" });
          } else if (value !== undefined) {
            errors.push({ index, message: `${FIELD_LABELS[field]}的 clear 不接受 value` });
          } else {
            const before = workingBackground[field];
            changes.push({
              sources: [...edit.sources],
              field,
              op: "clear",
              ...(before === undefined ? {} : { before }),
            });
            delete workingBackground[field];
          }
        } else {
          errors.push({ index, message: `${FIELD_LABELS[field]}只支持 set 或 clear` });
        }
        return;
      }
      if (hasAt) errors.push({ index, message: `${FIELD_LABELS[field]}不接受 at（at 只用于禁忌）` });
      if (hasExpected) errors.push({ index, message: `${FIELD_LABELS[field]}不接受 expected（expected 只用于禁忌）` });
      return;
    }

    // taboos
    if (edit.op === "add") {
      if (hasAt) errors.push({ index, message: "新增禁忌不接受 at" });
      if (hasExpected) errors.push({ index, message: "新增禁忌不接受 expected" });
      if (value === undefined || value.length === 0) {
        errors.push({ index, message: "新增禁忌需要非空的 value" });
        return;
      }
      const duplicate = workingTaboos.findIndex((text) => text !== null && text.trim() === value);
      if (duplicate >= 0) {
        errors.push({ index, message: `新增禁忌与第 ${duplicate + 1} 条重复：「${value}」` });
        return;
      }
      changes.push({ sources: [...edit.sources], field: "taboos", op: "add", after: value });
      workingTaboos.push(value);
      return;
    }

    if (edit.op !== "update" && edit.op !== "remove") {
      errors.push({ index, message: "禁忌只支持 update、remove 或 add" });
      return;
    }
    if (!hasAt) {
      errors.push({ index, message: `${edit.op} 需要 at（禁忌序号）` });
      return;
    }
    if (!hasExpected) {
      errors.push({ index, message: `${edit.op} 需要 expected（该条禁忌的当前原文）` });
      return;
    }
    const current = tabooAt(edit.at!);
    if (current === undefined) {
      const actual = workingTaboos.length;
      errors.push({ index, message: `禁忌序号超出范围：${edit.at}（共 ${actual} 条，或该条已在本批删除）` });
      return;
    }
    if (edit.expected!.trim() !== current.trim()) {
      errors.push({ index, message: `第 ${edit.at} 条禁忌的当前原文是「${current}」，与 expected 不符` });
      return;
    }
    if (edit.op === "update") {
      if (value === undefined || value.length === 0) {
        errors.push({ index, message: "update 需要非空的 value" });
        return;
      }
      changes.push({
        sources: [...edit.sources],
        field: "taboos",
        op: "update",
        before: current,
        after: value,
      });
      workingTaboos[edit.at! - 1] = value;
      return;
    }
    if (value !== undefined) {
      errors.push({ index, message: "remove 不接受 value" });
      return;
    }
    changes.push({ sources: [...edit.sources], field: "taboos", op: "remove", before: current });
    workingTaboos[edit.at! - 1] = null;
  });

  const remaining = workingTaboos.filter((text): text is string => text !== null);
  if (remaining.length === 0) {
    errors.push({ index: 0, message: "至少保留一条禁忌" });
  }
  if (errors.length > 0) return { ok: false, errors };

  const nextIgnored: WorldviewIgnoredFeedback[] = [];
  for (const entry of ignored) {
    checkSources(0, entry.sources);
    for (const source of entry.sources) {
      const clause = clauses[source - 1];
      if (clause !== undefined) {
        nextIgnored.push({ index: clause.index, text: clause.text, reason: entry.reason });
      }
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  const nextDraft = worldviewSchema.parse({
    background: workingBackground,
    taboos: remaining,
  });
  return { ok: true, draft: nextDraft, changes, ignored: nextIgnored };
}

/** 循环内被拒提交的工具结果（恢复时据此重建反馈轮次） */
export const rejectedSubmitResultSchema = z.object({
  ok: z.literal(false),
  seq: z.number().int().positive(),
  feedback: feedbackRoundSchema,
  snapshot: worldviewSnapshotSchema,
  note: z.string(),
});
export type RejectedSubmitResult = z.infer<typeof rejectedSubmitResultSchema>;

/** 修改成功的工具结果（恢复时据此重建草稿与待展示改动） */
export const revisionAppliedResultSchema = z.object({
  ok: z.literal(true),
  seq: z.number().int().positive(),
  changes: z.array(worldviewChangeSchema),
  ignored: z.array(worldviewIgnoredFeedbackSchema),
  unaddressed: z.array(z.object({ index: z.number().int().positive(), text: z.string() })),
  snapshot: worldviewSnapshotSchema,
});
export type RevisionAppliedResult = z.infer<typeof revisionAppliedResultSchema>;

/** 世界观循环的草稿状态（进程内存；重启后由 rebuildLoopState 从消息重建） */
export interface WorldviewLoopState {
  draft?: Worldview;
  /** 草稿版本号：首次写入为 1，每次成功修改加一 */
  seq: number;
  feedback?: FeedbackRound;
  cited: Set<number>;
  ignored: Map<number, WorldviewIgnoredFeedback>;
  /** 自上一轮拒绝以来、尚未在确认卡上展示过的改动 */
  pendingChanges: WorldviewChange[];
}

export function emptyLoopState(): WorldviewLoopState {
  return { seq: 0, cited: new Set(), ignored: new Map(), pendingChanges: [] };
}

/**
 * 从已保存的消息重建循环状态。
 *
 * 只读工具结果里的结构化返回值：被拒结果给出反馈短句与该时刻的草稿；成功修改给出新快照
 *（版本号递增，取最大者）与改动的出处。旧版本的纯文本结果、错误结果一律忽略，视为空状态。
 */
export function rebuildLoopState(messages: readonly ModelMessage[]): WorldviewLoopState {
  const state = emptyLoopState();
  for (const message of messages) {
    if (message.role !== "tool" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part.type !== "tool-result") continue;
      const output = part.output;
      if (output.type !== "json") continue;
      if (part.toolName === "submit_worldview") {
        const rejected = rejectedSubmitResultSchema.safeParse(output.value);
        if (!rejected.success) continue;
        state.draft = draftOf(rejected.data.snapshot);
        state.seq = rejected.data.seq;
        state.feedback = rejected.data.feedback;
        state.cited = new Set();
        state.ignored = new Map();
        state.pendingChanges = [];
        continue;
      }
      if (part.toolName === "revise_worldview") {
        const applied = revisionAppliedResultSchema.safeParse(output.value);
        if (!applied.success) continue;
        if (applied.data.seq <= state.seq) continue;
        state.draft = draftOf(applied.data.snapshot);
        state.seq = applied.data.seq;
        state.pendingChanges.push(...applied.data.changes);
        for (const change of applied.data.changes) {
          for (const source of change.sources ?? []) state.cited.add(source);
        }
        for (const entry of applied.data.ignored) state.ignored.set(entry.index, entry);
      }
    }
  }
  return state;
}

/** 确认门视图：首轮不带改动；修订轮带本轮改动与未采纳项 */
export function buildWorldviewView(state: WorldviewLoopState): WorldviewView {
  const unaddressed =
    state.feedback === undefined ? [] : unaddressedClauses(state.feedback, state.cited, state.ignored);
  return {
    kind: "worldview",
    worldview: state.draft!,
    ...(state.pendingChanges.length === 0 ? {} : { changes: [...state.pendingChanges] }),
    ...(unaddressed.length === 0 ? {} : { unaddressed }),
    ...(state.ignored.size === 0
      ? {}
      : { ignored: [...state.ignored.values()].sort((a, b) => a.index - b.index) }),
  };
}
