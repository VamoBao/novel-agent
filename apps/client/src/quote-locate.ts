import { indexChapterParagraphs, type ChapterIssue, type DocumentEntry } from "@novel/shared";

type ProseAnchor = Extract<ChapterIssue["evidence"][number], { source: "prose" }>["anchor"];

export type QuoteLocation =
  | { kind: "located"; start: number; end: number }
  | { kind: "moved" }
  | { kind: "changed" };

function uniqueIn(text: string, needle: string): number | null {
  const offset = text.indexOf(needle);
  return offset < 0 || text.indexOf(needle, offset + 1) >= 0 ? null : offset;
}

/** 后续版本只有段号、位置和可用上下文均对得上时才可定位。 */
export function locateQuote(
  prose: string,
  anchor: ProseAnchor,
  document: Pick<DocumentEntry, "id" | "revision">,
): QuoteLocation {
  const { quote, prefix, suffix } = anchor;
  if (!quote.length || !prose.includes(quote)) return { kind: "changed" };
  const sameVersion = document.id === anchor.documentId
    && (document.revision === undefined || document.revision === anchor.revision);
  if (!sameVersion && !prefix && !suffix) return { kind: "moved" };

  const paragraph = indexChapterParagraphs(prose).find(item => String(item.id) === anchor.paragraphId);
  if (!paragraph) return { kind: "moved" };
  const context = prefix + quote + suffix;
  const offset = uniqueIn(paragraph.text, context);
  if (offset === null) return { kind: "moved" };
  const start = paragraph.start + offset + prefix.length;
  if (anchor.start !== undefined && start !== anchor.start) return { kind: "moved" };
  if (!sameVersion && uniqueIn(prose, context) !== paragraph.start + offset) return { kind: "moved" };
  return { kind: "located", start, end: start + quote.length };
}

/** 章卡证据行是否需要「定位原文」按钮（正文型证据且不处于编辑态） */
export function isLocatableEvidence(issue: ChapterIssue): boolean {
  return issue.evidence.some(item => item.source === "prose");
}
