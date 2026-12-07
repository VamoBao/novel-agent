import { useEffect, useRef, useState, type ReactElement } from "react";
import {
  ArrowLeft,
  ChartNoAxesCombined,
  CircleAlert,
  CircleCheck,
  Cpu,
  Eye,
  EyeOff,
  LoaderCircle,
  Palette,
  Settings,
  SlidersHorizontal,
  type LucideIcon,
} from "lucide-react";
import type { AppSettings, SettingsSnapshot, ThemeSetting } from "../../electron/settings";
import {
  AUTOSAVE_INTERVAL_MINUTES_MAX,
  AUTOSAVE_INTERVAL_MINUTES_MIN,
  DEFAULT_AUTOSAVE_INTERVAL_MINUTES,
  DEFAULT_CHAPTER_LENGTH_MAX,
  DEFAULT_CHAPTER_REPAIR_ATTEMPTS,
  DEFAULT_CHAPTER_LENGTH_MIN,
  MODEL_PROVIDER_BASE_URLS,
  type ModelProvider,
} from "@novel/shared";
import { autosaveIntervalToForm, parseAutosaveIntervalForm } from "../autosave-interval-form";
import { parseWritingPrefsForm } from "../writing-prefs-form";
import {
  MODEL_TEST_GROUP_LABELS,
  describeModelTestStatus,
  planModelTest,
  type ModelTestGroup,
  type ModelTestGroupForm,
  type ModelTestStatus,
} from "../model-test-state";
import { TokenUsagePanel } from "./token-usage/TokenUsagePanel";

/** 外观主题三选展示文案（Record 键穷尽：THEMES 扩值时此处编译报错，不会静默漏项） */
const THEME_LABELS: Record<ThemeSetting, string> = {
  system: "跟随系统",
  light: "浅色",
  dark: "深色",
};

/** 外观主题三选（键序即展示顺序） */
const THEME_OPTIONS = (Object.keys(THEME_LABELS) as ThemeSetting[]).map((value) => ({
  value,
  label: THEME_LABELS[value],
}));

/** provider 三选展示文案（Record 键穷尽：MODEL_PROVIDERS 扩值时此处编译报错） */
const PROVIDER_LABELS: Record<ModelProvider, string> = {
  openai: "OpenAI",
  deepseek: "DeepSeek",
  claude: "Claude",
};

/** provider 三选（键序即展示顺序） */
const PROVIDER_OPTIONS = (Object.keys(PROVIDER_LABELS) as ModelProvider[]).map((value) => ({
  value,
  label: PROVIDER_LABELS[value],
}));

/** provider 展示提示：Base URL 留空时的官方默认地址与模型名示例（切换 provider 只换提示，不改写已填值） */
const PROVIDER_HINTS: Record<ModelProvider, { baseUrl: string; modelName: string }> = {
  openai: { baseUrl: MODEL_PROVIDER_BASE_URLS.openai, modelName: "如 gpt-5.2" },
  deepseek: { baseUrl: MODEL_PROVIDER_BASE_URLS.deepseek, modelName: "deepseek-flash" },
  claude: { baseUrl: MODEL_PROVIDER_BASE_URLS.claude, modelName: "如 claude-sonnet-5" },
};

type SettingsCategory = "model" | "usage" | "writing" | "appearance";

/** 导航分类（键序即展示顺序；图标 Lucide） */
const CATEGORIES: { id: SettingsCategory; label: string; icon: LucideIcon }[] = [
  { id: "model", label: "模型设置", icon: Cpu },
  { id: "usage", label: "Token 用量", icon: ChartNoAxesCombined },
  { id: "writing", label: "写作偏好", icon: SlidersHorizontal },
  { id: "appearance", label: "外观", icon: Palette },
];

/** 表单态：主题 + 三族模型各四字段（provider + Key + 模型名 + Base URL）+ 写作偏好三字段
 *  （空串 = 未设置）+ 产物输出目录（空串 = 场景默认目录）+ 自动保存间隔（空串 = 默认间隔） */
interface FormState {
  theme: ThemeSetting;
  agentProvider: ModelProvider;
  agentApiKey: string;
  agentModelName: string;
  agentBaseUrl: string;
  writingProvider: ModelProvider;
  writingModelName: string;
  writingModelApiKey: string;
  writingModelBaseUrl: string;
  reviewProvider: ModelProvider;
  reviewModelName: string;
  reviewModelApiKey: string;
  reviewModelBaseUrl: string;
  chapterLengthMin: string;
  chapterLengthMax: string;
  outputDir: string;
  autosaveIntervalMinutes: string;
  chapterRepairAttempts: string;
}

/** 三族模型的 provider 字段（下拉框选中态 / 设置文件原值 / 用户是否编辑过连接字段） */
type ProviderField = "agent" | "writing" | "review";

const EMPTY_FORM: FormState = {
  theme: "system",
  // 载入设置前的兜底选择与「全新配置」的生效值一致（Agent 落 DeepSeek、独立写作 / 校审落 OpenAI）
  agentProvider: "deepseek",
  agentApiKey: "",
  agentModelName: "",
  agentBaseUrl: "",
  writingProvider: "openai",
  writingModelName: "",
  writingModelApiKey: "",
  writingModelBaseUrl: "",
  reviewProvider: "openai",
  reviewModelName: "",
  reviewModelApiKey: "",
  reviewModelBaseUrl: "",
  chapterLengthMin: "",
  chapterLengthMax: "",
  outputDir: "",
  autosaveIntervalMinutes: "",
  chapterRepairAttempts: "",
};

/** 连接字段 → 所属模型组：编辑任一连接字段即固化该组当前显示的接口类型 */
const MODEL_GROUP_FIELDS: Partial<Record<keyof FormState, ProviderField>> = {
  agentProvider: "agent",
  agentApiKey: "agent",
  agentModelName: "agent",
  agentBaseUrl: "agent",
  writingProvider: "writing",
  writingModelName: "writing",
  writingModelApiKey: "writing",
  writingModelBaseUrl: "writing",
  reviewProvider: "review",
  reviewModelName: "review",
  reviewModelApiKey: "review",
  reviewModelBaseUrl: "review",
};

/** 各模型组的 provider 下拉框选中态键（三族共用渲染） */
const PROVIDER_FORM_KEYS: Record<ProviderField, keyof FormState> = {
  agent: "agentProvider",
  writing: "writingProvider",
  review: "reviewProvider",
};

const API_KEY_FIELDS = {
  agent: { field: "agentApiKey", modelLabel: "Agent 会话模型" },
  writing: { field: "writingModelApiKey", modelLabel: "写作模型" },
  review: { field: "reviewModelApiKey", modelLabel: "校审模型" },
} as const;

interface ModelApiKeyFieldProps {
  id: string;
  modelLabel: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}

function ModelApiKeyField({ id, modelLabel, value, disabled, onChange }: ModelApiKeyFieldProps) {
  const [visible, setVisible] = useState(false);
  const hasKey = value.trim().length > 0;
  const action = `${visible ? "隐藏" : "显示"} API Key（${modelLabel}）`;

  return (
    <div className="field">
      <label htmlFor={id}>API Key</label>
      <div className="settings-api-key">
        <input
          id={id}
          type={visible ? "text" : "password"}
          value={value}
          placeholder="请输入 API Key"
          autoComplete="off"
          spellCheck={false}
          disabled={disabled}
          onChange={(event) => {
            const next = event.target.value;
            if (!next.trim()) setVisible(false);
            onChange(next);
          }}
        />
        {hasKey ? (
          <button
            type="button"
            aria-controls={id}
            aria-label={action}
            title={action}
            disabled={disabled}
            onClick={() => setVisible((shown) => !shown)}
          >
            {visible ? <EyeOff className="ic" aria-hidden /> : <Eye className="ic" aria-hidden />}
          </button>
        ) : null}
      </div>
    </div>
  );
}

interface SettingsPageProps {
  /** 返回浏览页（返回按钮 / Esc / 取消均经此退出） */
  onClose: () => void;
}

/**
 * 设置页左导航切换模型设置、Token 用量、写作偏好和外观。可编辑分类共享表单状态，
 * 右栏底部一次保存全部。Token 用量分类通过独立的只读查询加载。
 *
 * 模型设置：Agent 会话模型、写作模型与校审模型三组——各含**接口类型 provider**
 * （openai / deepseek / claude，决定调用哪家官方 SDK 与协议）、API Key、模型名与
 * Base URL（写作 / 校审两组三项需同时配置才启用独立模型，留空回落 Agent 模型；
 * 校审用于章节正文生成后的三段审校，保存后下一次生成正文时生效）；
 * 写作偏好：章节篇幅范围与文风合格线的系统级默认（留空 = 内置默认 2000~3000 字 /
 * 80 分；单本小说可在书库右键「写作偏好」单独覆盖，优先级更高）+ 产物输出目录 +
 * 正文编辑的自动保存间隔（留空 = 默认间隔；下一次进入编辑生效）；
 * 外观：主题三选（保存即生效）。已配置的 Key 默认掩码，可用眼睛按钮切换。
 *
 * provider 载入时按 agent 侧同一规则回显生效选项（历史配置缺 provider 时按
 * 有效地址迁移）；Base URL 与模型名的 placeholder 随所选 provider 变化，
 * **已填写的值不自动改写或删除**（自定义地址须支持所选协议）。设置存 userData
 * 明文 JSON（VS Code 式，用户决策），优先级 设置 > .env > 继承环境变量——
 * 保存即刻落盘，对 agent 子进程的注入在**下一次 spawn** 生效（会话均短
 * 生命周期，无热更新问题）。
 */
export function SettingsPage({ onClose }: SettingsPageProps) {
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  /** 设置文件里的 provider 原值（空串 = 历史未设置）：未编辑该组模型连接时按原值保存，
   *  避免把「回显出来的生效值」固化进设置文件、遮蔽 `.env` / 继承环境里的 provider */
  const [storedProvider, setStoredProvider] = useState<Record<ProviderField, ModelProvider | "">>({
    agent: "", writing: "", review: "",
  });
  const [modelTouched, setModelTouched] = useState<Record<ProviderField, boolean>>({
    agent: false, writing: false, review: false,
  });
  const [effectiveApiKeys, setEffectiveApiKeys] = useState<SettingsSnapshot["effectiveApiKeys"]>({
    agent: "", writing: "", review: "",
  });
  const [editedApiKeys, setEditedApiKeys] = useState<Partial<Record<ProviderField, boolean>>>({});
  /** 各组的生效模型名与 Base URL（设置文件为空时可能来自 .env / 继承环境）：
   *  「测试连接」要按真正会用的连接发请求，不能只看设置文件的字面值 */
  const [effectiveModels, setEffectiveModels] = useState<SettingsSnapshot["effectiveModels"]>({
    agent: { modelName: "", baseUrl: "" },
    writing: { modelName: "", baseUrl: "" },
    review: { modelName: "", baseUrl: "" },
  });
  /** 三组模型各自的连通性测试状态（互不干扰：测 Agent 时写作组仍可单独测） */
  const [testStatus, setTestStatus] = useState<Record<ModelTestGroup, ModelTestStatus>>({
    agent: { state: "idle" },
    writing: { state: "idle" },
    review: { state: "idle" },
  });
  /** 每组测试的发起序号：字段改动会作废在途结果，避免旧结论落到新填的值上 */
  const testRunId = useRef<Record<ModelTestGroup, number>>({ agent: 0, writing: 0, review: 0 });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** 产物目录的场景默认（设置项留空时的落点）：placeholder 与提示展示用 */
  const [defaultOutputDir, setDefaultOutputDir] = useState("");
  /** 目录选择器进行中（防止重复唤起系统对话框） */
  const [picking, setPicking] = useState(false);
  /** 当前导航分类（默认模型设置）；会话内保持 */
  const [category, setCategory] = useState<SettingsCategory>("model");

  useEffect(() => {
    let cancelled = false;
    window.agent
      .getSettings()
      .then(({ settings, effectiveProviders, effectiveApiKeys, effectiveModels: models, defaultOutputDir: fallback }) => {
        if (cancelled) return;
        setStoredProvider({
          agent: settings.agentModel.provider,
          writing: settings.writingModel.provider,
          review: settings.reviewModel.provider,
        });
        setDefaultOutputDir(fallback);
        setEffectiveApiKeys(effectiveApiKeys);
        setEffectiveModels(models);
        setForm({
          theme: settings.theme,
          // 下拉框回显**生效值**（含 .env / 继承环境变量的贡献），与 agent 侧同一规则
          agentProvider: effectiveProviders.agent,
          agentApiKey: settings.agentModel.apiKey,
          agentModelName: settings.agentModel.modelName,
          agentBaseUrl: settings.agentModel.baseUrl,
          writingProvider: effectiveProviders.writing,
          writingModelName: settings.writingModel.modelName,
          writingModelApiKey: settings.writingModel.apiKey,
          writingModelBaseUrl: settings.writingModel.baseUrl,
          reviewProvider: effectiveProviders.review,
          reviewModelName: settings.reviewModel.modelName,
          reviewModelApiKey: settings.reviewModel.apiKey,
          reviewModelBaseUrl: settings.reviewModel.baseUrl,
          chapterLengthMin: settings.writing.chapterLengthMin?.toString() ?? "",
          chapterLengthMax: settings.writing.chapterLengthMax?.toString() ?? "",
          outputDir: settings.outputDir,
          autosaveIntervalMinutes: autosaveIntervalToForm(settings.autosaveIntervalMinutes),
          chapterRepairAttempts: String(settings.chapterRepairAttempts ?? DEFAULT_CHAPTER_REPAIR_ATTEMPTS),
        });
      })
      .catch((e: unknown) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // Esc 返回浏览页（页面化后保留弹窗期的键盘退出习惯）
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const setField = (field: keyof FormState, value: string): void => {
    setForm((prev) => ({ ...prev, [field]: value }));
    // 编辑连接字段表示正在配置该模型，必须保留界面显示的接口类型。
    const group = MODEL_GROUP_FIELDS[field] ?? null;
    if (group) {
      setModelTouched((prev) => ({ ...prev, [group]: true }));
      // 连接字段一改，该组上一次的测试结论就不再代表当前配置：作废并回到未测试
      // （同时递增发起序号，丢弃可能仍在途的旧结果）
      testRunId.current[group] += 1;
      setTestStatus((prev) => ({ ...prev, [group]: { state: "idle" } }));
    }
  };

  /**
   * 三组模型「测试连接」实际要发的连接参数。按**生效值**组装，与 agent 子进程
   * 拿到的一致：设置文件为空时用 `.env` / 继承环境里的模型名与 Base URL
   * （界面以 placeholder 提示默认地址，回显 Key 走 effectiveApiKeys），否则
   * `.env` 里配好的模型会被误判为「未配置」。
   */
  const testInputs = (): ModelTestGroupForm => ({
    agent: {
      provider: form.agentProvider,
      apiKey: editedApiKeys.agent ? form.agentApiKey : effectiveApiKeys.agent,
      modelName: form.agentModelName.trim() ? form.agentModelName : effectiveModels.agent.modelName,
      baseUrl: form.agentBaseUrl.trim() ? form.agentBaseUrl : effectiveModels.agent.baseUrl,
    },
    writing: {
      provider: form.writingProvider,
      apiKey: editedApiKeys.writing ? form.writingModelApiKey : effectiveApiKeys.writing,
      modelName: form.writingModelName.trim() ? form.writingModelName : effectiveModels.writing.modelName,
      baseUrl: form.writingModelBaseUrl.trim() ? form.writingModelBaseUrl : effectiveModels.writing.baseUrl,
    },
    review: {
      provider: form.reviewProvider,
      apiKey: editedApiKeys.review ? form.reviewModelApiKey : effectiveApiKeys.review,
      modelName: form.reviewModelName.trim() ? form.reviewModelName : effectiveModels.review.modelName,
      baseUrl: form.reviewModelBaseUrl.trim() ? form.reviewModelBaseUrl : effectiveModels.review.baseUrl,
    },
  });

  /** 执行一组连通性测试：不写设置文件（测试通过不等于已保存，仍需点「保存」） */
  const runModelTest = (group: ModelTestGroup): void => {
    const plan = planModelTest(testInputs(), group);
    testRunId.current[group] += 1;
    const runId = testRunId.current[group];
    setTestStatus((prev) => ({ ...prev, [group]: { state: "testing" } }));
    window.agent
      .testModel(plan.request)
      .then((result) => {
        if (testRunId.current[group] !== runId) return;
        setTestStatus((prev) => ({
          ...prev,
          [group]: { state: "done", result, fallbackFrom: plan.fallbackFrom },
        }));
      })
      .catch((e: unknown) => {
        if (testRunId.current[group] !== runId) return;
        setTestStatus((prev) => ({
          ...prev,
          [group]: {
            state: "error",
            message: e instanceof Error ? e.message : String(e),
            fallbackFrom: plan.fallbackFrom,
          },
        }));
      });
  };

  const save = (): void => {
    const parsed = parseWritingPrefsForm({
      chapterLengthMin: form.chapterLengthMin,
      chapterLengthMax: form.chapterLengthMax,
    });
    if (!parsed.ok) {
      setError(parsed.error);
      return;
    }
    const autosave = parseAutosaveIntervalForm(form.autosaveIntervalMinutes);
    if (!autosave.ok) {
      setError(autosave.error);
      return;
    }
    const repairAttempts = form.chapterRepairAttempts.trim();
    const attemptCount = repairAttempts ? Number(repairAttempts) : DEFAULT_CHAPTER_REPAIR_ATTEMPTS;
    if (!Number.isSafeInteger(attemptCount) || attemptCount < 1) {
      setError("每项校审问题的修复次数须为正整数。");
      return;
    }
    setSaving(true);
    setError(null);
    // 未编辑该组连接时写回设置文件原值（空串 = 保持「按地址迁移」语义）
    const settings: AppSettings = {
      theme: form.theme,
      agentModel: {
        provider: modelTouched.agent ? form.agentProvider : storedProvider.agent,
        apiKey: form.agentApiKey,
        modelName: form.agentModelName,
        baseUrl: form.agentBaseUrl,
      },
      writingModel: {
        provider: modelTouched.writing ? form.writingProvider : storedProvider.writing,
        modelName: form.writingModelName,
        apiKey: form.writingModelApiKey,
        baseUrl: form.writingModelBaseUrl,
      },
      reviewModel: {
        provider: modelTouched.review ? form.reviewProvider : storedProvider.review,
        modelName: form.reviewModelName,
        apiKey: form.reviewModelApiKey,
        baseUrl: form.reviewModelBaseUrl,
      },
      writing: parsed.prefs,
      outputDir: form.outputDir,
      autosaveIntervalMinutes: autosave.minutes,
      chapterRepairAttempts: attemptCount,
    };
    window.agent
      .saveSettings(settings)
      .then(() => onClose())
      .catch((e: unknown) => {
        setError(e instanceof Error ? e.message : String(e));
        setSaving(false);
      });
  };

  /** 目录选择：主进程系统选择器 + 可写性探针——选中且可写才回填；不可写回显错误不采纳；
   *  用户取消静默（非错误）。路径不经手写输入，保证落库目录都经过探针验证 */
  const pickOutputDir = (): void => {
    setPicking(true);
    setError(null);
    window.agent
      .pickOutputDirectory()
      .then((result) => {
        if (result.ok) {
          setForm((prev) => ({ ...prev, outputDir: result.dir }));
        } else if (!result.canceled && result.error) {
          setError(result.error);
        }
      })
      .catch((e: unknown) => {
        setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => setPicking(false));
  };

  /** provider 下拉框（三族模型共用；option 键序即 MODEL_PROVIDERS 顺序）；
   *  下拉框与连接字段的改动均记为显式选择，其他设置不固化推断值 */
  const renderProviderSelect = (field: ProviderField): ReactElement => (
    <div className="field">
      <label>接口类型</label>
      <select
        value={form[PROVIDER_FORM_KEYS[field]]}
        disabled={saving}
        onChange={(e) => {
          setField(PROVIDER_FORM_KEYS[field], e.target.value);
        }}
      >
        {PROVIDER_OPTIONS.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    </div>
  );

  const renderApiKey = (group: ProviderField): ReactElement => {
    const { field, modelLabel } = API_KEY_FIELDS[group];
    return (
      <ModelApiKeyField
        id={`settings-${group}-api-key`}
        modelLabel={modelLabel}
        value={editedApiKeys[group] ? form[field] : effectiveApiKeys[group]}
        disabled={saving}
        onChange={(value) => {
          setEditedApiKeys((previous) => ({ ...previous, [group]: true }));
          setField(field, value);
        }}
      />
    );
  };

  /**
   * 一组模型的连通性测试控件：按钮 + 结果行。
   * 测试按界面当前值发一次最小请求（见 `testInputs`），不写设置文件。
   */
  const renderModelTest = (group: ModelTestGroup): ReactElement => {
    const status = testStatus[group];
    const view = describeModelTestStatus(status);
    const testing = status.state === "testing";
    return (
      <div className="settings-model-test">
        <button
          type="button"
          className="settings-test-model"
          data-group={group}
          aria-label={`${MODEL_TEST_GROUP_LABELS[group]}：测试连接`}
          disabled={saving || testing}
          onClick={() => runModelTest(group)}
        >
          {testing ? (
            <>
              <LoaderCircle aria-hidden="true" />
              测试中…
            </>
          ) : (
            "测试连接"
          )}
        </button>
        {view ? (
          <p
            className={`settings-test-result ${view.tone}`}
            role={view.tone === "error" ? "alert" : "status"}
            data-group={group}
          >
            {view.tone === "ok" ? (
              <CircleCheck aria-hidden="true" />
            ) : (
              <CircleAlert aria-hidden="true" />
            )}
            <span>
              <strong>{view.headline}</strong>
              {view.detail ? <span className="settings-test-detail">{view.detail}</span> : null}
            </span>
          </p>
        ) : null}
      </div>
    );
  };

  /** Agent 会话模型组（模型设置分类） */
  const agentModelGroup = (
    <div className="settings-group">
      <p className="settings-group-label">Agent 会话模型——世界观 / 角色 / 大纲 / 章节规划 / 正文校验</p>
      {renderProviderSelect("agent")}
      {renderApiKey("agent")}
      <div className="field">
        <label>模型名（可选）</label>
        <input
          value={form.agentModelName}
          disabled={saving}
          placeholder={PROVIDER_HINTS[form.agentProvider].modelName}
          onChange={(e) => setField("agentModelName", e.target.value)}
        />
      </div>
      <div className="field">
        <label>Base URL（可选）</label>
        <input
          value={form.agentBaseUrl}
          disabled={saving}
          placeholder={PROVIDER_HINTS[form.agentProvider].baseUrl}
          onChange={(e) => setField("agentBaseUrl", e.target.value)}
        />
      </div>
      <p className="settings-hint">
        接口类型决定调用哪家官方 SDK 与协议，下拉框显示当前生效值（可能来自 .env / 环境变量）；
        Base URL 留空使用该类型的官方默认地址（当前：{PROVIDER_HINTS[form.agentProvider].baseUrl}），
        自定义地址须支持所选协议。模型名留空仅 DeepSeek 有默认值。
      </p>
      {renderModelTest("agent")}
    </div>
  );

  /** 写作模型组（模型设置分类） */
  const writingModelGroup = (
    <div className="settings-group">
      <p className="settings-group-label">写作模型——章节正文生成专用</p>
      {renderProviderSelect("writing")}
      <div className="field">
        <label>模型名</label>
        <input
          value={form.writingModelName}
          disabled={saving}
          placeholder={PROVIDER_HINTS[form.writingProvider].modelName}
          onChange={(e) => setField("writingModelName", e.target.value)}
        />
      </div>
      {renderApiKey("writing")}
      <div className="field">
        <label>Base URL</label>
        <input
          value={form.writingModelBaseUrl}
          disabled={saving}
          placeholder={PROVIDER_HINTS[form.writingProvider].baseUrl}
          onChange={(e) => setField("writingModelBaseUrl", e.target.value)}
        />
      </div>
      <p className="settings-hint">
        三项需同时配置才启用独立写作模型（接口类型可与上面的 Agent 模型不同）；留空则正文生成回落 Agent 模型。
        编辑本组连接信息会保存当前接口类型；仅修改外观或写作偏好时，继续沿用已有接口类型配置。
      </p>
      {renderModelTest("writing")}
    </div>
  );

  /** 校审模型组（模型设置分类；章节正文三段审校专用，未配齐回落 Agent 模型） */
  const reviewModelGroup = (
    <div className="settings-group">
      <p className="settings-group-label">校审模型——章节正文审校专用</p>
      {renderProviderSelect("review")}
      <div className="field">
        <label>模型名</label>
        <input
          value={form.reviewModelName}
          disabled={saving}
          placeholder={PROVIDER_HINTS[form.reviewProvider].modelName}
          onChange={(e) => setField("reviewModelName", e.target.value)}
        />
      </div>
      {renderApiKey("review")}
      <div className="field">
        <label>Base URL</label>
        <input
          value={form.reviewModelBaseUrl}
          disabled={saving}
          placeholder={PROVIDER_HINTS[form.reviewProvider].baseUrl}
          onChange={(e) => setField("reviewModelBaseUrl", e.target.value)}
        />
      </div>
      <p className="settings-hint">
        三项需同时配置才启用独立校审模型（接口类型可与上面的 Agent / 写作模型不同）；留空则正文审校回落 Agent 模型。
        保存后下一次生成正文时生效。
        编辑本组连接信息会保存当前接口类型；仅修改外观或写作偏好时，继续沿用已有接口类型配置。
      </p>
      {renderModelTest("review")}
    </div>
  );

  /** 写作偏好组（写作偏好分类） */
  const writingPrefsGroup = (
    <div className="settings-group">
      <p className="settings-group-label">写作偏好（默认）——章节正文生成</p>
      <div className="field">
        <label>篇幅下限（字）</label>
        <input
          inputMode="numeric"
          value={form.chapterLengthMin}
          disabled={saving}
          placeholder={String(DEFAULT_CHAPTER_LENGTH_MIN)}
          onChange={(e) => setField("chapterLengthMin", e.target.value)}
        />
      </div>
      <div className="field">
        <label>篇幅上限（字）</label>
        <input
          inputMode="numeric"
          value={form.chapterLengthMax}
          disabled={saving}
          placeholder={String(DEFAULT_CHAPTER_LENGTH_MAX)}
          onChange={(e) => setField("chapterLengthMax", e.target.value)}
        />
      </div>
      <p className="settings-hint">
        留空使用内置默认：篇幅 {DEFAULT_CHAPTER_LENGTH_MIN}~{DEFAULT_CHAPTER_LENGTH_MAX} 字；
        单本小说可在书库右键「写作偏好」单独设置，优先级高于此处。
        文风不再设合格线，审校评分仅在章节页展示。
      </p>
    </div>
  );

  /** 产物输出目录组（写作偏好分类——正文文件去向与写作直接相关） */
  const outputDirGroup = (
    <div className="settings-group">
      <p className="settings-group-label">产物输出目录——章节正文文件</p>
      <div className="field">
        <label>输出目录</label>
        <input
          value={form.outputDir}
          readOnly
          disabled={saving}
          placeholder={`默认：${defaultOutputDir}`}
        />
      </div>
      <div className="field-actions">
        <button type="button" disabled={saving || picking} onClick={pickOutputDir}>
          {picking ? "选择中…" : "浏览…"}
        </button>
        <button
          type="button"
          disabled={saving || form.outputDir.length === 0}
          onClick={() => setForm((prev) => ({ ...prev, outputDir: "" }))}
        >
          恢复默认
        </button>
      </div>
      <p className="settings-hint">
        正文按「输出目录/小说 ID/部名/章名-版本标识.md」分文件夹存放；留空使用默认：{defaultOutputDir || "（加载中）"}。
        选择时自动验证目录可写；更换目录后已生成的正文保留在原位置仍可阅读，新正文写入新目录；保存后下一次会话生效。
      </p>
    </div>
  );

  /** 正文编辑组（写作偏好分类——草稿与定稿手动修改时的保存行为） */
  const editingGroup = (
    <div className="settings-group">
      <p className="settings-group-label">正文编辑——手动修改草稿与定稿</p>
      <div className="field">
        <label htmlFor="settings-autosave-interval">自动暂存间隔（分钟）</label>
        <input
          id="settings-autosave-interval"
          inputMode="numeric"
          value={form.autosaveIntervalMinutes}
          disabled={saving}
          placeholder={String(DEFAULT_AUTOSAVE_INTERVAL_MINUTES)}
          onChange={(e) => setField("autosaveIntervalMinutes", e.target.value)}
        />
      </div>
      <p className="settings-hint">
        每隔该间隔暂存修改（{AUTOSAVE_INTERVAL_MINUTES_MIN}~{AUTOSAVE_INTERVAL_MINUTES_MAX} 的整数）。
        按 Ctrl / ⌘ + S 可立即暂存。选择「保存修订」后，章卡使用新版本。
      </p>
      <div className="field">
        <label htmlFor="settings-repair-attempts">每项校审问题的修复次数</label>
        <input id="settings-repair-attempts" type="number" min={1} step={1}
          value={form.chapterRepairAttempts} disabled={saving}
          placeholder={String(DEFAULT_CHAPTER_REPAIR_ATTEMPTS)}
          onChange={event => setField("chapterRepairAttempts", event.target.value)} />
      </div>
    </div>
  );

  /** 外观组（外观分类） */
  const appearanceGroup = (
    <div className="settings-group">
      <p className="settings-group-label">外观</p>
      <div className="theme-options" role="group" aria-label="主题">
        {THEME_OPTIONS.map((option) => (
          <button
            key={option.value}
            type="button"
            className={form.theme === option.value ? "selected" : undefined}
            aria-pressed={form.theme === option.value}
            disabled={saving}
            onClick={() => setField("theme", option.value)}
          >
            {option.label}
          </button>
        ))}
      </div>
      <p className="settings-hint">主题保存后立即生效，「跟随系统」随系统浅色/深色自动切换；模型配置仍为下一次会话生效。</p>
    </div>
  );

  return (
    <div className="settings-page">
      <header className="settings-header">
        <button className="icon-btn" onClick={onClose} title="返回浏览页">
          <ArrowLeft className="ic-btn" aria-hidden />
        </button>
        <strong>
          <Settings className="ic" aria-hidden />
          设置
        </strong>
      </header>

      <div className="settings-body">
        <nav className="settings-nav" aria-label="设置分类">
          {CATEGORIES.map((item) => (
            <button
              key={item.id}
              type="button"
              className={category === item.id ? "active" : undefined}
              aria-current={category === item.id ? "page" : undefined}
              disabled={saving}
              onClick={() => setCategory(item.id)}
            >
              <item.icon className="ic" aria-hidden />
              {item.label}
            </button>
          ))}
        </nav>

        <main className="settings-content">
          {category === "usage" ? <TokenUsagePanel /> : loading ? (
            <p className="settings-hint">加载中…</p>
          ) : (
            <>
              {category === "model" ? (
                <>
                  {agentModelGroup}
                  {writingModelGroup}
                  {reviewModelGroup}
                </>
              ) : null}
              {category === "writing" ? (
                <>
                  {writingPrefsGroup}
                  {outputDirGroup}
                  {editingGroup}
                </>
              ) : null}
              {category === "appearance" ? appearanceGroup : null}
              {error ? <p className="form-error">{error}</p> : null}
              <div className="settings-actions">
                <button className="primary" disabled={saving} onClick={save}>
                  {saving ? "保存中…" : "保存"}
                </button>
                <button disabled={saving} onClick={onClose}>
                  取消
                </button>
              </div>
            </>
          )}
        </main>
      </div>
    </div>
  );
}
