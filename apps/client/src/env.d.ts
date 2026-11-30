/// <reference types="vite/client" />
import type { AppSettings, EffectiveProviders, PickOutputDirResult } from "../electron/settings";
import type { UiState } from "../electron/ui-state";
import type {
  AgentMessage,
  AgentStartOptions,
  Character,
  CharacterEntry,
  CharacterMigrationEntry,
  CharacterMigrationPatch,
  DocumentStatus,
  Foreshadow,
  ForeshadowEntry,
  NewCharacterMigration,
  SaveCharacterMigration,
  NovelDetail,
  NovelListItem,
  NovelWritingPrefs,
  NovelCreationParamsPatch,
  StyleReferenceEntry,
} from "@novel/shared";

declare global {
  interface Window {
    agent: {
      start: (options?: AgentStartOptions) => Promise<void>;
      stop: () => Promise<void>;
      respond: (id: number, answer: string | string[] | boolean | number) => Promise<void>;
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
      getSettings: () => Promise<{
        settings: AppSettings;
        filePath: string;
        effectiveProviders: EffectiveProviders;
        defaultOutputDir: string;
      }>;
      saveSettings: (settings: AppSettings) => Promise<{ settings: AppSettings; filePath: string }>;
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
