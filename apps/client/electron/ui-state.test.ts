import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DEFAULT_UI_STATE,
  normalizeUiState,
  readUiStateFile,
  writeUiStateFile,
} from "./ui-state";

/**
 * ui-state 单元测试：字段归一（trim / 非字符串归 null / 未知字段忽略）、
 * 文件读写往返与损坏容错——界面状态丢失只影响下次启动的默认选中，
 * 因此任何异常都必须静默回落到「无记录」，不允许抛错阻塞浏览。
 */

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function tempStateFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "novel-ui-state-"));
  tempDirs.push(dir);
  return join(dir, "nested", "ui-state.json");
}

describe("normalizeUiState", () => {
  test("合法对象 trim 后透传", () => {
    expect(normalizeUiState({ lastNovelId: " 0192a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b " })).toEqual({
      lastNovelId: "0192a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b",
    });
  });

  test("空串 / 非字符串 / 非法输入一律归 null（不自动选中）", () => {
    expect(normalizeUiState({ lastNovelId: "" })).toEqual({ lastNovelId: null });
    expect(normalizeUiState({ lastNovelId: "   " })).toEqual({ lastNovelId: null });
    expect(normalizeUiState({ lastNovelId: 42 })).toEqual({ lastNovelId: null });
    expect(normalizeUiState({ lastNovelId: null })).toEqual({ lastNovelId: null });
    expect(normalizeUiState(null)).toEqual(DEFAULT_UI_STATE);
    expect(normalizeUiState("junk")).toEqual(DEFAULT_UI_STATE);
    expect(normalizeUiState([])).toEqual(DEFAULT_UI_STATE);
  });

  test("未知字段忽略（前向兼容手工编辑）", () => {
    expect(normalizeUiState({ lastNovelId: "n-1", extra: "ignored" })).toEqual({ lastNovelId: "n-1" });
  });
});

describe("ui-state 文件读写", () => {
  test("写入自动建目录，读回一致（人类可读两空格缩进）", () => {
    const filePath = tempStateFile();
    const saved = writeUiStateFile(filePath, { lastNovelId: "novel-a" });
    expect(saved).toEqual({ lastNovelId: "novel-a" });
    expect(readFileSync(filePath, "utf8")).toBe(`{\n  "lastNovelId": "novel-a"\n}\n`);
    expect(readUiStateFile(filePath)).toEqual({ lastNovelId: "novel-a" });
  });

  test("清空记录：写 null 后读回 null", () => {
    const filePath = tempStateFile();
    writeUiStateFile(filePath, { lastNovelId: "novel-a" });
    writeUiStateFile(filePath, { lastNovelId: null });
    expect(readUiStateFile(filePath)).toEqual({ lastNovelId: null });
  });

  test("文件不存在 / 损坏 JSON / 字段非法均回落默认", () => {
    const filePath = tempStateFile();
    // 目录与文件都不存在：读取不建目录、不抛错
    expect(readFileSyncIfExists(filePath)).toBeNull();
    expect(readUiStateFile(filePath)).toEqual(DEFAULT_UI_STATE);

    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, "{ this is not json");
    expect(readUiStateFile(filePath)).toEqual(DEFAULT_UI_STATE);

    writeFileSync(filePath, JSON.stringify({ lastNovelId: 123 }));
    expect(readUiStateFile(filePath)).toEqual(DEFAULT_UI_STATE);
  });
});

function readFileSyncIfExists(filePath: string): string | null {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}
