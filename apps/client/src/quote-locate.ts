import type { ChapterIssue } from "@novel/shared";

/**
 * 待人工处理问题的原文定位（章卡「定位原文」）。
 *
 * 校审证据带的是**生成时**的引用位置：段号 + 原句 + 前后缀（见 shared TextAnchor）。
 * 人工改写正文后原锚句可能已被删改，而同样的短引仍可能出现在别处——只按「全文唯一
 * 短引」查找会跳到错误段落。因此先按锚点核对原位置：
 *
 * 1. 前后缀 + 原句仍能唯一定位 → 原位置未变，跳这里；
 * 2. 原句仍在全文但原位置已变化 → 不再猜测，状态为「moved」（界面提示原位置已变化）；
 * 3. 原句在全文里唯一且没有任何锚点上下文 → 按唯一短引定位（安全的一处）；
 * 4. 原句已不在全文 → 「changed」（正文已改，无处可跳）。
 */
export type QuoteLocation =
  | { kind: "located"; start: number; end: number }
  | { kind: "moved" }
  | { kind: "changed" };

/** 在 scope 内找「前缀 + 原句 + 后缀」的唯一位置；scope 缺省为全文 */
function uniqueIn(text: string, needle: string): number | null {
  const offset = text.indexOf(needle);
  return offset < 0 || text.indexOf(needle, offset + 1) >= 0 ? null : offset;
}

export function locateQuote(
  prose: string,
  anchor: { quote: string; prefix: string; suffix: string },
): QuoteLocation {
  const { quote, prefix, suffix } = anchor;
  if (!quote.length) return { kind: "changed" };
  // ① 原位置仍在：前后缀 + 原句整体唯一
  if (prefix.length > 0 || suffix.length > 0) {
    const whole = prefix + quote + suffix;
    const offset = uniqueIn(prose, whole);
    if (offset !== null) {
      const start = offset + prefix.length;
      return { kind: "located", start, end: start + quote.length };
    }
  }
  // ② 原句仍在全文：位置已变（或已有多处），不猜落点
  if (prose.includes(quote)) {
    // 没有任何锚点上下文可核对时，唯一短引仍可安全定位
    if (!prefix && !suffix) {
      const only = uniqueIn(prose, quote);
      if (only !== null) return { kind: "located", start: only, end: only + quote.length };
    }
    return { kind: "moved" };
  }
  return { kind: "changed" };
}

/** 章卡证据行是否需要「定位原文」按钮（正文型证据且不处于编辑态） */
export function isLocatableEvidence(issue: ChapterIssue): boolean {
  return issue.evidence.some(item => item.source === "prose");
}
