import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  autosaveIntervalMinutesSchema,
  DEFAULT_CHAPTER_REPAIR_ATTEMPTS,
  chapterLengthBoundSchema,
  DEFAULT_AUTOSAVE_INTERVAL_MINUTES,
  parseModelProvider,
  resolveAgentModelProvider,
  resolveReviewModelProvider,
  resolveWritingModelProvider,
  type ModelProvider,
} from "@novel/shared";

/**
 * 客户端应用配置（主进程持有，agent 子进程经环境变量注入读取）：
 * VS Code 式**明文 JSON**（用户决策）存于 Electron userData 目录
 * （settings.json，不进仓库、不入 git）——外观主题（system / light / dark，
 * main 侧 applyTheme 设 nativeTheme.themeSource）、Agent 会话模型（Key + 模型名 +
 * Base URL + **接口类型 provider**：openai / deepseek / claude）、写作模型与
 * 校审模型（同四字段，模型名 / Key / Base URL 三项需同时配置，留空回落
 * Agent 模型）与**写作偏好系统级默认**（章节篇幅 min/max，null=未设置回落
 * 内置默认 2000~3000；单本小说可在书库右键「写作偏好」单独覆盖，优先级更高；
 * 2026-12-07 起文风不再设合格线）。校审模型用于章节正文三段审校，三项未配齐时
 * 整体回落 Agent 模型。另有**正文编辑自动保存间隔**（autosaveIntervalMinutes，
 * 分钟整数 1~60、默认 2）——纯客户端行为，由编辑器定时器读取，不注入子进程。
 *
 * provider 为空串表示**历史配置未设置**：agent 侧按有效地址迁移（DeepSeek 官方
 * 地址 → deepseek，其余 → openai；Agent 地址留空沿用 DeepSeek，独立写作 / 校审
 * 落 OpenAI），设置页按同一规则回显生效选项。此处刻意**不按地址推断**——否则
 * 「设置里留空的 provider」会遮蔽 `.env` / 继承环境里已配置的值。
 *
 * 优先级（resolveModelEnv / resolveWritingEnv）：设置文件 > 根目录 `.env` >
 * 继承的环境变量；模型解析结果仍以 `AGENT_MODEL_*` / `WRITING_MODEL_*` /
 * `REVIEW_MODEL_*` 注入子进程（childEnv），写作偏好以 `NOVEL_CHAPTER_LENGTH_MIN/MAX`
 * 注入，providers 层（apps/agent）统一读取。
 *
 * 本模块刻意不 import electron（app.getPath 由调用方传入），保持可在
 * bun:test 下直接导入测试。
 */

/** 主题三态：与 Electron nativeTheme.themeSource 原生枚举一一对应，零转换 */
export const THEMES = ["system", "light", "dark"] as const;
export type ThemeSetting = (typeof THEMES)[number];

/** 写作偏好（系统级默认）：null = 未设置（正文生成回落内置默认，或被小说级覆盖之外的部分回落至此） */
export interface WritingPrefsSettings {
  chapterLengthMin: number | null;
  chapterLengthMax: number | null;
}

/** 模型连接配置（Agent 与写作模型同形态）：provider 空串 = 历史配置未设置（agent 侧按有效地址迁移） */
export interface ModelSettings {
  provider: ModelProvider | "";
  apiKey: string;
  modelName: string;
  baseUrl: string;
}

export interface AppSettings {
  /** 外观主题：跟随系统（默认）/ 浅色 / 深色；main 侧经 applyTheme 设 nativeTheme.themeSource */
  theme: ThemeSetting;
  /** Agent 会话模型：世界观 / 角色 / 大纲 / 章节规划等工作流共用，也是写作 / 校审未配齐时的回落 */
  agentModel: ModelSettings;
  /** 写作模型：章节正文生成专用；三项留空回落 Agent 模型 */
  writingModel: ModelSettings;
  /** 校审模型：章节正文三段审校专用；三项留空回落 Agent 模型 */
  reviewModel: ModelSettings;
  /** 写作偏好（章节正文生成）的系统级默认；单本小说的「写作偏好」覆盖优先级更高 */
  writing: WritingPrefsSettings;
  /** 章节正文产物输出根目录；空串 = 未设置（打包态默认 userData/output、开发态默认仓库 output/） */
  outputDir: string;
  /** 正文手动编辑的自动保存间隔（分钟，1~60 整数）；旧 settings.json 缺省 / 非法归默认 2。
   *  纯客户端行为（编辑器定时器读取），不注入 agent 子进程 */
  autosaveIntervalMinutes: number;
  chapterRepairAttempts?: number;
}

export const DEFAULT_SETTINGS: AppSettings = {
  theme: "system",
  // provider 留空：agent 侧按有效地址迁移（全新配置的 Agent 落 DeepSeek、独立写作 / 校审落 OpenAI）
  agentModel: { provider: "", apiKey: "", modelName: "", baseUrl: "" },
  writingModel: { provider: "", modelName: "", apiKey: "", baseUrl: "" },
  reviewModel: { provider: "", modelName: "", apiKey: "", baseUrl: "" },
  writing: { chapterLengthMin: null, chapterLengthMax: null },
  outputDir: "",
  autosaveIntervalMinutes: DEFAULT_AUTOSAVE_INTERVAL_MINUTES,
  chapterRepairAttempts: DEFAULT_CHAPTER_REPAIR_ATTEMPTS,
};

/** 单字段还原：非字符串一律空串，字符串 trim（粘贴的换行/空白无效化） */
function normalizeString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** 组内字段还原：未知字段丢弃、非字符串归空串（K 为字面量键组，返回对应形状） */
function normalizeGroup<K extends string>(raw: unknown, keys: readonly K[]): Record<K, string> {
  const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const result = {} as Record<K, string>;
  for (const key of keys) {
    result[key] = normalizeString(source[key]);
  }
  return result;
}

/** provider 还原：三合法值透传，缺省 / 手改非法值归空串（= 历史配置未设置） */
function normalizeProvider(value: unknown): ModelProvider | "" {
  return parseModelProvider(value) ?? "";
}

/** 模型组字段（Agent 与写作模型同形态：Key + 模型名 + Base URL） */
const MODEL_FIELDS = ["apiKey", "modelName", "baseUrl"] as const;

/** 模型组还原：provider 单独归一（不推断），其余字符串字段 trim / 非字符串归空串 */
function normalizeModelGroup(raw: unknown): ModelSettings {
  const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return { provider: normalizeProvider(source.provider), ...normalizeGroup(source, MODEL_FIELDS) };
}

/** 主题枚举还原：非三合法值（缺省 / 手改 settings.json 写错）一律回「跟随系统」 */
function normalizeTheme(value: unknown): ThemeSetting {
  return typeof value === "string" && (THEMES as readonly string[]).includes(value)
    ? (value as ThemeSetting)
    : "system";
}

/** 写作偏好单字段还原：整数且在边界内保留，其余（缺省 / 非数字 / 越界）归 null（未设置） */
function normalizeWritingValue(
  value: unknown,
  bounds: typeof chapterLengthBoundSchema,
): number | null {
  return typeof value === "number" && bounds.safeParse(value).success ? value : null;
}

/** 写作偏好组还原：逐字段独立校验（篇幅成对与否交给解析层的防御性规则）
 *  历史 settings.json 残留的 stylePassScore 直接丢弃（文风不再设合格线） */
function normalizeWritingGroup(raw: unknown): WritingPrefsSettings {
  const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    chapterLengthMin: normalizeWritingValue(source.chapterLengthMin, chapterLengthBoundSchema),
    chapterLengthMax: normalizeWritingValue(source.chapterLengthMax, chapterLengthBoundSchema),
  };
}

/** 自动保存间隔还原：整数且在边界内保留，其余（缺省 / 手改非法）归默认 2 分钟 */
function normalizeAutosaveInterval(value: unknown): number {
  return typeof value === "number" && autosaveIntervalMinutesSchema.safeParse(value).success
    ? value
    : DEFAULT_AUTOSAVE_INTERVAL_MINUTES;
}

/** 还原为合法设置对象：未知字段忽略（前向兼容手工编辑）、字符串 trim / 非字符串归空串、theme 枚举非法归 system、provider 非法归空串、写作偏好非法值归 null、自动保存间隔非法归默认 */
export function normalizeSettings(raw: unknown): AppSettings {
  const source = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  return {
    theme: normalizeTheme(source.theme),
    agentModel: normalizeModelGroup(
      Object.hasOwn(source, "agentModel") ? source.agentModel : source.deepseek,
    ),
    writingModel: normalizeModelGroup(source.writingModel),
    reviewModel: normalizeModelGroup(source.reviewModel),
    writing: normalizeWritingGroup(source.writing),
    outputDir: normalizeString(source.outputDir),
    autosaveIntervalMinutes: normalizeAutosaveInterval(source.autosaveIntervalMinutes),
    chapterRepairAttempts: typeof source.chapterRepairAttempts === "number" &&
      Number.isSafeInteger(source.chapterRepairAttempts) && source.chapterRepairAttempts > 0
      ? source.chapterRepairAttempts : DEFAULT_CHAPTER_REPAIR_ATTEMPTS,
  };
}

/** 读取设置文件（不存在 / 损坏一律返回全空默认——等价未配置，.env 兜底） */
export function readSettingsFile(filePath: string): AppSettings {
  try {
    return normalizeSettings(JSON.parse(readFileSync(filePath, "utf8")));
  } catch {
    return normalizeSettings(null);
  }
}

/** 保存设置文件（自动建目录，人类可读的两空格缩进） */
export function writeSettingsFile(filePath: string, settings: AppSettings): AppSettings {
  const normalized = normalizeSettings(settings);
  if (!existsSync(dirname(filePath))) {
    mkdirSync(dirname(filePath), { recursive: true });
  }
  writeFileSync(filePath, `${JSON.stringify(normalized, null, 2)}\n`);
  return normalized;
}

/** 模型相关环境变量清单（settings.json 字段 → 注入子进程的变量名） */
const MODEL_ENV_ENTRIES = [
  ["agentModel", "provider", "AGENT_MODEL_PROVIDER", undefined],
  ["agentModel", "apiKey", "AGENT_MODEL_API_KEY", "DEEPSEEK_API_KEY"],
  ["agentModel", "modelName", "AGENT_MODEL_NAME", "DEEPSEEK_MODEL_NAME"],
  ["agentModel", "baseUrl", "AGENT_MODEL_BASE_URL", undefined],
  ["writingModel", "provider", "WRITING_MODEL_PROVIDER", undefined],
  ["writingModel", "modelName", "WRITING_MODEL_NAME", undefined],
  ["writingModel", "apiKey", "WRITING_MODEL_API_KEY", undefined],
  ["writingModel", "baseUrl", "WRITING_MODEL_BASE_URL", undefined],
  ["reviewModel", "provider", "REVIEW_MODEL_PROVIDER", undefined],
  ["reviewModel", "modelName", "REVIEW_MODEL_NAME", undefined],
  ["reviewModel", "apiKey", "REVIEW_MODEL_API_KEY", undefined],
  ["reviewModel", "baseUrl", "REVIEW_MODEL_BASE_URL", undefined],
] as const;

/** 从（可能是 null/undefined 的）候选值里取第一个非空串 */
function firstNonEmpty(...candidates: Array<string | undefined>): string {
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }
  return "";
}

/**
 * 三级优先级解析为注入子进程的环境变量：设置文件 > `.env`（调用方解析的
 * 键值表）> 继承的父进程环境变量。返回恰好含十二个模型变量的键值表，
 * **空串表示三层均未配置**（调用方须从子进程 env 中删除该键——空串会让
 * provider 侧「未配置」判定与默认值逻辑失真）。provider 同款逐层下探：
 * 没有显式配置 provider 的来源不遮蔽下一层已配置的值（由 agent 侧按
 * 最终生效的地址迁移）。
 */
export function resolveModelEnv(
  settings: AppSettings,
  dotenv: Readonly<Record<string, string>>,
  inherited: NodeJS.ProcessEnv,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [group, field, envKey, legacyKey] of MODEL_ENV_ENTRIES) {
    // 先按来源优先级查找，同一来源内通用变量先于旧变量。
    env[envKey] = firstNonEmpty(
      settings[group][field],
      dotenv[envKey],
      legacyKey ? dotenv[legacyKey] : undefined,
      inherited[envKey],
      legacyKey ? inherited[legacyKey] : undefined,
    );
  }
  return env;
}

/** 写作偏好环境变量清单（settings.json 字段 → 注入子进程的变量名） */
const WRITING_ENV_ENTRIES = [
  ["chapterLengthMin", "NOVEL_CHAPTER_LENGTH_MIN"],
  ["chapterLengthMax", "NOVEL_CHAPTER_LENGTH_MAX"],
] as const;

/**
 * 写作偏好的三级优先级解析（设置文件 > `.env` > 继承的环境变量）：
 * 只输出**已解析到值**的键（调用方直接覆盖注入）；三层均未配置时不输出——
 * agent 侧读取缺省即「系统级未设置」，正文生成回落内置默认。
 */
export function resolveWritingEnv(
  settings: AppSettings,
  dotenv: Readonly<Record<string, string>>,
  inherited: Readonly<NodeJS.ProcessEnv>,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [field, envKey] of WRITING_ENV_ENTRIES) {
    const fromSettings = settings.writing[field];
    const value =
      fromSettings !== null
        ? String(fromSettings)
        : firstNonEmpty(dotenv[envKey], inherited[envKey]);
    if (value.length > 0) {
      env[envKey] = value;
    }
  }
  return env;
}

/**
 * 章节正文产物输出根目录解析：设置文件（「产物输出目录」）> `.env` 的
 * NOVEL_OUTPUT_DIR > 继承环境变量 > 调用方给的场景默认目录（打包态
 * userData/output、开发态仓库 output/）。与写作偏好不同——产物目录永远
 * 有生效值，返回非空绝对路径（defaultDir 由调用方保证绝对）。
 */
export function resolveOutputDir(
  settings: AppSettings,
  dotenv: Readonly<Record<string, string>>,
  inherited: Readonly<NodeJS.ProcessEnv>,
  defaultDir: string,
): string {
  return firstNonEmpty(settings.outputDir, dotenv.NOVEL_OUTPUT_DIR, inherited.NOVEL_OUTPUT_DIR, defaultDir);
}

/** 目录选择 IPC（dialog:pick-output-dir）结果：ok=true 携带经可写探针验证的目录；
 *  用户取消 canceled=true；选中但不可写 canceled=false 且带 error（弹窗回显、不采纳） */
export type PickOutputDirResult =
  | { ok: true; dir: string }
  | { ok: false; canceled: boolean; error?: string };

/** 三族模型各自最终生效的接口类型。 */
export interface EffectiveProviders {
  agent: ModelProvider;
  writing: ModelProvider;
  review: ModelProvider;
}

/** 三族模型最终生效的模型名与 Base URL（设置文件为空时可能来自 `.env` / 继承环境） */
export interface EffectiveModels {
  agent: { modelName: string; baseUrl: string };
  writing: { modelName: string; baseUrl: string };
  review: { modelName: string; baseUrl: string };
}

export interface SettingsSnapshot {
  settings: AppSettings;
  filePath: string;
  effectiveProviders: EffectiveProviders;
  effectiveApiKeys: Record<keyof EffectiveProviders, string>;
  effectiveModels: EffectiveModels;
  defaultOutputDir: string;
}

/** 通过与子进程共用的优先级回显各模型组的接口类型、API Key、模型名与 Base URL。
 *  模型名与 Base URL 也要回显生效值：「测试连接」按界面显示的值发请求，若只按设置
 *  文件取，`.env` 里配好的模型会被误判为「未配置」。 */
export function resolveEffectiveModelSettings(
  settings: AppSettings,
  dotenv: Readonly<Record<string, string>>,
  inherited: NodeJS.ProcessEnv,
): Pick<SettingsSnapshot, "effectiveProviders" | "effectiveApiKeys" | "effectiveModels"> {
  const env = resolveModelEnv(settings, dotenv, inherited);
  return {
    effectiveProviders: {
      agent: resolveAgentModelProvider(env.AGENT_MODEL_PROVIDER, env.AGENT_MODEL_BASE_URL ?? ""),
      writing: resolveWritingModelProvider(env.WRITING_MODEL_PROVIDER, env.WRITING_MODEL_BASE_URL ?? ""),
      review: resolveReviewModelProvider(env.REVIEW_MODEL_PROVIDER, env.REVIEW_MODEL_BASE_URL ?? ""),
    },
    effectiveApiKeys: {
      agent: env.AGENT_MODEL_API_KEY ?? "",
      writing: env.WRITING_MODEL_API_KEY ?? "",
      review: env.REVIEW_MODEL_API_KEY ?? "",
    },
    effectiveModels: {
      agent: { modelName: env.AGENT_MODEL_NAME ?? "", baseUrl: env.AGENT_MODEL_BASE_URL ?? "" },
      writing: { modelName: env.WRITING_MODEL_NAME ?? "", baseUrl: env.WRITING_MODEL_BASE_URL ?? "" },
      review: { modelName: env.REVIEW_MODEL_NAME ?? "", baseUrl: env.REVIEW_MODEL_BASE_URL ?? "" },
    },
  };
}
