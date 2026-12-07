/**
 * 正文编辑草稿仓（纯逻辑，不依赖 React）：按正文 ID 记住「当前文本 / 最近一次成功保存的文本 /
 * 保存状态」，使未保存的修改不依赖编辑器组件的生命周期——切走、重挂载、详情刷新都不丢。
 *
 * 约定：
 * - 仓里没有某正文的条目 = 该正文干净（文本与已保存内容一致），没有需要记住的东西；
 * - 条目是不可变对象（每次变更换新对象），可直接作为 useSyncExternalStore 的快照；
 * - 保存单飞：同一正文同时最多一个保存请求；保存期间的新输入在请求返回后自动续存；
 * - 空白正文不发给后端（后端同样拒绝），直接记为失败并保留草稿。
 */

export interface EditDraft {
  novelId: string;
  /** 当前文本 */
  text: string;
  /** 最近一次成功保存的文本（开始编辑前为库内正文）；text !== base 即有未保存修改 */
  base: string;
  status: "dirty" | "saving" | "error";
  /** 最近一次保存失败的原因（status = error 时） */
  error?: string;
  /** 最近一次成功保存的时刻（ms） */
  savedAt?: number;
}

export type SaveOutcome = { ok: true } | { ok: false; error: string };

/** 保存依赖：由调用方注入（渲染层接 window.agent.saveDocumentContent，测试注入替身）；
 *  resolveNewId 把「保存后的当前正文 ID」告诉草稿仓（服务端可能已新建修订版本） */
export interface DraftSaveDeps {
  save: (novelId: string, documentId: string, content: string) => Promise<unknown>;
  resolveNewId?: (result: unknown) => string | undefined;
}

const OK: SaveOutcome = { ok: true };
const EMPTY_MESSAGE = "正文不能为空。";

const drafts = new Map<string, EditDraft>();
const inflight = new Map<string, Promise<SaveOutcome & { nextId?: string }>>();
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of [...listeners]) listener();
}

/** Electron IPC 把主进程抛出的错误包成 "Error invoking remote method '…': 原因"，展示时只留原因 */
export function saveErrorMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/^Error invoking remote method '[^']+': /, "");
}

export function getEditDraft(documentId: string): EditDraft | undefined {
  return drafts.get(documentId);
}

export function subscribeEditDrafts(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 是否有未保存修改（文本与最近一次成功保存的不一致） */
export function editIsDirty(draft: EditDraft | undefined): boolean {
  return draft !== undefined && draft.text !== draft.base;
}

/** 纯空白正文不发往后端 */
export function isBlankDraft(text: string): boolean {
  return text.trim().length === 0;
}

/** 仓里是否还有任何正文的条目（关窗前需据此先保存） */
export function hasEditDrafts(): boolean {
  return drafts.size > 0;
}

/**
 * 记录一次输入。`savedText` 为开始编辑时的库内正文（已有条目时以条目的 base 为准）。
 * 改回最近一次成功保存的文本即视为干净、条目移除——但保存进行中除外：在途请求会把
 * 磁盘换成请求发出时的文本，届时仍需再保存一次当前文本。
 */
export function setDraftText(
  documentId: string,
  novelId: string,
  text: string,
  savedText: string,
): void {
  const current = drafts.get(documentId);
  const base = current?.base ?? savedText;
  if (text === base && !inflight.has(documentId)) {
    if (current) {
      drafts.delete(documentId);
      notify();
    }
    return;
  }
  drafts.set(documentId, {
    novelId,
    text,
    base,
    status: current?.status === "saving" ? "saving" : "dirty",
    ...(current?.savedAt === undefined ? {} : { savedAt: current.savedAt }),
  });
  notify();
}

/**
 * 正文被保存为新版本（正文 ID 变化）时，把旧 ID 的草稿交给新 ID：保存期间新输入的文字
 * 仍留在仓里，下一次保存打到新版本上，不会因为 ID 被替换而丢字。已与保存内容一致的
 * 草稿没有留下的必要，直接清除。
 */
export function handoffEditDraft(oldDocumentId: string, newDocumentId: string, savedText: string): void {
  const draft = drafts.get(oldDocumentId);
  if (!draft) return;
  drafts.delete(oldDocumentId);
  if (draft.text !== savedText) {
    drafts.set(newDocumentId, {
      ...draft, base: savedText, status: draft.status === "saving" ? "saving" : "dirty", error: undefined,
    });
  }
  notify();
}

/** 丢弃某正文的草稿（不再需要记住，例如正文已被重新生成替换） */
export function discardDraft(documentId: string): void {
  if (drafts.delete(documentId)) notify();
}

/**
 * 清掉某本小说里已不存在的正文的草稿（重新生成会换新正文 ID、删除小说会清空正文）——
 * 这些修改已无处可存；在途保存返回时发现条目不在，不再写回。
 */
export function pruneEditDrafts(novelId: string, existingDocumentIds: ReadonlySet<string>): boolean {
  let changed = false;
  for (const [documentId, draft] of drafts) {
    if (draft.novelId === novelId && !existingDocumentIds.has(documentId)) {
      drafts.delete(documentId);
      changed = true;
    }
  }
  if (changed) notify();
  return changed;
}

/** 单次保存尝试：发出请求并按结果更新条目；空白正文直接判失败。
 *  成功时若服务端把正文保存为新版本（返回了不同 ID），条目迁到新 ID 上继续跟踪
 *  （保存期间的新输入仍留在仓里，下一次保存打到新版本）；返回的 nextId 供保存循环跟进。 */
function attemptSave(deps: DraftSaveDeps, documentId: string): Promise<SaveOutcome & { nextId?: string }> {
  const draft = drafts.get(documentId);
  if (!draft || !editIsDirty(draft)) return Promise.resolve(OK);
  if (isBlankDraft(draft.text)) {
    drafts.set(documentId, { ...draft, status: "error", error: EMPTY_MESSAGE });
    notify();
    return Promise.resolve({ ok: false, error: EMPTY_MESSAGE });
  }
  const text = draft.text;
  drafts.set(documentId, { ...draft, status: "saving", error: undefined });
  notify();
  const attempt = deps
    .save(draft.novelId, documentId, text)
    .then(
      (result: unknown): { outcome: SaveOutcome; newId?: string } => {
        const newId = deps.resolveNewId?.(result);
        return { outcome: OK, ...(newId && newId !== documentId ? { newId } : {}) };
      },
      (error: unknown): { outcome: SaveOutcome; newId?: string } => ({
        outcome: { ok: false, error: saveErrorMessage(error) },
      }),
    )
    .then(({ outcome, newId }) => {
      inflight.delete(documentId);
      if (newId !== undefined) handoffEditDraft(documentId, newId, text);
      const latest = drafts.get(newId ?? documentId);
      // 条目已被丢弃（正文被替换 / 已改回原样）：结果不再写回
      if (latest !== undefined) {
        if (outcome.ok) {
          const saved: EditDraft = { ...latest, base: text, savedAt: Date.now(), error: undefined };
          if (editIsDirty(saved)) {
            drafts.set(newId ?? documentId, { ...saved, status: "dirty" });
          } else {
            drafts.delete(newId ?? documentId);
          }
        } else if (editIsDirty(latest)) {
          drafts.set(documentId, { ...latest, status: "error", error: outcome.error });
        } else {
          // 失败但文本已改回已保存内容：磁盘上仍是已保存内容，无需再存
          drafts.delete(documentId);
        }
      }
      notify();
      return newId === undefined ? outcome : { ...outcome, nextId: newId };
    });
  inflight.set(documentId, attempt);
  return attempt;
}

/**
 * 保存到干净为止：有未保存修改就保存，保存期间若又有新输入则接着保存最新文本，
 * 直到文本与已保存内容一致；任一次失败即返回该失败（草稿保留在仓里，可重试）。
 * 没有未保存修改时不发请求。多个调用方并发等待同一正文时共享在途请求。
 * 服务端把正文存成新版本（新正文 ID）时，后续保存自动跟到新 ID 上。
 */
export function saveDraft(deps: DraftSaveDeps, documentId: string): Promise<SaveOutcome> {
  return (async (): Promise<SaveOutcome> => {
    let current = documentId;
    for (;;) {
      const pending = inflight.get(current);
      if (pending) {
        const outcome = await pending;
        if (!outcome.ok) return outcome;
        current = outcome.nextId ?? current;
        continue;
      }
      if (!editIsDirty(drafts.get(current))) return OK;
      const outcome = await attemptSave(deps, current);
      if (!outcome.ok) return outcome;
      current = outcome.nextId ?? current;
    }
  })();
}

export interface DraftFailure {
  novelId: string;
  documentId: string;
  error: string;
}

/** 保存仓里所有未保存的修改（切换页面、关闭窗口前）；返回未能保存的那些 */
export async function flushAllEditDrafts(deps: DraftSaveDeps): Promise<DraftFailure[]> {
  const results = await Promise.all(
    [...drafts.keys()].map(async (documentId) => ({
      documentId,
      outcome: await saveDraft(deps, documentId),
    })),
  );
  return results.flatMap(({ documentId, outcome }) =>
    outcome.ok
      ? []
      : [{ novelId: drafts.get(documentId)?.novelId ?? "", documentId, error: outcome.error }],
  );
}

/** 自动保存到点时是否触发：有未保存修改、非空白正文、未在保存中、不在输入法组合中 */
export function shouldAutoSave(draft: EditDraft | undefined, composing: boolean): boolean {
  return draft !== undefined && editIsDirty(draft) && draft.status !== "saving"
    && !isBlankDraft(draft.text) && !composing;
}

export interface AutosaveTimers {
  setInterval: (callback: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
}

/** 默认定时器（测试可注入替身以驱动到点回调） */
const defaultTimers: AutosaveTimers = {
  setInterval: (callback, ms) => globalThis.setInterval(callback, ms),
  clearInterval: (handle) => globalThis.clearInterval(handle as ReturnType<typeof setInterval>),
};

/** 启动某正文的自动保存定时器；返回停止函数。到点是否真的保存由 shouldAutoSave 决定 */
export function startAutosave(
  documentId: string,
  options: { intervalMs: number; isComposing: () => boolean; onSave: () => void; timers?: AutosaveTimers },
): () => void {
  const timers = options.timers ?? defaultTimers;
  const handle = timers.setInterval(() => {
    if (shouldAutoSave(getEditDraft(documentId), options.isComposing())) options.onSave();
  }, options.intervalMs);
  return () => timers.clearInterval(handle);
}

/** 手动保存快捷键：⌘S（macOS）或 Ctrl+S（Windows / Linux），不带 Shift / Alt */
export function isSaveShortcut(event: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
}): boolean {
  return (event.metaKey || event.ctrlKey) && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "s";
}

/** 状态行里的快捷键文案：按平台显示 ⌘S 或 Ctrl+S
 *  （入参取 navigator.platform / userAgentData.platform，如 "MacIntel" / "macOS" / "Win32"） */
export function saveShortcutLabel(platform: string): string {
  return /mac|darwin/i.test(platform) ? "⌘S" : "Ctrl+S";
}

/** 测试与热重载用：清空仓 */
export function resetEditDrafts(): void {
  drafts.clear();
  inflight.clear();
  notify();
}
