const tokens = new Intl.NumberFormat("zh-CN");
export const formatTokens = (value: number): string => tokens.format(value);

export function formatCount(value: number | null, responses: number): string {
  if (value === null) return responses ? "未上报" : "0";
  return formatTokens(value);
}
