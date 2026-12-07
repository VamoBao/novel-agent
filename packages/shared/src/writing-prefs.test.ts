import { describe, expect, test } from "bun:test";
import {
  CHAPTER_LENGTH_BOUND_MAX,
  CHAPTER_LENGTH_BOUND_MIN,
  DEFAULT_CHAPTER_LENGTH_MAX,
  DEFAULT_CHAPTER_LENGTH_MIN,
  novelWritingPrefsSchema,
  resolveChapterLength,
  type WritingPrefsOverride,
} from "./writing-prefs";

describe("novelWritingPrefsSchema", () => {
  test("全空（清空覆盖）与完整设置均合法", () => {
    expect(
      novelWritingPrefsSchema.parse({ chapterLengthMin: null, chapterLengthMax: null }),
    ).toEqual({
      chapterLengthMin: null,
      chapterLengthMax: null,
    });
    expect(novelWritingPrefsSchema.parse({ chapterLengthMin: 3000, chapterLengthMax: 4500 })).toEqual({
      chapterLengthMin: 3000,
      chapterLengthMax: 4500,
    });
  });

  test("篇幅只设一半拒绝；min > max 拒绝", () => {
    expect(() =>
      novelWritingPrefsSchema.parse({ chapterLengthMin: 3000, chapterLengthMax: null }),
    ).toThrow("同时");
    expect(() =>
      novelWritingPrefsSchema.parse({ chapterLengthMin: 5000, chapterLengthMax: 4000 }),
    ).toThrow("不能大于");
  });

  test("边界值与越界值校验", () => {
    expect(() =>
      novelWritingPrefsSchema.parse({
        chapterLengthMin: CHAPTER_LENGTH_BOUND_MIN - 1,
        chapterLengthMax: 3000,
      }),
    ).toThrow();
    expect(() =>
      novelWritingPrefsSchema.parse({
        chapterLengthMin: 2000,
        chapterLengthMax: CHAPTER_LENGTH_BOUND_MAX + 1,
      }),
    ).toThrow();
    // 边界值本身合法
    expect(
      novelWritingPrefsSchema.parse({
        chapterLengthMin: CHAPTER_LENGTH_BOUND_MIN,
        chapterLengthMax: CHAPTER_LENGTH_BOUND_MAX,
      }),
    ).toEqual({ chapterLengthMin: CHAPTER_LENGTH_BOUND_MIN, chapterLengthMax: CHAPTER_LENGTH_BOUND_MAX });
  });

  test("历史载荷中残留的文风阈值被忽略（不报错、不进入结果）", () => {
    const parsed = novelWritingPrefsSchema.parse({
      chapterLengthMin: 3000,
      chapterLengthMax: 4500,
      stylePassScore: 85,
    });
    expect(parsed).toEqual({ chapterLengthMin: 3000, chapterLengthMax: 4500 });
    expect("stylePassScore" in parsed).toBe(false);
  });
});

describe("resolveChapterLength", () => {
  const level = (min: number | null, max: number | null): WritingPrefsOverride => ({
    chapterLengthMin: min,
    chapterLengthMax: max,
  });

  test("小说级优先于系统级，系统级优先于内置默认", () => {
    expect(resolveChapterLength(level(3000, 4500), level(1500, 2500))).toEqual({ min: 3000, max: 4500 });
    expect(resolveChapterLength(null, level(1500, 2500))).toEqual({ min: 1500, max: 2500 });
    expect(resolveChapterLength(null, null)).toEqual({
      min: DEFAULT_CHAPTER_LENGTH_MIN,
      max: DEFAULT_CHAPTER_LENGTH_MAX,
    });
    expect(resolveChapterLength()).toEqual({ min: DEFAULT_CHAPTER_LENGTH_MIN, max: DEFAULT_CHAPTER_LENGTH_MAX });
  });

  test("半设或乱序的层防御性跳过，整体回落下一级（不拼接两层的端点）", () => {
    expect(resolveChapterLength(level(3000, null), level(1500, 2500))).toEqual({ min: 1500, max: 2500 });
    expect(resolveChapterLength(level(5000, 4000), level(1500, 2500))).toEqual({ min: 1500, max: 2500 });
    // 系统级也半设 → 内置默认
    expect(resolveChapterLength(level(3000, null), level(1500, null))).toEqual({
      min: DEFAULT_CHAPTER_LENGTH_MIN,
      max: DEFAULT_CHAPTER_LENGTH_MAX,
    });
  });
});
