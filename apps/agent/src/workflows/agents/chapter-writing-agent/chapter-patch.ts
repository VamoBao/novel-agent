import { z } from "zod";
import { indexChapterParagraphs, type ChapterParagraph } from "@novel/shared";

export interface Draft {
  version: number;
  content: string;
  paragraphs: ChapterParagraph[];
}

export const targetSchema = z.object({
  paragraph: z.number().int().positive(),
  operation: z.enum(["replace", "insert-before", "insert-after"]),
});

export const chapterPatchSchema = z.object({
  draftVersion: z.number().int().positive(),
  edits: z.array(targetSchema.extend({ original: z.string(), text: z.string() })),
});

export type EditTarget = z.infer<typeof targetSchema>;
export type ChapterPatch = z.infer<typeof chapterPatchSchema>;

export function indexDraft(content: string, version: number): Draft {
  return { version, content, paragraphs: indexChapterParagraphs(content) };
}

export class InvalidChapterPatch extends Error {}

export interface AppliedEdit {
  paragraph: number;
  original: string;
  operation: EditTarget["operation"];
  start: number;
  end: number;
}

export function applyChapterPatch(draft: Draft, patch: ChapterPatch, targets: readonly EditTarget[]) {
  if (patch.draftVersion !== draft.version) throw new InvalidChapterPatch("补丁稿号已过期");
  const ranges = patch.edits.map((edit) => {
    const paragraph = draft.paragraphs[edit.paragraph - 1];
    if (!paragraph || !targets.some(target => target.paragraph === edit.paragraph && target.operation === edit.operation)) {
      throw new InvalidChapterPatch("补丁尝试编辑未授权位置");
    }
    // 逐字核对语义目标；比较和替换均使用原文索引，重复正文不会造成串段。
    if (paragraph.text !== edit.original) throw new InvalidChapterPatch("补丁原文与当前段落不一致");
    if (!edit.text.trim()) throw new InvalidChapterPatch("补丁包含空文本");
    const newline = draft.content.includes("\r\n") ? "\r\n" : "\n";
    const gap = newline.repeat(2);
    const text = edit.text.trim().replace(/\r?\n/g, newline);
    const position = edit.operation === "insert-before" ? paragraph.insertBefore : paragraph.insertAfter;
    if (edit.operation !== "replace" && position === null) throw new InvalidChapterPatch("应在完整段落的边界补写");
    if (text.length > Math.max(480, paragraph.text.length * 2)) throw new InvalidChapterPatch("补丁超出了局部段落的篇幅");
    const source = { paragraph: edit.paragraph, original: edit.original, operation: edit.operation };
    switch (edit.operation) {
      case "replace": return { source, start: paragraph.start, end: paragraph.end, text };
      case "insert-before": return { source, start: position!, end: position!, text: text + gap };
      case "insert-after": return { source, start: position!, end: position!, text: gap + text };
    }
  }).sort((a, b) => a.start - b.start || a.end - b.end);
  let cursor = 0;
  let previous: (typeof ranges)[number] | undefined;
  const pieces: string[] = [];
  const changes: AppliedEdit[] = [];
  let delta = 0;
  for (const range of ranges) {
    if (previous && (range.start < previous.end || (range.start === range.end && previous.start === range.start))) {
      throw new InvalidChapterPatch("补丁编辑重复或范围重叠");
    }
    pieces.push(draft.content.slice(cursor, range.start), range.text);
    const start = range.start + delta;
    changes.push({ ...range.source, start, end: start + range.text.length });
    delta += range.text.length - (range.end - range.start);
    cursor = range.end;
    previous = range;
  }
  const result = pieces.join("") + draft.content.slice(cursor);
  if (result === draft.content) throw new InvalidChapterPatch("补丁没有产生正文差异");
  return { content: result, changes };
}
