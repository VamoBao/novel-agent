import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/**
 * 客户端界面状态（主进程持有）：与 settings.json（用户配置）分开存放，
 * 因为这里是**会话痕迹**而非配置——记录上次选中的小说等界面上下文，
 * 丢失或损坏只影响下次启动的默认选中，不影响任何创作数据。
 *
 * 明文 JSON 存 Electron userData 目录（ui-state.json，不进仓库、不入 git）。
 * 单字段 `lastNovelId`：null = 从未选中过；小说被删除后由渲染层发现
 * 命中不到列表并写回 null。刻意不 import electron，可在 bun:test 下直接测。
 */

export interface UiState {
  /** 上次选中的小说创作 ID；null = 无记录（启动不自动选中） */
  lastNovelId: string | null;
}

export const DEFAULT_UI_STATE: UiState = { lastNovelId: null };

/** 还原为合法界面状态：未知字段忽略（前向兼容手工编辑），非字符串 / 空串归 null */
export function normalizeUiState(raw: unknown): UiState {
  const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const value = source.lastNovelId;
  const lastNovelId = typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
  return { lastNovelId };
}

/** 读取界面状态（不存在 / 损坏一律返回默认——等价未记录，启动不自动选中） */
export function readUiStateFile(filePath: string): UiState {
  try {
    return normalizeUiState(JSON.parse(readFileSync(filePath, "utf8")));
  } catch {
    return normalizeUiState(null);
  }
}

/** 保存界面状态（自动建目录，人类可读的两空格缩进） */
export function writeUiStateFile(filePath: string, state: UiState): UiState {
  const normalized = normalizeUiState(state);
  if (!existsSync(dirname(filePath))) {
    mkdirSync(dirname(filePath), { recursive: true });
  }
  writeFileSync(filePath, `${JSON.stringify(normalized, null, 2)}\n`);
  return normalized;
}
