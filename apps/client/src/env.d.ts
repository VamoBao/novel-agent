import type { PlotVersion, PlotSummary, PlotSaveResult, SavePlotDirection, DocumentEntry, DocumentHistoryRequest, DocumentRevisionRequest, DocumentRevisionResult } from "@novel/shared";
/// <reference types="vite/client" />
import type { AppSettings, PickOutputDirResult, SettingsSnapshot } from "../electron/settings";
import type { UiState } from "../electron/ui-state";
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

declare global {
  interface Window {
    agent: {
      start: (options?: AgentStartOptions) => Promise<void>;
      stop: () => Promise<void>;
      respond: (id: number, answer: ClientAnswer) => Promise<void>;
      onMessage: (callback: (message: AgentMessage) => void) => () => void;
      onExit: (callback: (code: number) => void) => () => void;
      listNovels: () => Promise<NovelListItem[]>;
      getNovelDetail: (novelId: string) => Promise<NovelDetail>;
      renameNovel: (novelId: string, name: string) => Promise<NovelListItem>;
      setNovelPinned: (novelId: string, pinned: boolean) => Promise<NovelListItem>;
      setNovelFavorite: (novelId: string, favorite: boolean) => Promise<NovelListItem>;
      setWritingPrefs: (novelId: string, prefs: NovelWritingPrefs) => Promise<NovelListItem>;
      setNovelCreationParams: (novelId: string, patch: NovelCreationParamsPatch) => Promise<NovelListItem>;
      setDocumentStatus: (novelId: string, documentId: string, status: DocumentStatus) => Promise<DocumentStatus>;
      plotHistory: (novelId: string) => Promise<PlotSummary[]>;
      plotVersion: (novelId: string, version: number) => Promise<PlotVersion>;
      savePlotDirection: (input: SavePlotDirection) => Promise<PlotSaveResult>;
      /** 正文手动编辑保存：正文经 stdin 传给查询 CLI；返回 { id, revision, wordCount }
       *  （保存新建人工修订版，id 为保存后的当前正文 ID） */
      documentHistory?: (request: DocumentHistoryRequest) => Promise<DocumentEntry>;
      /** 放弃本章未完成的校审任务（解锁章卡，已落盘版本与问题清单保留） */
      abandonChapterReview?: (novelId: string, chapterNodeId: string, expectedRunId?: string) => Promise<ChapterReviewAbandoned>;
      editDocumentRevision?: (request: DocumentRevisionRequest) => Promise<DocumentRevisionResult>;
      saveDocumentContent: (novelId: string, documentId: string, content: string) => Promise<DocumentSaved>;
      /** 关闭窗口前主进程的询问：保存完未保存的正文修改后经 resolveClose 回报 */
      deferClose?: () => Promise<void>;
      onCloseRequested: (callback: () => void) => () => void;
      /** 对关闭询问的回报：shouldClose=true 关闭应用；false 留在应用内 */
      resolveClose: (shouldClose: boolean) => Promise<void>;
      deleteNovel: (novelId: string) => Promise<{ deleted: string }>;
      addCharacter: (novelId: string, character: Character) => Promise<CharacterEntry>;
      addMigration: (
        novelId: string,
        characterId: string,
        input: NewCharacterMigration,
      ) => Promise<CharacterMigrationEntry>;
      saveMigration: (novelId: string, characterId: string, request: SaveCharacterMigration) => Promise<CharacterMigrationEntry>;
      updateMigration: (
        novelId: string,
        migrationId: string,
        patch: CharacterMigrationPatch,
      ) => Promise<CharacterMigrationEntry>;
      confirmMigration: (novelId: string, migrationId: string) => Promise<CharacterMigrationEntry>;
      cancelMigration: (novelId: string, migrationId: string) => Promise<CharacterMigrationEntry>;
      updateForeshadow: (novelId: string, foreshadowId: string, foreshadow: Foreshadow) => Promise<ForeshadowEntry>;
      addStyle: (
        novelId: string,
        style: { name: string; content: string; enabled?: boolean },
      ) => Promise<StyleReferenceEntry>;
      updateStyle: (
        novelId: string,
        styleId: string,
        style: { name: string; content: string; enabled: boolean },
      ) => Promise<StyleReferenceEntry>;
      deleteStyle: (styleId: string) => Promise<{ deleted: string }>;
      getSettings: () => Promise<SettingsSnapshot>;
      saveSettings: (settings: AppSettings) => Promise<{ settings: AppSettings; filePath: string }>;
      /** 模型连通性测试：用真实 SDK 发一次最小请求（不读库不写库，测试通过不等于已保存） */
      testModel: (request: ModelTestRequest) => Promise<ModelTestResult>;
      getTokenUsage: (year?: number) => Promise<TokenUsageSnapshot>;
      /** 产物输出目录选择：主进程系统目录选择器 + 可写性探针（不可写返回 error，取消 canceled） */
      pickOutputDirectory: () => Promise<PickOutputDirResult>;
      /** 界面状态：上次选中的小说（启动恢复默认选中；null = 无记录 / 清空） */
      getUiState: () => Promise<UiState>;
      setLastNovelId: (novelId: string | null) => Promise<UiState>;
      isAutostart: () => boolean;
      autoSelectNovelId: () => string | null;
      isSettingsOpen: () => boolean;
    };
  }
}

export {};
