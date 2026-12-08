export interface ChapterParagraph {
  id: number;
  start: number;
  end: number;
  text: string;
  insertBefore: number | null;
  insertAfter: number | null;
}

/** 校审补丁与章卡引文共用的段落索引，保留原文中的 UTF-16 位置。 */
export function indexChapterParagraphs(content: string): ChapterParagraph[] {
  const blankLine = /\r?\n[^\S\r\n]*\r?\n/;
  const separator = blankLine.test(content) ? /\r?\n(?:[^\S\r\n]*\r?\n)+/g : /\r?\n/g;
  const paragraphs: ChapterParagraph[] = [];

  function addSpan(start: number, end: number) {
    const text = content.slice(start, end);
    if (!text.trim()) return;
    const first = start + text.length - text.trimStart().length;
    const last = start + text.trimEnd().length;
    const breaks = content.slice(first, last).matchAll(/[。！？!?]+[”’」』）】"]*/g);
    let cursor = first;
    if (last - first > 480) {
      for (const match of breaks) {
        const boundary = first + match.index + match[0].length;
        if (boundary - cursor < 240 || boundary === last) continue;
        paragraphs.push({ id: paragraphs.length + 1, start: cursor, end: boundary, text: content.slice(cursor, boundary), insertBefore: cursor === first ? start : null, insertAfter: null });
        cursor = boundary;
      }
    }
    paragraphs.push({ id: paragraphs.length + 1, start: cursor, end: last, text: content.slice(cursor, last), insertBefore: cursor === first ? start : null, insertAfter: end });
  }

  let start = 0;
  for (const match of content.matchAll(separator)) {
    addSpan(start, match.index);
    start = match.index + match[0].length;
  }
  addSpan(start, content.length);
  return paragraphs;
}
