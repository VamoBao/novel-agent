import {
  AUTOSAVE_INTERVAL_MINUTES_MAX,
  AUTOSAVE_INTERVAL_MINUTES_MIN,
  DEFAULT_AUTOSAVE_INTERVAL_MINUTES,
} from "@novel/shared";

/**
 * 正文编辑自动保存间隔的设置页表单解析（渲染层纯函数——渲染层对 electron 模块零运行时 import，
 * 边界与默认值取自 shared）。
 */

/** 已保存的间隔 → 表单字符串。间隔永远有生效值（设置层归一后为 1~60 的整数），不留空 */
export function autosaveIntervalToForm(minutes: number | undefined): string {
  return String(minutes ?? DEFAULT_AUTOSAVE_INTERVAL_MINUTES);
}

/**
 * 表单字符串 → 保存值：留空 = 默认间隔；非空须为边界内的整数，否则报错不可提交——
 * 与同分类的写作偏好字段同一规则（非法值明确报错，不静默改写成别的数）。
 */
export function parseAutosaveIntervalForm(
  value: string,
): { ok: true; minutes: number } | { ok: false; error: string } {
  const trimmed = value.trim();
  if (trimmed.length === 0) return { ok: true, minutes: DEFAULT_AUTOSAVE_INTERVAL_MINUTES };
  const range = `自动保存间隔须为 ${AUTOSAVE_INTERVAL_MINUTES_MIN}~${AUTOSAVE_INTERVAL_MINUTES_MAX} 的整数（分钟）`;
  if (!/^\d+$/.test(trimmed)) return { ok: false, error: range };
  const parsed = Number.parseInt(trimmed, 10);
  if (parsed < AUTOSAVE_INTERVAL_MINUTES_MIN || parsed > AUTOSAVE_INTERVAL_MINUTES_MAX) {
    return { ok: false, error: range };
  }
  return { ok: true, minutes: parsed };
}
