import {
  plotHistoryRequestSchema, plotHistorySchema, plotVersionRequestSchema, plotVersionSchema,
  savePlotDirectionSchema, plotSaveResultSchema, regenExpectationSchema,
} from "@novel/shared";
import { chapterReviewAbandonedSchema, documentEntrySchema, documentHistoryRequestSchema, documentRevisionRequestSchema, documentRevisionResultSchema } from "@novel/shared";
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme } from "electron";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { AgentProcess } from "./agent-process";
import { resolveAgentSpawnCommand } from "./agent-bin";
import {
  characterEntrySchema,
  characterMigrationEntrySchema,
  clientAnswerSchema,
  documentSavedSchema,
  documentStatusSchema,
  foreshadowEntrySchema,
  modelTestRequestSchema,
  modelTestResultSchema,
  novelDeletedResultSchema,
  novelDetailSchema,
  novelListItemSchema,
  styleReferenceEntrySchema,
  tokenUsageSnapshotSchema,
  tokenUsageYearSchema,
  type AgentBinEntry,
  type AgentStartOptions,
  type Character,
  type CharacterEntry,
  type CharacterMigrationEntry,
  type CharacterMigrationPatch,
  type ClientAnswer,
  type DocumentSaved,
  type DocumentStatus,
  type Foreshadow,
  type ForeshadowEntry,
  type NewCharacterMigration,
  type SaveCharacterMigration,
  type NovelDetail,
  type NovelCreationParamsPatch,
  type NovelListItem,
  type NovelWritingPrefs,
  type ModelTestResult,
  type StyleReferenceEntry,
  type TokenUsageSnapshot,
} from "@novel/shared";
import {
  readSettingsFile,
  resolveEffectiveModelSettings,
  resolveModelEnv,
  resolveOutputDir,
  resolveWritingEnv,
  writeSettingsFile,
  type AppSettings,
  type PickOutputDirResult,
  type SettingsSnapshot,
} from "./settings";
import { readUiStateFile, writeUiStateFile, type UiState } from "./ui-state";
import { createCloseCoordinator, decideWindowClose, resolveCloseRequest } from "./close-coordinator";

/** 仓库根（dev：app 路径为 apps/client，上两级即根；打包态 appPath 为 asar 包内路径，
 *  此值无意义——仅开发态数据落点与 .env 读取使用） */
function resolveRepoRoot(): string {
  return path.resolve(app.getAppPath(), "..", "..");
}

/** 模型设置文件（VS Code 式明文 JSON；userData 目录不进仓库，见 electron/settings.ts） */
function settingsFilePath(): string {
  return path.join(app.getPath("userData"), "settings.json");
}

/** 界面状态文件（上次选中的小说等会话痕迹；与设置分开，见 electron/ui-state.ts） */
function uiStateFilePath(): string {
  return path.join(app.getPath("userData"), "ui-state.json");
}

/** 窗口底色随主题（防启动白闪与切题闪帧；值与 styles.css 的 --bg-app 保持一致） */
function windowBackgroundColor(): string {
  return nativeTheme.shouldUseDarkColors ? "#0d1117" : "#f6f7f9";
}

/** 应用主题设置到 nativeTheme：theme 三值与原生三态一一对应。
 *  themeSource 一变，renderer 的 prefers-color-scheme 媒体查询即时重算——主题保存即生效。
 *  诊断钩子 NOVEL_CLIENT_THEME=system|light|dark 强制覆盖（与 NOVEL_CLIENT_* 家族同款，
 *  仅显式设置时生效，双主题无头截图验证用） */
function applyTheme(): void {
  const override = process.env.NOVEL_CLIENT_THEME;
  nativeTheme.themeSource =
    override === "system" || override === "light" || override === "dark"
      ? override
      : readSettingsFile(settingsFilePath()).theme;
}

/** 极简 .env 解析（KEY=VALUE 行，# 注释）：Electron 不自动加载根 .env，agent 子进程需要 API Key */
function loadEnvFile(file: string): Record<string, string> {
  try {
    return Object.fromEntries(
      fs
        .readFileSync(file, "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"))
        .map((line) => {
          const eq = line.indexOf("=");
          return [line.slice(0, eq), line.slice(eq + 1)];
        }),
    );
  } catch {
    return {};
  }
}

function loadDevEnv(): Record<string, string> {
  return app.isPackaged ? {} : loadEnvFile(path.join(resolveRepoRoot(), ".env"));
}

/** 开发态仓库数据根：以 app 路径为根，逐级向上找同时含 data/ **且** apps/agent 的目录
 *  （即真正的仓库根——electron-vite 以 apps/client 为 cwd 启动时，app 路径的上两级只是
 *  apps/，仓库数据在再上一级）。一个都找不到时用 app 路径的上两级（保持旧行为）。 */
function devDataRoot(): string {
  const repoLevel = resolveRepoRoot();
  let candidate = repoLevel;
  for (let depth = 0; depth < 3; depth += 1) {
    if (fs.existsSync(path.join(candidate, "data")) && fs.existsSync(path.join(candidate, "apps", "agent"))) {
      return candidate;
    }
    candidate = path.dirname(candidate);
  }
  return repoLevel;
}

/** SQLite 库文件的场景默认：打包态 userData 标准数据目录（安装目录如 Program Files
 *  不可写，数据不随应用走），开发态仓库 data/novel.db（开发体验不变） */
function defaultDbPath(): string {
  return app.isPackaged
    ? path.join(app.getPath("userData"), "novel.db")
    : path.join(devDataRoot(), "data", "novel.db");
}

/** 章节正文产物输出根目录的场景默认（设置项「产物输出目录」未配置时的落点）：
 *  打包态 userData/output，开发态仓库 output/ */
function defaultOutputDir(): string {
  return app.isPackaged
    ? path.join(app.getPath("userData"), "output")
    : path.join(devDataRoot(), "output");
}

/** agent 子进程 spawn 命令（双态，见 electron/agent-bin.ts）：dev = bun run 源码入口
 *  （cwd 仓库根，与历史行为一致）；打包态 = extraResources 内编译二进制（无 Bun 依赖） */
function agentSpawnCommand(entry: AgentBinEntry) {
  return resolveAgentSpawnCommand(entry, {
    packaged: app.isPackaged,
    platform: process.platform,
    arch: process.arch,
    resourcesPath: process.resourcesPath,
    repoRoot: resolveRepoRoot(),
  });
}

/** agent / 查询 CLI 子进程共用环境：数据路径传绝对路径（相对路径会随 spawn cwd 漂移）——
 *  库文件走 defaultDbPath（打包态 userData、开发态仓库 data/），产物目录经 resolveOutputDir
 *  三级优先级解析（设置「产物输出目录」> .env > 继承环境变量 > defaultOutputDir）。
 *  打包态跳过仓库 .env 读取（repoRoot 不存在且无意义），模型配置走 settings.json。
 *  模型配置经 resolveModelEnv、写作偏好经 resolveWritingEnv 各自三级优先级注入
 *  （设置文件 > .env > 继承环境变量）；模型空串键删除——provider 侧据此走
 *  「未配置回落」与默认值逻辑；写作偏好只输出已解析到值的键 */
function childEnv(): NodeJS.ProcessEnv {
  const dotenv = loadDevEnv();
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...dotenv,
    NOVEL_DB_PATH: defaultDbPath(),
    NOVEL_OUTPUT_DIR: resolveOutputDir(
      readSettingsFile(settingsFilePath()),
      dotenv,
      process.env,
      defaultOutputDir(),
    ),
  };
  const settings = readSettingsFile(settingsFilePath());
  const resolved = resolveModelEnv(settings, dotenv, process.env);
  for (const [key, value] of Object.entries(resolved)) {
    if (value.length > 0) {
      env[key] = value;
    } else {
      delete env[key];
    }
  }
  Object.assign(env, resolveWritingEnv(settings, dotenv, process.env));
  if (settings.chapterRepairAttempts !== undefined) env.NOVEL_CHAPTER_REPAIR_ATTEMPTS = String(settings.chapterRepairAttempts);
  return env;
}

/**
 * 执行一次性库查询 CLI：收集 stdout 单行 JSON 原样返回，
 * 结构由调用方用 shared schema 复验；超时 / 非零退出（stderr 为错误信息）→ reject。
 * `stdin` 为可选的大文本载荷（正文内容）：经管道写入后结束，不进 argv——不受命令行
 * 长度上限约束，也不出现在进程参数里；不传时子进程不接管 stdin（与历史行为一致）。
 */
function runLibraryQuery(args: string[], timeoutMs = 8000, stdin?: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const { command, baseArgs, cwd } = agentSpawnCommand("query");
    const child = spawn(command, [...baseArgs, ...args], {
      cwd,
      env: childEnv(),
      stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    if (stdin !== undefined && child.stdin !== null) {
      // 子进程提前退出（如参数不合法）时写入会 EPIPE：失败已由 exit 事件报告，这里只防未捕获异常
      child.stdin.on("error", () => {});
      child.stdin.end(stdin, "utf8");
    }
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error(`库查询超时（${timeoutMs}ms）`));
    }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(new Error(`库查询进程启动失败：${error.message}`));
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(stderr.trim() || `库查询失败（exit ${code ?? "null"}）`));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch {
        reject(new Error(`库查询输出不是合法 JSON：${stdout.slice(0, 200)}`));
      }
    });
  });
}

const agentProcess = new AgentProcess({
  spawn: (options) => {
    // 会话模式映射为 headless argv（create → 无参；plan-chapters / regen-outline → 传 ID；
    // polish-character → 表单 JSON 随 argv 传入，编辑流带角色 ID、新建流不带；
    // write-chapter → 章节点正文生成，写作模型配置随根 .env 注入）
    const sessionArgs =
      options.mode === "resume"
        ? ["resume", options.runId]
        : options.mode === "plan-chapters"
        ? ["plan-chapters", options.novelId, options.actNodeId]
        : options.mode === "regen-outline"
          ? ["regen-outline", options.novelId, ...(options.expected ? [JSON.stringify(regenExpectationSchema.parse(options.expected))] : [])]
          : options.mode === "polish-character"
            ? options.characterId !== undefined
              ? ["polish-character", options.novelId, options.characterId, options.formJson]
              : ["polish-character", options.novelId, options.formJson]
            : options.mode === "write-chapter"
              ? ["write-chapter", options.novelId, options.chapterNodeId]
              : [];
    const { command, baseArgs, cwd } = agentSpawnCommand("headless");
    console.log(`[agent] spawn（${command}，cwd=${cwd}）`);
    return spawn(command, [...baseArgs, ...sessionArgs], {
      cwd,
      env: childEnv(),
      stdio: ["pipe", "pipe", "inherit"],
    });
  },
  onMessage: (message) => BrowserWindow.getAllWindows()[0]?.webContents.send("agent:message", message),
  onExit: (code) => BrowserWindow.getAllWindows()[0]?.webContents.send("agent:exit", code),
});

/** WSL2 检测：/proc/version 含 microsoft（真实 Windows/macOS 与普通 Linux 无此标记，
 *  读取失败按非 WSL 处理——win/mac 无 /proc） */
function isWsl(): boolean {
  try {
    return fs.readFileSync("/proc/version", "utf8").toLowerCase().includes("microsoft");
  } catch {
    return false;
  }
}

// WSL2 / 虚拟桌面环境下 GPU 进程与 sandbox 初始化失败会直接 FATAL，禁用后以软件渲染运行
// （仅 WSL 环境禁用；分发的安装包在真实桌面恢复正常硬件渲染与沙箱——本地单机应用、
// 渲染进程不加载远程内容，WSL 内禁 sandbox 风险可控）
if (isWsl()) {
  app.disableHardwareAcceleration();
  app.commandLine.appendSwitch("disable-gpu");
  app.commandLine.appendSwitch("no-sandbox");
  // GPU 子进程在本环境启动即崩（error_code=1002），并入主进程以软件渲染运行
  app.commandLine.appendSwitch("in-process-gpu");
}

/** 渲染进程消失的诊断日志（关窗协调另据此放行关闭） */
function handleRendererGone(_event: { preventDefault: () => void }, details: Electron.RenderProcessGoneDetails): void {
  console.error("[renderer] 渲染进程消失：", details.reason);
}

/**
 * 关窗协调状态：窗口关闭事件经 decideWindowClose 决定放行或交给渲染进程
 * （先保存未保存的正文修改），渲染进程经 app:close 回报。
 */
const closeCoordinator = createCloseCoordinator();

function createWindow(): BrowserWindow {
  const win = new BrowserWindow({
    backgroundColor: windowBackgroundColor(),
    width: 1100,
    height: 820,
    title: "novel-agent",
    autoHideMenuBar: true,
    webPreferences: {
      // electron-vite 4 的 preload 产物为 ESM（.mjs；需 sandbox:false，Electron ≥28 支持）
      preload: path.join(__dirname, "../preload/index.mjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  // 关闭窗口前先让渲染进程保存未保存的正文修改（协议见 electron/close-coordinator.ts）：
  // 未获回报时拦下关闭并通知渲染进程，由它保存后经 app:close 回报；渲染进程消失或
  // 询问超时未回报则放行，保证应用关得掉。
  let rendererAlive = true;
  win.webContents.on("render-process-gone", (event, details) => {
    rendererAlive = false;
    handleRendererGone(event, details);
  });
  win.on("close", (event) => {
    const decision = decideWindowClose(closeCoordinator, Date.now(), rendererAlive && !win.isDestroyed());
    if (decision === "allow") return;
    event.preventDefault();
    if (decision === "intercept") {
      try {
        win.webContents.send("app:close-requested");
      } catch {
        // 渲染进程恰在此刻消失：下一次关闭事件会因 rendererAlive / isDestroyed 放行
      }
    }
  });

  // Electron 默认没有右键菜单；统一为可编辑输入提供原生编辑操作。
  // 非输入区域不弹出，保留书库等页面自行管理的业务菜单。
  win.webContents.on("context-menu", (_event, params) => {
    if (!params.isEditable) return;
    const { editFlags } = params;
    Menu.buildFromTemplate([
      { label: "撤销", role: "undo", enabled: editFlags.canUndo },
      { label: "重做", role: "redo", enabled: editFlags.canRedo },
      { type: "separator" },
      { label: "剪切", role: "cut", enabled: editFlags.canCut },
      { label: "复制", role: "copy", enabled: editFlags.canCopy },
      { label: "粘贴", role: "paste", enabled: editFlags.canPaste },
      { type: "separator" },
      { label: "全选", role: "selectAll", enabled: editFlags.canSelectAll },
    ]).popup({ window: win, frame: params.frame ?? undefined });
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void win.loadFile(path.join(__dirname, "../renderer/index.html"));
  }

  // 诊断：renderer 控制台与加载异常转发到主进程 stdout（无头冒烟排障用）
  win.webContents.on("console-message", (_event, _level, message) => {
    console.log(`[renderer] ${message}`);
  });
  win.webContents.on("did-fail-load", (_event, code, desc, url) => {
    console.error(`[renderer] 加载失败 ${url}：${code} ${desc}`);
  });
  // 诊断钩子（默认关闭，仅环境变量显式开启；用于无头冒烟与端到端联调）：
  // NOVEL_CLIENT_AUTOSTART=1：页面加载完成后自动打开创作覆盖层（等价点击「新建小说」，
  //   由 renderer 读同款环境变量触发，agent 的 spawn 始终由 CreationFlow 发起）
  // NOVEL_CLIENT_SCREENSHOT=<path>：加载完成数秒后截图存盘并退出
  const autostart = process.env.NOVEL_CLIENT_AUTOSTART === "1";
  const screenshot = process.env.NOVEL_CLIENT_SCREENSHOT;
  win.webContents.on("did-finish-load", () => {
    if (screenshot) {
      setTimeout(
        () => {
          win.webContents
            .capturePage()
            .then((image) => {
              fs.writeFileSync(screenshot, image.toPNG());
              console.log(`[client] 截图已保存：${screenshot}`);
              if (autostart) agentProcess.kill();
              app.quit();
            })
            .catch((error: unknown) => {
              console.error("[client] 截图失败：", error);
              app.quit();
            });
        },
        autostart ? 4000 : 1500,
      );
    }
  });
  return win;
}

ipcMain.handle("agent:start", async (_event, options?: AgentStartOptions) => {
  const win = BrowserWindow.getAllWindows()[0];
  if (win) await agentProcess.start(options ?? { mode: "create" });
});

ipcMain.handle("agent:respond", (_event, id: number, answer: ClientAnswer) => {
  // 渲染进程不可信：应答载荷按共享 schema 复验后再写入子进程
  agentProcess.respond(id, clientAnswerSchema.parse(answer));
});

// 中断 = 终止 agent 子进程（v1 无优雅取消协议；state 已增量落库）
ipcMain.handle("agent:stop", async () => {
  await agentProcess.kill();
});

/**
 * 模型设置读写（设置页）：明文 JSON 于 userData，保存结果原样回传（含规范化后的值）。
 * 读取时一并回传三族模型生效的接口类型和 API Key，供表单按实际配置回显。
 */
ipcMain.handle("settings:get", (): SettingsSnapshot => {
  const filePath = settingsFilePath();
  const settings = readSettingsFile(filePath);
  return {
    settings,
    filePath,
    ...resolveEffectiveModelSettings(settings, loadDevEnv(), process.env),
    defaultOutputDir: defaultOutputDir(),
  };
});

ipcMain.handle("settings:save", (_event, settings: AppSettings): { settings: AppSettings; filePath: string } => {
  const saved = writeSettingsFile(settingsFilePath(), settings);
  applyTheme(); // 主题保存即生效（模型配置与产物目录仍为下一次会话生效，两者语义不同）
  return { settings: saved, filePath: settingsFilePath() };
});

/**
 * 模型连通性测试（设置页「测试连接」）：连接参数经 stdin 传给查询 CLI 的
 * test-model，用真实 SDK 发一次最小请求。超时须大于探测自身超时（20s），
 * 否则宿主先杀进程会把「超时」误报成命令失败。结果按 shared 判别联合复验。
 * 该命令不读库也不写库——测试通过不代表配置已保存。
 */
ipcMain.handle("settings:testModel", async (_event, request: unknown): Promise<ModelTestResult> => {
  const parsed = modelTestRequestSchema.safeParse(request);
  if (!parsed.success) {
    throw new Error(`测试连接参数不合法：${parsed.error.issues[0]?.message ?? "未知错误"}`);
  }
  const raw = await runLibraryQuery(["test-model"], 30_000, JSON.stringify(parsed.data));
  const result = modelTestResultSchema.safeParse(raw);
  if (!result.success) {
    throw new Error(`测试结果不合查询 schema：${result.error.issues[0]?.message ?? "未知错误"}`);
  }
  return result.data;
});

/** 界面状态读写：上次选中的小说（启动恢复默认选中）；读写失败由渲染层按「无记录」处理 */
ipcMain.handle("ui-state:get", (): UiState => readUiStateFile(uiStateFilePath()));

ipcMain.handle("ui-state:set-last-novel", (_event, novelId: string | null): UiState =>
  writeUiStateFile(uiStateFilePath(), { lastNovelId: novelId }),
);

/**
 * 目录选择（设置页「产物输出目录」）：系统目录选择器 + 可写性探针——选中即
 * 写删临时文件验证，不可写返回错误不采纳（避免用户设一个正文生成时才失败的目录）；
 * 用户取消返回 canceled，不视为错误。
 */
ipcMain.handle("dialog:pick-output-dir", async (): Promise<PickOutputDirResult> => {
  const result = await dialog.showOpenDialog({
    title: "选择正文产物输出目录",
    properties: ["openDirectory", "createDirectory"],
  });
  const picked = result.canceled ? undefined : result.filePaths[0];
  if (picked === undefined || picked.length === 0) return { ok: false, canceled: true };
  const probe = path.join(picked, `.novel-output-probe-${Date.now()}`);
  try {
    fs.writeFileSync(probe, "");
    fs.rmSync(probe, { force: true });
  } catch (error) {
    return {
      ok: false,
      canceled: false,
      error: `目录不可写（${picked}）：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return { ok: true, dir: picked };
});

ipcMain.handle("library:list", async (): Promise<NovelListItem[]> => {
  const result = novelListItemSchema.array().safeParse(await runLibraryQuery(["list"]));
  if (!result.success) {
    throw new Error(`小说列表不合查询 schema：${result.error.issues[0]?.message ?? "未知错误"}`);
  }
  return result.data;
});

ipcMain.handle("usage:get", async (_event, year?: unknown): Promise<TokenUsageSnapshot> => {
  const args = year === undefined ? ["token-usage"] : ["token-usage", String(tokenUsageYearSchema.parse(year))];
  return tokenUsageSnapshotSchema.parse(await runLibraryQuery(args));
});

ipcMain.handle("library:get", async (_event, novelId: string): Promise<NovelDetail> => {
  const result = novelDetailSchema.safeParse(await runLibraryQuery(["get", novelId]));
  if (!result.success) {
    throw new Error(`小说详情不合查询 schema：${result.error.issues[0]?.message ?? "未知错误"}`);
  }
  return result.data;
});

/** 书库管理：操作成功返回更新后的列表项（delete 返回被删 ID） */
function handleItemMutation(args: string[]): Promise<NovelListItem> {
  return runLibraryQuery(args).then((raw) => {
    const result = novelListItemSchema.safeParse(raw);
    if (!result.success) {
      throw new Error(`管理结果不合查询 schema：${result.error.issues[0]?.message ?? "未知错误"}`);
    }
    return result.data;
  });
}

ipcMain.handle("library:rename", (_event, novelId: string, name: string) =>
  handleItemMutation(["rename", novelId, name]),
);

ipcMain.handle("library:setPinned", (_event, novelId: string, pinned: boolean) =>
  handleItemMutation([pinned ? "pin" : "unpin", novelId]),
);

ipcMain.handle("library:setFavorite", (_event, novelId: string, favorite: boolean) =>
  handleItemMutation([favorite ? "favorite" : "unfavorite", novelId]),
);

ipcMain.handle("library:setNovelCreationParams", (_event, novelId: string, patch: NovelCreationParamsPatch) =>
  handleItemMutation(["set-novel-creation-params", novelId, JSON.stringify(patch)]),
);

ipcMain.handle("library:setDocumentStatus", async (_event, novelId: string, documentId: string, status: DocumentStatus) => {
  const requested = documentStatusSchema.parse(status);
  const saved = await runLibraryQuery(["set-document-status", novelId, documentId, requested]);
  return documentStatusSchema.parse(saved);
});

/**
 * 正文手动编辑保存（草稿 / 定稿）：正文内容经 stdin 传给查询 CLI 的 save-document-content，
 * 结果按 shared 契约复验——返回 { id, wordCount }（正文 ID 不变）。空内容在主进程先拦一道。
 */
ipcMain.handle(
  "library:saveDocumentContent",
  async (_event, novelId: unknown, documentId: unknown, content: unknown): Promise<DocumentSaved> => {
    if (typeof novelId !== "string" || novelId.length === 0 || typeof documentId !== "string" || documentId.length === 0) {
      throw new Error("保存正文缺少小说或正文标识。");
    }
    if (typeof content !== "string" || content.trim().length === 0) {
      throw new Error("正文不能为空。");
    }
    const raw = await runLibraryQuery(["save-document-content", novelId, documentId], 8000, content);
    const result = documentSavedSchema.safeParse(raw);
    if (!result.success) {
      throw new Error(`保存结果不合查询 schema：${result.error.issues[0]?.message ?? "未知错误"}`);
    }
    return result.data;
  },
);

ipcMain.handle("library:plotHistory", async (_event, input: unknown) => {
  const request = plotHistoryRequestSchema.parse(input);
  return plotHistorySchema.parse(await runLibraryQuery(["plot-direction-history"], 8000, JSON.stringify(request)));
});

ipcMain.handle("library:plotVersion", async (_event, input: unknown) => {
  const request = plotVersionRequestSchema.parse(input);
  return plotVersionSchema.parse(await runLibraryQuery(["get-plot-direction-version"], 8000, JSON.stringify(request)));
});

ipcMain.handle("library:savePlotDirection", async (_event, input: unknown) => {
  const request = savePlotDirectionSchema.parse(input);
  return plotSaveResultSchema.parse(await runLibraryQuery(["save-plot-direction"], 8000, JSON.stringify(request)));
});

ipcMain.handle("library:documentHistory", async (_event, input: unknown) => {
  const request = documentHistoryRequestSchema.parse(input);
  return documentEntrySchema.parse(await runLibraryQuery(["document-history"], 8000, JSON.stringify(request)));
});

ipcMain.handle("library:editDocumentRevision", async (_event, input: unknown) => {
  const request = documentRevisionRequestSchema.parse(input);
  const result = await runLibraryQuery(["edit-document-revision"], 8000, JSON.stringify(request));
  return documentRevisionResultSchema.parse(result);
});

/** 放弃本章未完成的校审任务：解锁章卡（编辑 / 重试），已落盘版本与问题清单保留 */
ipcMain.handle("library:abandonChapterReview", async (_event, novelId: unknown, chapterNodeId: unknown, expectedRunId?: unknown) => {
  if (typeof novelId !== "string" || !novelId || typeof chapterNodeId !== "string" || !chapterNodeId) {
    throw new Error("放弃校审缺少小说或章节标识。");
  }
  if (expectedRunId !== undefined && (typeof expectedRunId !== "string" || !expectedRunId)) {
    throw new Error("校审任务标识无效。");
  }
  return chapterReviewAbandonedSchema.parse(
    await runLibraryQuery(["abandon-chapter-review", novelId, chapterNodeId, ...(expectedRunId ? [expectedRunId] : [])]),
  );
});

/** 渲染进程对关闭询问的回报：可以关闭则退出应用；有未保存修改未能保存则留在应用内 */
ipcMain.handle("app:close-awaiting-user", () => {
  if (closeCoordinator.askedAt !== null) closeCoordinator.awaitingUser = true;
});
ipcMain.handle("app:close", (_event, shouldClose: unknown) => {
  resolveCloseRequest(closeCoordinator, shouldClose === true);
  if (shouldClose === true) app.quit();
});

/** 写作偏好小说级覆盖（书库右键「写作偏好」）：全量替换三项，返回更新后列表项 */
ipcMain.handle(
  "library:setWritingPrefs",
  (_event, novelId: string, prefs: NovelWritingPrefs): Promise<NovelListItem> =>
    handleItemMutation(["set-writing-prefs", novelId, JSON.stringify(prefs)]),
);

ipcMain.handle("library:delete", async (_event, novelId: string) => {
  const result = novelDeletedResultSchema.safeParse(await runLibraryQuery(["delete", novelId]));
  if (!result.success) {
    throw new Error(`删除结果不合查询 schema：${result.error.issues[0]?.message ?? "未知错误"}`);
  }
  return result.data;
});

/** 角色管理（新增）：操作成功返回带 version 的角色条目。
 *  既有角色卡为固定基准，编辑一律经迁移（add/update/confirm/cancel-migration），
 *  旧 update-character 通道已退役（CLI 侧显式拒绝） */
function handleCharacterMutation(args: string[]): Promise<CharacterEntry> {
  return runLibraryQuery(args).then((raw) => {
    const result = characterEntrySchema.safeParse(raw);
    if (!result.success) {
      throw new Error(`角色结果不合查询 schema：${result.error.issues[0]?.message ?? "未知错误"}`);
    }
    return result.data;
  });
}

ipcMain.handle(
  "library:addCharacter",
  (_event, novelId: string, character: Character): Promise<CharacterEntry> =>
    handleCharacterMutation(["add-character", novelId, JSON.stringify(character)]),
);

/** 角色迁移管理（新建 / 编辑 / 确认 / 取消）：操作成功返回迁移条目（旧值由服务端派生） */
function handleMigrationMutation(args: string[]): Promise<CharacterMigrationEntry> {
  return runLibraryQuery(args).then((raw) => {
    const result = characterMigrationEntrySchema.safeParse(raw);
    if (!result.success) {
      throw new Error(`迁移结果不合查询 schema：${result.error.issues[0]?.message ?? "未知错误"}`);
    }
    return result.data;
  });
}

ipcMain.handle(
  "library:saveMigration",
  (_event, novelId: string, characterId: string, request: SaveCharacterMigration): Promise<CharacterMigrationEntry> =>
    handleMigrationMutation(["save-migration", novelId, characterId, JSON.stringify(request)]),
);

ipcMain.handle(
  "library:addMigration",
  (
    _event,
    novelId: string,
    characterId: string,
    input: NewCharacterMigration,
  ): Promise<CharacterMigrationEntry> =>
    handleMigrationMutation(["add-migration", novelId, characterId, JSON.stringify(input)]),
);

ipcMain.handle(
  "library:updateMigration",
  (
    _event,
    novelId: string,
    migrationId: string,
    patch: CharacterMigrationPatch,
  ): Promise<CharacterMigrationEntry> =>
    handleMigrationMutation(["update-migration", novelId, migrationId, JSON.stringify(patch)]),
);

ipcMain.handle(
  "library:confirmMigration",
  (_event, novelId: string, migrationId: string): Promise<CharacterMigrationEntry> =>
    handleMigrationMutation(["confirm-migration", novelId, migrationId]),
);

ipcMain.handle(
  "library:cancelMigration",
  (_event, novelId: string, migrationId: string): Promise<CharacterMigrationEntry> =>
    handleMigrationMutation(["cancel-migration", novelId, migrationId]),
);

/** 伏笔管理（编辑）：操作成功返回伏笔条目（含 actNodeId） */
function handleForeshadowMutation(args: string[]): Promise<ForeshadowEntry> {
  return runLibraryQuery(args).then((raw) => {
    const result = foreshadowEntrySchema.safeParse(raw);
    if (!result.success) {
      throw new Error(`伏笔结果不合查询 schema：${result.error.issues[0]?.message ?? "未知错误"}`);
    }
    return result.data;
  });
}

ipcMain.handle(
  "library:updateForeshadow",
  (_event, novelId: string, foreshadowId: string, foreshadow: Foreshadow): Promise<ForeshadowEntry> =>
    handleForeshadowMutation(["update-foreshadow", novelId, foreshadowId, JSON.stringify(foreshadow)]),
);

/** 参考文风管理（新增 / 编辑 / 删除）：操作成功返回文风条目 */
function handleStyleMutation(args: string[]): Promise<StyleReferenceEntry> {
  return runLibraryQuery(args).then((raw) => {
    const result = styleReferenceEntrySchema.safeParse(raw);
    if (!result.success) {
      throw new Error(`文风结果不合查询 schema：${result.error.issues[0]?.message ?? "未知错误"}`);
    }
    return result.data;
  });
}

ipcMain.handle(
  "library:addStyle",
  (_event, novelId: string, style: { name: string; content: string; enabled?: boolean }): Promise<StyleReferenceEntry> =>
    handleStyleMutation(["add-style", novelId, JSON.stringify(style)]),
);

ipcMain.handle(
  "library:updateStyle",
  (_event, novelId: string, styleId: string, style: { name: string; content: string; enabled: boolean }): Promise<StyleReferenceEntry> =>
    handleStyleMutation(["update-style", novelId, styleId, JSON.stringify(style)]),
);

ipcMain.handle("library:deleteStyle", (_event, styleId: string): Promise<{ deleted: string }> =>
  runLibraryQuery(["delete-style", styleId]).then((raw) => {
    if (
      typeof raw !== "object" ||
      raw === null ||
      (raw as { deleted?: unknown }).deleted !== styleId
    ) {
      throw new Error("删除结果不合查询 schema");
    }
    return raw as { deleted: string };
  }),
);

app.whenReady().then(() => {
  // macOS 的 Cmd+C/V/X/A/Z 依赖原生编辑菜单，清空应用菜单会使其失效。
  // Windows / Linux 继续隐藏窗口菜单栏。
  Menu.setApplicationMenu(process.platform === "darwin"
    ? Menu.buildFromTemplate([{ role: "appMenu" }, { label: "编辑", role: "editMenu" }, { role: "windowMenu" }])
    : null);
  applyTheme();
  // 「跟随系统」模式：系统运行中切换主题时同步窗口底色（CSS 媒体查询由 Chromium 自动重算）
  nativeTheme.on("updated", () => {
    for (const win of BrowserWindow.getAllWindows()) {
      win.setBackgroundColor(windowBackgroundColor());
    }
  });
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  app.quit();
});

app.on("will-quit", () => {
  agentProcess.kill();
});
