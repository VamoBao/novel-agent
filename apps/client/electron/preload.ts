import type { PlotVersion, PlotSummary, PlotSaveResult, SavePlotDirection, DocumentEntry, DocumentHistoryRequest, DocumentRevisionRequest, DocumentRevisionResult } from "@novel/shared";
import { contextBridge, ipcRenderer } from "electron";
import type { AppSettings, PickOutputDirResult, SettingsSnapshot } from "./settings";
import type { UiState } from "./ui-state";
import type {
  AgentMessage,
  AgentStartOptions,
  ChapterReviewAbandoned,
  Character,
  CharacterEntry,
  CharacterMigrationEntry,
  CharacterMigrationPatch,
  ClientAnswer,
  DocumentSaved,
  DocumentStatus,
  Foreshadow,
  ForeshadowEntry,
  NewCharacterMigration,
  SaveCharacterMigration,
  NovelDetail,
  NovelListItem,
  NovelWritingPrefs,
  NovelCreationParamsPatch,
  ModelTestRequest,
  ModelTestResult,
  StyleReferenceEntry,
  TokenUsageSnapshot,
} from "@novel/shared";

/**
 * 渲染进程唯一入口：contextBridge 暴露最小 API。
 * 消息经 main 进程 zod 复验后才到达，renderer 直接信任结构。
 */
contextBridge.exposeInMainWorld("agent", {
  /** 启动 agent 会话；options 选择会话模式（新建小说 / 单幕章节规划），缺省新建 */
  start: (options?: AgentStartOptions): Promise<void> =>
    ipcRenderer.invoke("agent:start", options),
  stop: (): Promise<void> => ipcRenderer.invoke("agent:stop"),
  respond: (id: number, answer: ClientAnswer): Promise<void> =>
    ipcRenderer.invoke("agent:respond", id, answer),
  onMessage: (callback: (message: AgentMessage) => void): (() => void) => {
    const listener = (_event: unknown, message: AgentMessage) => callback(message);
    ipcRenderer.on("agent:message", listener as never);
    return () => ipcRenderer.removeListener("agent:message", listener as never);
  },
  onExit: (callback: (code: number) => void): (() => void) => {
    const listener = (_event: unknown, code: number) => callback(code);
    ipcRenderer.on("agent:exit", listener as never);
    return () => ipcRenderer.removeListener("agent:exit", listener as never);
  },
  /** 书库只读查询（main 进程 spawn 查询 CLI，结构经 shared schema 复验） */
  listNovels: (): Promise<NovelListItem[]> => ipcRenderer.invoke("library:list"),
  getNovelDetail: (novelId: string): Promise<NovelDetail> =>
    ipcRenderer.invoke("library:get", novelId),
  /** 书库管理（右键菜单）：返回更新后的列表项 / 被删 ID */
  renameNovel: (novelId: string, name: string): Promise<NovelListItem> =>
    ipcRenderer.invoke("library:rename", novelId, name),
  setNovelPinned: (novelId: string, pinned: boolean): Promise<NovelListItem> =>
    ipcRenderer.invoke("library:setPinned", novelId, pinned),
  setNovelFavorite: (novelId: string, favorite: boolean): Promise<NovelListItem> =>
    ipcRenderer.invoke("library:setFavorite", novelId, favorite),
  /** 写作偏好小说级覆盖（章节篇幅 + 文风合格线，null=清空回落系统设置） */
  setWritingPrefs: (novelId: string, prefs: NovelWritingPrefs): Promise<NovelListItem> =>
    ipcRenderer.invoke("library:setWritingPrefs", novelId, prefs),
  setNovelCreationParams: (novelId: string, patch: NovelCreationParamsPatch): Promise<NovelListItem> =>
    ipcRenderer.invoke("library:setNovelCreationParams", novelId, patch),
  setDocumentStatus: (novelId: string, documentId: string, status: DocumentStatus): Promise<DocumentStatus> =>
    ipcRenderer.invoke("library:setDocumentStatus", novelId, documentId, status),
  plotHistory: (novelId: string): Promise<PlotSummary[]> => ipcRenderer.invoke("library:plotHistory", { novelId }),
  plotVersion: (novelId: string, version: number): Promise<PlotVersion> =>
    ipcRenderer.invoke("library:plotVersion", { novelId, version }),
  savePlotDirection: (input: SavePlotDirection): Promise<PlotSaveResult> =>
    ipcRenderer.invoke("library:savePlotDirection", input),
  /** 正文手动编辑保存：正文经 stdin 传给查询 CLI；返回 { id, revision, wordCount }
   *  （保存新建人工修订版，id 为保存后的当前正文 ID） */
  documentHistory: (request: DocumentHistoryRequest): Promise<DocumentEntry> =>
    ipcRenderer.invoke("library:documentHistory", request),
  /** 放弃本章未完成的校审任务（解锁章卡，已落盘版本与问题清单保留） */
  abandonChapterReview: (novelId: string, chapterNodeId: string, expectedRunId?: string): Promise<ChapterReviewAbandoned> =>
    ipcRenderer.invoke("library:abandonChapterReview", novelId, chapterNodeId, expectedRunId),
  editDocumentRevision: (request: DocumentRevisionRequest): Promise<DocumentRevisionResult> =>
    ipcRenderer.invoke("library:editDocumentRevision", request),
  saveDocumentContent: (novelId: string, documentId: string, content: string): Promise<DocumentSaved> =>
    ipcRenderer.invoke("library:saveDocumentContent", novelId, documentId, content),
  deleteNovel: (novelId: string): Promise<{ deleted: string }> =>
    ipcRenderer.invoke("library:delete", novelId),
  /** 角色管理（新增）：返回带 version 的角色条目（version=1 即固定基准） */
  addCharacter: (novelId: string, character: Character): Promise<CharacterEntry> =>
    ipcRenderer.invoke("library:addCharacter", novelId, character),
  /** 角色迁移管理（固定基准之上的人物变化计划）：新建 / 编辑 / 确认 / 取消 */
  saveMigration: (novelId: string, characterId: string, request: SaveCharacterMigration): Promise<CharacterMigrationEntry> =>
    ipcRenderer.invoke("library:saveMigration", novelId, characterId, request),
  addMigration: (
    novelId: string,
    characterId: string,
    input: NewCharacterMigration,
  ): Promise<CharacterMigrationEntry> =>
    ipcRenderer.invoke("library:addMigration", novelId, characterId, input),
  updateMigration: (
    novelId: string,
    migrationId: string,
    patch: CharacterMigrationPatch,
  ): Promise<CharacterMigrationEntry> =>
    ipcRenderer.invoke("library:updateMigration", novelId, migrationId, patch),
  confirmMigration: (novelId: string, migrationId: string): Promise<CharacterMigrationEntry> =>
    ipcRenderer.invoke("library:confirmMigration", novelId, migrationId),
  cancelMigration: (novelId: string, migrationId: string): Promise<CharacterMigrationEntry> =>
    ipcRenderer.invoke("library:cancelMigration", novelId, migrationId),
  updateForeshadow: (novelId: string, foreshadowId: string, foreshadow: Foreshadow): Promise<ForeshadowEntry> =>
    ipcRenderer.invoke("library:updateForeshadow", novelId, foreshadowId, foreshadow),
  /** 参考文风管理（新增 / 编辑 / 删除）：返回文风条目（删除返回被删 ID） */
  addStyle: (
    novelId: string,
    style: { name: string; content: string; enabled?: boolean },
  ): Promise<StyleReferenceEntry> => ipcRenderer.invoke("library:addStyle", novelId, style),
  updateStyle: (
    novelId: string,
    styleId: string,
    style: { name: string; content: string; enabled: boolean },
  ): Promise<StyleReferenceEntry> =>
    ipcRenderer.invoke("library:updateStyle", novelId, styleId, style),
  deleteStyle: (styleId: string): Promise<{ deleted: string }> =>
    ipcRenderer.invoke("library:deleteStyle", styleId),
  /** 读取设置文件、模型生效值和产物目录默认值。 */
  getSettings: (): Promise<SettingsSnapshot> => ipcRenderer.invoke("settings:get"),
  saveSettings: (settings: AppSettings): Promise<{ settings: AppSettings; filePath: string }> =>
    ipcRenderer.invoke("settings:save", settings),
  /** 模型连通性测试：用真实 SDK 发一次最小请求（不读库不写库，测试通过不等于已保存） */
  testModel: (request: ModelTestRequest): Promise<ModelTestResult> =>
    ipcRenderer.invoke("settings:testModel", request),
  getTokenUsage: (year?: number): Promise<TokenUsageSnapshot> => ipcRenderer.invoke("usage:get", year),
  /** 产物输出目录选择：主进程系统目录选择器 + 可写性探针（不可写返回 error，取消 canceled） */
  pickOutputDirectory: (): Promise<PickOutputDirResult> =>
    ipcRenderer.invoke("dialog:pick-output-dir"),
  /** 关闭窗口前主进程的询问：保存完未保存的正文修改后经 resolveClose 回报 */
  deferClose: (): Promise<void> => ipcRenderer.invoke("app:close-awaiting-user"),
  onCloseRequested: (callback: () => void): (() => void) => {
    const listener = () => callback();
    ipcRenderer.on("app:close-requested", listener);
    return () => ipcRenderer.removeListener("app:close-requested", listener);
  },
  /** 对关闭询问的回报：shouldClose=true 关闭应用；false 留在应用内（有修改未能保存） */
  resolveClose: (shouldClose: boolean): Promise<void> => ipcRenderer.invoke("app:close", shouldClose),
  /** 界面状态：上次选中的小说（启动恢复默认选中；null = 无记录 / 清空） */
  getUiState: (): Promise<UiState> => ipcRenderer.invoke("ui-state:get"),
  setLastNovelId: (novelId: string | null): Promise<UiState> =>
    ipcRenderer.invoke("ui-state:set-last-novel", novelId),
  /** 诊断钩子：无头冒烟自动打开创作覆盖层（preload 沙箱关闭，可直接读环境变量） */
  isAutostart: (): boolean => process.env.NOVEL_CLIENT_AUTOSTART === "1",
  /** 诊断钩子：无头冒烟自动选中小说并预览首个可用节点 */
  autoSelectNovelId: (): string | null => process.env.NOVEL_CLIENT_SELECT ?? null,
  /** 诊断钩子：无头冒烟自动打开设置页 */
  isSettingsOpen: (): boolean => process.env.NOVEL_CLIENT_SETTINGS === "1",
});
