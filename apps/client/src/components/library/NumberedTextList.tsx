/** 只读编号列表：编号从 01 起、至少两位，三位及以上完整显示；正文保留原始换行。
 *  空列表不渲染，是否展示空态由调用方决定。 */
export function NumberedTextList({ items }: { items: readonly string[] }) {
  if (items.length === 0) return null;
  return <ol className="numbered-text-list">{items.map((item, index) =>
    <li key={index}><span aria-hidden>{String(index + 1).padStart(2, "0")}</span><p>{item}</p></li>,
  )}</ol>;
}
