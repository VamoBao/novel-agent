import { beforeEach, describe, expect, test } from "bun:test";
import {
  discardDraft,
  editIsDirty,
  flushAllEditDrafts,
  getEditDraft,
  hasEditDrafts,
  isSaveShortcut,
  pruneEditDrafts,
  resetEditDrafts,
  saveDraft,
  saveErrorMessage,
  saveShortcutLabel,
  setDraftText,
  shouldAutoSave,
  startAutosave,
  subscribeEditDrafts,
  type DraftSaveDeps,
} from "./edit-drafts";

/** 可手动结算的保存替身：记录每次请求，返回待定的 Promise */
function saveSpy() {
  const calls: { novelId: string; documentId: string; content: string }[] = [];
  const pending: { resolve: () => void; reject: (error: unknown) => void }[] = [];
  const deps: DraftSaveDeps = {
    save: (novelId, documentId, content) =>
      new Promise<void>((resolve, reject) => {
        calls.push({ novelId, documentId, content });
        pending.push({ resolve, reject });
      }),
  };
  return { deps, calls, pending };
}

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("正文编辑草稿仓", () => {
  beforeEach(() => resetEditDrafts());

  test("输入即建条目；改回最近一次保存的文本即干净、条目移除", () => {
    expect(getEditDraft("doc")).toBeUndefined();
    setDraftText("doc", "novel", "旧正文", "旧正文");
    // 与库内正文一致：没有需要记住的东西
    expect(getEditDraft("doc")).toBeUndefined();

    setDraftText("doc", "novel", "旧正文，改了一句", "旧正文");
    expect(getEditDraft("doc")).toMatchObject({ novelId: "novel", text: "旧正文，改了一句", base: "旧正文", status: "dirty" });
    expect(editIsDirty(getEditDraft("doc"))).toBe(true);
    expect(hasEditDrafts()).toBe(true);

    setDraftText("doc", "novel", "旧正文", "旧正文");
    expect(getEditDraft("doc")).toBeUndefined();
    expect(hasEditDrafts()).toBe(false);
  });

  test("条目是不可变快照：每次变更换新对象，订阅者每次变化收到一次通知", () => {
    let notified = 0;
    const unsubscribe = subscribeEditDrafts(() => { notified += 1; });
    setDraftText("doc", "novel", "甲", "原文");
    const first = getEditDraft("doc");
    setDraftText("doc", "novel", "甲乙", "原文");
    expect(getEditDraft("doc")).not.toBe(first);
    expect(first?.text).toBe("甲");
    expect(notified).toBe(2);
    unsubscribe();
    setDraftText("doc", "novel", "甲乙丙", "原文");
    expect(notified).toBe(2);
  });

  test("保存成功：请求带小说与正文 ID，完成后条目移除（回到干净）", async () => {
    const spy = saveSpy();
    setDraftText("doc", "novel", "新正文", "旧正文");
    const saving = saveDraft(spy.deps, "doc");
    expect(getEditDraft("doc")?.status).toBe("saving");
    expect(spy.calls).toEqual([{ novelId: "novel", documentId: "doc", content: "新正文" }]);
    spy.pending[0]!.resolve();
    expect(await saving).toEqual({ ok: true });
    expect(getEditDraft("doc")).toBeUndefined();
  });

  test("没有未保存修改时不发请求", async () => {
    const spy = saveSpy();
    expect(await saveDraft(spy.deps, "doc")).toEqual({ ok: true });
    setDraftText("doc", "novel", "旧正文", "旧正文");
    expect(await saveDraft(spy.deps, "doc")).toEqual({ ok: true });
    expect(spy.calls).toHaveLength(0);
  });

  test("单飞：并发触发只发一个请求，等待方共享同一结果", async () => {
    const spy = saveSpy();
    setDraftText("doc", "novel", "新正文", "旧正文");
    const first = saveDraft(spy.deps, "doc");
    const second = saveDraft(spy.deps, "doc");
    await tick();
    expect(spy.calls).toHaveLength(1);
    spy.pending[0]!.resolve();
    expect(await Promise.all([first, second])).toEqual([{ ok: true }, { ok: true }]);
    expect(getEditDraft("doc")).toBeUndefined();
  });

  test("保存期间的新输入：请求返回后自动续存最新文本，等待方到全部保存完才返回", async () => {
    const spy = saveSpy();
    setDraftText("doc", "novel", "第一版", "旧正文");
    const saving = saveDraft(spy.deps, "doc");
    await tick();
    setDraftText("doc", "novel", "第二版", "旧正文");
    // 保存中仍有未保存修改：条目保持 saving，不会被误判为干净
    expect(getEditDraft("doc")).toMatchObject({ text: "第二版", status: "saving" });
    spy.pending[0]!.resolve();
    await tick();
    // 第二次请求保存的是最新文本
    expect(spy.calls.map((call) => call.content)).toEqual(["第一版", "第二版"]);
    let settled = false;
    void saving.then(() => { settled = true; });
    await tick();
    expect(settled).toBe(false);
    spy.pending[1]!.resolve();
    expect(await saving).toEqual({ ok: true });
    expect(getEditDraft("doc")).toBeUndefined();
  });

  test("服务端把正文存成新版本（返回新 ID）：草稿迁到新 ID，保存期间的输入续存到新版本", async () => {
    const calls: { documentId: string; content: string }[] = [];
    const pending: { resolve: () => void }[] = [];
    let nextId = "doc-v2";
    const deps: DraftSaveDeps = {
      save: (novelId, documentId, content) => new Promise<{ id: string }>((resolve) => {
        calls.push({ documentId, content });
        pending.push({ resolve: () => { resolve({ id: nextId }); nextId = "doc-v3"; } });
      }),
      resolveNewId: (result) => (result as { id?: string } | null)?.id,
    };
    setDraftText("doc", "novel", "第一版", "旧正文");
    const saving = saveDraft(deps, "doc");
    await tick();
    // 保存进行中继续输入：条目跟着旧 ID 保持 saving，返回后迁到新 ID 再续存
    setDraftText("doc", "novel", "第二版", "旧正文");
    pending[0]!.resolve();
    await tick();
    expect(calls.map((call) => call.documentId)).toEqual(["doc", "doc-v2"]);
    expect(calls.map((call) => call.content)).toEqual(["第一版", "第二版"]);
    // 旧 ID 不再有条目，新 ID 承接尚未保存的文本
    expect(getEditDraft("doc")).toBeUndefined();
    expect(getEditDraft("doc-v2")).toMatchObject({ text: "第二版", base: "第一版", status: "saving" });
    pending[1]!.resolve();
    expect(await saving).toEqual({ ok: true });
    expect(getEditDraft("doc-v2")).toBeUndefined();
    expect(hasEditDrafts()).toBe(false);
  });

  test("保存失败：草稿保留并标明原因（IPC 前缀去掉），重试成功后清除", async () => {
    const spy = saveSpy();
    setDraftText("doc", "novel", "新正文", "旧正文");
    const saving = saveDraft(spy.deps, "doc");
    await tick();
    spy.pending[0]!.reject(new Error("Error invoking remote method 'library:saveDocumentContent': 输出目录不可写"));
    expect(await saving).toEqual({ ok: false, error: "输出目录不可写" });
    expect(getEditDraft("doc")).toMatchObject({ text: "新正文", base: "旧正文", status: "error", error: "输出目录不可写" });

    const retry = saveDraft(spy.deps, "doc");
    await tick();
    expect(getEditDraft("doc")?.status).toBe("saving");
    expect(getEditDraft("doc")?.error).toBeUndefined();
    spy.pending[1]!.resolve();
    expect(await retry).toEqual({ ok: true });
    expect(getEditDraft("doc")).toBeUndefined();
  });

  test("空白正文不发给后端：直接判失败并保留草稿", async () => {
    const spy = saveSpy();
    setDraftText("doc", "novel", "  \n ", "旧正文");
    expect(await saveDraft(spy.deps, "doc")).toEqual({ ok: false, error: "正文不能为空。" });
    expect(spy.calls).toHaveLength(0);
    expect(getEditDraft("doc")).toMatchObject({ text: "  \n ", status: "error" });
    // 补回内容后恢复正常可保存
    setDraftText("doc", "novel", "补回的正文", "旧正文");
    expect(getEditDraft("doc")?.status).toBe("dirty");
    expect(getEditDraft("doc")?.error).toBeUndefined();
  });

  test("保存期间改回原文：在途请求落盘后，再保存一次当前文本使磁盘与界面一致", async () => {
    const spy = saveSpy();
    setDraftText("doc", "novel", "改了一半", "旧正文");
    const saving = saveDraft(spy.deps, "doc");
    await tick();
    setDraftText("doc", "novel", "旧正文", "旧正文");
    // 在途请求会把磁盘换成「改了一半」，所以此刻仍不算干净
    expect(getEditDraft("doc")).toMatchObject({ text: "旧正文", base: "旧正文" });
    spy.pending[0]!.resolve();
    await tick();
    expect(spy.calls.map((call) => call.content)).toEqual(["改了一半", "旧正文"]);
    spy.pending[1]!.resolve();
    expect(await saving).toEqual({ ok: true });
    expect(getEditDraft("doc")).toBeUndefined();
  });

  test("在途保存期间条目被丢弃（正文已被替换）：结果不写回、不复活", async () => {
    const spy = saveSpy();
    setDraftText("doc", "novel", "新正文", "旧正文");
    const saving = saveDraft(spy.deps, "doc");
    await tick();
    discardDraft("doc");
    spy.pending[0]!.resolve();
    expect(await saving).toEqual({ ok: true });
    expect(getEditDraft("doc")).toBeUndefined();
    expect(hasEditDrafts()).toBe(false);
  });

  test("pruneEditDrafts 只清该小说里已不存在的正文，其余保留", () => {
    setDraftText("gone", "novel-a", "改动", "旧");
    setDraftText("kept", "novel-a", "改动", "旧");
    setDraftText("other", "novel-b", "改动", "旧");
    let notified = 0;
    subscribeEditDrafts(() => { notified += 1; });
    expect(pruneEditDrafts("novel-a", new Set(["kept"]))).toBe(true);
    expect(getEditDraft("gone")).toBeUndefined();
    expect(getEditDraft("kept")).toBeDefined();
    expect(getEditDraft("other")).toBeDefined();
    expect(notified).toBe(1);
    // 没有可清理的：不通知
    expect(pruneEditDrafts("novel-a", new Set(["kept"]))).toBe(false);
    expect(notified).toBe(1);
  });

  test("详情先看到新正文 ID 时，等待在途保存确认后再续存旧键上的输入", async () => {
    const firstSave = Promise.withResolvers<{ id: string }>();
    const calls: string[][] = [];
    const deps: DraftSaveDeps = {
      save: async (_novelId, documentId, content) => {
        calls.push([documentId, content]);
        return documentId === "base" ? firstSave.promise : { id: documentId };
      },
      resolveNewId: (result) => (result as { id: string }).id,
    };
    setDraftText("base", "novel", "首次改动", "原稿");
    const saving = saveDraft(deps, "base");
    setDraftText("base", "novel", "首次改动后又补一句", "原稿");
    pruneEditDrafts("novel", new Set(["new"]));
    firstSave.resolve({ id: "new" });

    expect(await saving).toEqual({ ok: true });
    expect(calls).toEqual([["base", "首次改动"], ["new", "首次改动后又补一句"]]);
  });

  test("在新版本已继续编辑时，旧保存确认保留新版本的最新输入", async () => {
    const firstSave = Promise.withResolvers<{ id: string }>();
    const calls: string[][] = [];
    const deps: DraftSaveDeps = {
      save: async (_novelId, documentId, content) => {
        calls.push([documentId, content]);
        return documentId === "base" ? firstSave.promise : { id: documentId };
      },
      resolveNewId: (result) => (result as { id: string }).id,
    };
    setDraftText("base", "novel", "首次改动", "原稿");
    const saving = saveDraft(deps, "base");
    setDraftText("base", "novel", "输入了第二份稿", "原稿");
    pruneEditDrafts("novel", new Set(["new"]));
    setDraftText("new", "novel", "最新第三份稿", "首次改动");
    firstSave.resolve({ id: "new" });

    expect(await saving).toEqual({ ok: true });
    expect(calls).toEqual([["base", "首次改动"], ["new", "最新第三份稿"]]);
  });

  test("flushAllEditDrafts 保存全部未保存修改，返回未能保存的清单", async () => {
    const calls: { documentId: string; content: string }[] = [];
    const deps: DraftSaveDeps = {
      save: async (_novelId, documentId, content) => {
        calls.push({ documentId, content });
        if (documentId === "bad") throw new Error("磁盘已满");
      },
    };
    setDraftText("good", "novel-a", "改动一", "旧一");
    setDraftText("bad", "novel-b", "改动二", "旧二");
    setDraftText("blank", "novel-b", "   ", "旧三");
    expect(await flushAllEditDrafts(deps)).toEqual([
      { novelId: "novel-b", documentId: "bad", error: "磁盘已满" },
      { novelId: "novel-b", documentId: "blank", error: "正文不能为空。" },
    ]);
    expect(calls).toEqual([{ documentId: "good", content: "改动一" }, { documentId: "bad", content: "改动二" }]);
    expect(getEditDraft("good")).toBeUndefined();
    expect(getEditDraft("bad")).toMatchObject({ status: "error" });
    expect(await flushAllEditDrafts(deps)).toEqual([
      { novelId: "novel-b", documentId: "bad", error: "磁盘已满" },
      { novelId: "novel-b", documentId: "blank", error: "正文不能为空。" },
    ]);
  });

  test("关窗前续存在新版本失败时，返回留有草稿的当前正文", async () => {
    const firstSave = Promise.withResolvers<{ id: string }>();
    const deps: DraftSaveDeps = {
      save: async (_novelId, documentId) => {
        if (documentId === "new") throw new Error("磁盘已满");
        return firstSave.promise;
      },
      resolveNewId: (result) => (result as { id: string }).id,
    };
    setDraftText("base", "novel", "首次改动", "原稿");
    const flushing = flushAllEditDrafts(deps);
    setDraftText("base", "novel", "首次改动后又补一句", "原稿");
    firstSave.resolve({ id: "new" });

    expect(await flushing).toEqual([{ novelId: "novel", documentId: "new", error: "磁盘已满" }]);
    expect(getEditDraft("new")).toMatchObject({ status: "error", text: "首次改动后又补一句" });
  });
});

describe("自动保存触发条件与定时器", () => {
  beforeEach(() => resetEditDrafts());

  test("到点是否保存：有未保存修改才保存；保存中、空白正文、输入法组合中、无条目均不触发", async () => {
    expect(shouldAutoSave(getEditDraft("doc"), false)).toBe(false);
    setDraftText("doc", "novel", "新正文", "旧正文");
    expect(shouldAutoSave(getEditDraft("doc"), false)).toBe(true);
    expect(shouldAutoSave(getEditDraft("doc"), true)).toBe(false);
    expect(shouldAutoSave(getEditDraft("doc") && { ...getEditDraft("doc")!, status: "saving" }, false)).toBe(false);

    const spy = saveSpy();
    const saving = saveDraft(spy.deps, "doc");
    await tick();
    expect(shouldAutoSave(getEditDraft("doc"), false)).toBe(false);
    spy.pending[0]!.resolve();
    await saving;

    setDraftText("doc", "novel", "\n", "旧正文");
    expect(shouldAutoSave(getEditDraft("doc"), false)).toBe(false);
  });

  test("startAutosave 按给定间隔到点回调，停止后不再触发", () => {
    let callback: (() => void) | undefined;
    let intervalMs = 0;
    let cleared = 0;
    const timers = {
      setInterval: (fn: () => void, ms: number) => { callback = fn; intervalMs = ms; return "handle"; },
      clearInterval: (handle: unknown) => { expect(handle).toBe("handle"); cleared += 1; },
    };
    let saved = 0;
    let composing = false;
    const stop = startAutosave("doc", { intervalMs: 120_000, isComposing: () => composing, onSave: () => { saved += 1; }, timers });
    expect(intervalMs).toBe(120_000);
    callback!();
    expect(saved).toBe(0);
    setDraftText("doc", "novel", "新正文", "旧正文");
    callback!();
    expect(saved).toBe(1);
    composing = true;
    callback!();
    expect(saved).toBe(1);
    stop();
    callback!();
    expect(saved).toBe(1);
    expect(cleared).toBe(1);
  });
});

describe("手动保存快捷键与文案", () => {
  test("⌘S 与 Ctrl+S 命中；带 Shift / Alt 或其他键不命中", () => {
    const key = (overrides: Partial<Parameters<typeof isSaveShortcut>[0]>) => ({
      key: "s", metaKey: false, ctrlKey: false, shiftKey: false, altKey: false, ...overrides,
    });
    expect(isSaveShortcut(key({ metaKey: true }))).toBe(true);
    expect(isSaveShortcut(key({ ctrlKey: true }))).toBe(true);
    expect(isSaveShortcut(key({ metaKey: true, key: "S" }))).toBe(true);
    expect(isSaveShortcut(key({}))).toBe(false);
    expect(isSaveShortcut(key({ metaKey: true, shiftKey: true }))).toBe(false);
    expect(isSaveShortcut(key({ ctrlKey: true, altKey: true }))).toBe(false);
    expect(isSaveShortcut(key({ ctrlKey: true, key: "a" }))).toBe(false);
  });

  test("平台文案：macOS 显示 ⌘S，其余显示 Ctrl+S", () => {
    expect(saveShortcutLabel("MacIntel")).toBe("⌘S");
    expect(saveShortcutLabel("Darwin")).toBe("⌘S");
    expect(saveShortcutLabel("Win32")).toBe("Ctrl+S");
    expect(saveShortcutLabel("Linux x86_64")).toBe("Ctrl+S");
    expect(saveShortcutLabel("")).toBe("Ctrl+S");
  });
});

describe("saveErrorMessage", () => {
  test("Error 取 message、其他值转字符串，并去掉 Electron IPC 的调用前缀", () => {
    expect(saveErrorMessage(new Error("输出目录不可写"))).toBe("输出目录不可写");
    expect(saveErrorMessage("纯字符串")).toBe("纯字符串");
    expect(saveErrorMessage(42)).toBe("42");
    expect(saveErrorMessage(new Error("Error invoking remote method 'library:saveDocumentContent': 正文不能为空。")))
      .toBe("正文不能为空。");
  });
});
