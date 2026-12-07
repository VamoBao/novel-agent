import { describe, expect, test } from "bun:test";
import {
  AUTOSAVE_INTERVAL_MINUTES_MAX,
  AUTOSAVE_INTERVAL_MINUTES_MIN,
  DEFAULT_AUTOSAVE_INTERVAL_MINUTES,
} from "@novel/shared";
import { autosaveIntervalToForm, parseAutosaveIntervalForm } from "./autosave-interval-form";

describe("parseAutosaveIntervalForm", () => {
  test("边界内整数透传；前后空白忽略", () => {
    expect(parseAutosaveIntervalForm(String(AUTOSAVE_INTERVAL_MINUTES_MIN))).toEqual({
      ok: true,
      minutes: AUTOSAVE_INTERVAL_MINUTES_MIN,
    });
    expect(parseAutosaveIntervalForm(String(AUTOSAVE_INTERVAL_MINUTES_MAX))).toEqual({
      ok: true,
      minutes: AUTOSAVE_INTERVAL_MINUTES_MAX,
    });
    expect(parseAutosaveIntervalForm(" 7 ")).toEqual({ ok: true, minutes: 7 });
  });

  test("留空回落默认间隔", () => {
    expect(parseAutosaveIntervalForm("")).toEqual({ ok: true, minutes: DEFAULT_AUTOSAVE_INTERVAL_MINUTES });
    expect(parseAutosaveIntervalForm("   ")).toEqual({ ok: true, minutes: DEFAULT_AUTOSAVE_INTERVAL_MINUTES });
  });

  test("越界、小数、负数、非数字一律报错（不静默改写成别的数）", () => {
    for (const invalid of [
      String(AUTOSAVE_INTERVAL_MINUTES_MIN - 1),
      String(AUTOSAVE_INTERVAL_MINUTES_MAX + 1),
      "2.5",
      "-3",
      "abc",
      "１０",
      "5分钟",
    ]) {
      const result = parseAutosaveIntervalForm(invalid);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain(`${AUTOSAVE_INTERVAL_MINUTES_MIN}~${AUTOSAVE_INTERVAL_MINUTES_MAX}`);
    }
  });
});

describe("autosaveIntervalToForm", () => {
  test("已保存值回填为字符串；缺值（旧载荷）回填默认", () => {
    expect(autosaveIntervalToForm(15)).toBe("15");
    expect(autosaveIntervalToForm(undefined)).toBe(String(DEFAULT_AUTOSAVE_INTERVAL_MINUTES));
  });
});
