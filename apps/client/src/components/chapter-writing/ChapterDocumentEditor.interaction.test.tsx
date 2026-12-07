import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase } from "../../../../agent/src/state/db";
import { buildNovelDetail } from "../../../../agent/src/query";
import { saveShortcutLabel } from "./edit-drafts";

/**
 * 真实 React + DOM → 草稿仓 → query CLI 保存函数 → SQLite 与正文文件：IPC 是进程边界，
 * 这里只把它替换成进程内调用，其余（编辑器、章卡、保存事务、文件原子覆盖）都是真实实现。
 * 独立子进程运行：ReactDOM 须在 DOM 建立后加载才启用文本 input 事件。
 */
async function runProbe(dir: string): Promise<Record<string, unknown>> {
  const script = `
    import { Window } from 'happy-dom';
    import { readFileSync, renameSync } from 'node:fs';
    import { openDatabase } from '../agent/src/state/db';
    import { NovelStore } from '../agent/src/state/novel-store';
    import { OutlineStore } from '../agent/src/state/outline-store';
    import { DocumentStore } from '../agent/src/state/document-store';
    import * as query from '../agent/src/query';
    import { writeDocumentArtifact } from '../agent/src/output/document-writer';
    import { resetEditDrafts } from './src/components/chapter-writing/edit-drafts';
    const dir = process.env.EDIT_PROBE_DIR;
    const outputDir = dir + '/output';
    const db = openDatabase(dir + '/test.db');
    const novelId = 'edit-ui';
    new NovelStore(db).createNovel({ id: novelId, name: '编辑之书' });
    const outlines = new OutlineStore(db);
    outlines.saveOutlineTree(novelId, [{ name: '部', summary: '梗概', acts: [{ name: '幕', summary: '梗概', keyPlotPoints: ['点'] }] }]);
    const actNode = outlines.listOutlineNodes(novelId).find((node) => node.node.type === 'act');
    const chapters = outlines.saveChapters(novelId, actNode.id, [{ name: '第一章', summary: '开场' }, { name: '第二章', summary: '转折' }]);
    const [first, second] = chapters.map((chapter) => chapter.id);
    const documentStore = new DocumentStore(db);
    const filePath = outputDir + '/' + writeDocumentArtifact('第一章.md', '旧正文', outputDir);
    const firstDocument = documentStore.saveChapterDocument(novelId, first, filePath, 3);
    documentStore.saveChapterDocument(novelId, second, outputDir + '/' + writeDocumentArtifact('第二章.md', '第二章旧正文', outputDir), 6);
    resetEditDrafts();

    const dom = new Window({ url: 'http://localhost' });
    Object.assign(globalThis, { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true });
    const { act, createElement } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { PreviewPane } = await import('./src/components/PreviewPane');

    let failSave = false;
    const requests = [];
    dom.agent = {
      getSettings: async () => ({ settings: { autosaveIntervalMinutes: 2 } }),
      saveDocumentContent: async (id, documentId, content) => {
        requests.push({ id, documentId, content });
        if (failSave) throw new Error('输出目录不可写');
        return query.saveDocumentContent(db, id, documentId, content, outputDir);
      },
      onMessage: () => () => {}, onExit: () => () => {}, start: async () => {}, stop: async () => {},
    };
    // 截获自动保存定时器：记录间隔并拿到「到点回调」用于驱动自动保存
    const realTimers = { setInterval: globalThis.setInterval, clearInterval: globalThis.clearInterval };
    let tick = null;
    let intervalMs = 0;
    globalThis.setInterval = (fn, ms) => { tick = fn; intervalMs = ms; return 1; };
    globalThis.clearInterval = () => {};

    const container = dom.document.createElement('div');
    dom.document.body.append(container);
    const root = createRoot(container);
    let selection = { kind: 'outline', outlineNodeId: first };
    let detail = query.buildNovelDetail(db, novelId, outputDir);
    // 对齐 App 的契约：保存成功后原地更新详情并重渲染（编辑器不重挂载）
    const render = async (next) => {
      if (next) selection = next;
      detail = query.buildNovelDetail(db, novelId, outputDir);
      await act(async () => root.render(createElement(PreviewPane, {
        detail, loading: false, error: null, selection,
        onRegenerateChapter: () => {},
        // 传入回调才会渲染正文状态下拉（编辑中应被禁用）
        onDocumentStatusChange: async () => {},
        onSaveDocumentContent: async (id, documentId, content) => {
          await dom.agent.saveDocumentContent(id, documentId, content);
          detail = query.buildNovelDetail(db, novelId, outputDir);
        },
      })));
    };
    const settle = (run) => act(async () => { run(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    const q = (selector) => container.querySelector(selector);
    const button = (label) => [...container.querySelectorAll('button')].find((node) => node.textContent.trim() === label);
    const click = async (node) => {
      if (!node) throw new Error('找不到要点击的按钮');
      await act(async () => node.click());
    };
    const textarea = () => q('.chapter-document-editor textarea');
    const type = (value) => act(async () => {
      Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, 'value').set.call(textarea(), value);
      textarea().dispatchEvent(new dom.Event('input', { bubbles: true }));
    });
    // 派发快捷键并返回默认行为是否被阻止
    const shortcut = async (init) => {
      let prevented = null;
      await act(async () => {
        const event = new dom.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
        dom.window.dispatchEvent(event);
        prevented = event.defaultPrevented;
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      return prevented;
    };
    const label = () => q('.chapter-document-header .card-label').textContent;
    const statusLine = () => q('.chapter-editor-status').textContent;
    const out = {};

    await render();
    out.initial = { edit: !!button('编辑正文'), prose: q('.prose-content').textContent, regen: !!button('重新生成'), label: label() };

    // 入口禁用：已发布 / 文件缺失（各给出原因）
    documentStore.setDocumentStatus(novelId, firstDocument.id, 'published');
    await render();
    out.published = { disabled: button('编辑正文').disabled, title: button('编辑正文').title };
    documentStore.setDocumentStatus(novelId, firstDocument.id, 'draft');
    renameSync(filePath, filePath + '.bak');
    await render();
    out.missing = { disabled: button('编辑正文').disabled, title: button('编辑正文').title, placeholder: container.querySelector('.viewcard .dim').textContent };
    renameSync(filePath + '.bak', filePath);
    await render();
    out.restored = { disabled: button('编辑正文').disabled, title: button('编辑正文').title };

    // 进入编辑：正文填入输入框，「重新生成」隐藏、状态下拉禁用，定时器按设置间隔启动
    await click(button('编辑正文'));
    Object.assign(globalThis, realTimers);
    out.editing = {
      value: textarea().value,
      regen: !!button('重新生成'),
      statusDisabled: q('.chapter-document-status select').disabled,
      intervalMs,
      statusLine: statusLine(),
      saveDisabled: button('保存').disabled,
      finish: q('.chapter-editor-actions .primary').textContent,
      label: label(),
      banner: !!q('.chapter-draft-banner'),
    };

    await type('作者改写的第一章。');
    out.dirty = {
      statusLine: statusLine(),
      saveDisabled: button('保存').disabled,
      finish: q('.chapter-editor-actions .primary').textContent,
      banner: !!q('.chapter-draft-banner'),
      requests: requests.length,
    };

    // 自动保存到点：真实写入文件与库（保存会新建修订版本）；随后详情刷新 → 字数标签更新、状态行「已保存」
    await settle(() => { tick(); });
    await render();
    // 请求只看「哪本小说 / 哪一章 / 什么内容」——正文 ID 与版本号是库内标识，不进断言字面量
    const brief = (list) => list.map((request) => ({
      id: request.id,
      document: documentStore.getDocument(request.documentId)?.chapterId === first ? '第一章' : '第二章',
      content: request.content,
    }));
    const currentText = () => readFileSync(documentStore.getDocumentByChapter(first).filePath, 'utf8');
    out.autosave = {
      requests: brief(requests),
      file: currentText(),
      label: label(),
      statusLine: statusLine(),
    };

    // ⌘S / Ctrl+S 立即保存并阻止默认行为；没有未保存修改时不发请求
    await type('作者改写的第一章，再补一句。');
    const metaPrevented = await shortcut({ key: 's', metaKey: true });
    const ctrlPrevented = await shortcut({ key: 'S', ctrlKey: true });
    await render();
    const afterShortcuts = requests.length;
    const idlePrevented = await shortcut({ key: 's', metaKey: true });
    out.shortcut = {
      metaPrevented,
      ctrlPrevented,
      idlePrevented,
      file: currentText(),
      label: label(),
      noChangeNoRequest: requests.length === afterShortcuts,
    };

    // 空白正文：不保存并提示；补回内容后恢复
    await type('');
    out.blank = {
      alerts: [...container.querySelectorAll('[role="alert"]')].map((node) => node.textContent),
      saveDisabled: button('保存').disabled,
      requests: requests.length,
    };
    await type('作者改写的第一章，再补一句。');
    out.blankRecovered = { saveDisabled: button('保存').disabled, alerts: container.querySelectorAll('[role="alert"]').length };

    // 保存失败：给出原因、修改保留；重试成功后清除
    await type('保存失败也要留下的修改。');
    failSave = true;
    await settle(() => button('保存').click());
    out.failed = {
      alert: q('.chapter-editor-error')?.textContent ?? null,
      value: textarea().value,
      statusLine: statusLine(),
      file: currentText(),
      finish: q('.chapter-editor-actions .primary').textContent,
    };
    failSave = false;
    await settle(() => button('保存').click());
    await render();
    out.retried = { alert: q('.chapter-editor-error') ?? null, file: currentText(), label: label() };

    // 「完成」：没有未保存修改时直接退出编辑
    await click(button('完成'));
    out.finished = {
      editor: !!textarea(),
      prose: q('.prose-content').textContent,
      regen: !!button('重新生成'),
      statusDisabled: q('.chapter-document-status select').disabled,
      label: label(),
    };
    const beforeLeave = requests.length;

    // 离开编辑器（切到另一章）时自动保存未保存的修改
    await click(button('编辑正文'));
    await type('离开前没有手动保存的修改。');
    await render({ kind: 'outline', outlineNodeId: second });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    const leftRequests = requests.length;
    await render({ kind: 'outline', outlineNodeId: first });
    out.left = {
      requests: leftRequests - beforeLeave,
      file: currentText(),
      editor: !!textarea(),
      prose: q('.prose-content').textContent,
      banner: !!q('.chapter-draft-banner'),
    };

    // 离开时保存失败：修改保留在草稿仓，回到本章时章卡横幅提示，可继续编辑
    const beforeLost = requests.length;
    failSave = true;
    await click(button('编辑正文'));
    await type('离开时没能保存的修改。');
    await render({ kind: 'outline', outlineNodeId: second });
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
    out.lostOtherChapter = { banner: !!q('.chapter-draft-banner') };
    await render({ kind: 'outline', outlineNodeId: first });
    out.lostBanner = {
      text: q('.chapter-draft-banner')?.textContent ?? null,
      role: q('.chapter-draft-banner')?.getAttribute('role') ?? null,
      prose: q('.prose-content').textContent,
    };
    failSave = false;
    await click(button('继续编辑'));
    out.continued = { value: textarea().value, banner: !!q('.chapter-draft-banner') };
    await settle(() => button('保存并完成').click());
    await render();
    out.recovered = { editor: !!textarea(), banner: !!q('.chapter-draft-banner'), prose: q('.prose-content').textContent, file: currentText() };
    out.finalRequests = requests.length - beforeLost;

    await act(async () => root.unmount());
    await dom.happyDOM.close();
    db.close();
    process.stdout.write(JSON.stringify(out));
  `;
  const proc = Bun.spawn([process.execPath, "--eval", script], {
    cwd: fileURLToPath(new URL("../../..", import.meta.url)),
    env: { ...process.env, EDIT_PROBE_DIR: dir }, stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  expect(stderr).toBe("");
  expect(exit).toBe(0);
  return JSON.parse(stdout) as Record<string, unknown>;
}

const EDITED = "作者改写的第一章，再补一句。";
const FINAL = "离开时没能保存的修改。";

// 状态行的快捷键文案按平台（macOS ⌘S / 其他 Ctrl+S），断言用 saveShortcutLabel 同源推导
const shortcutLabel = saveShortcutLabel(navigator.platform);

test("章卡内编辑正文：入口按状态禁用、自动保存与保存快捷键写回文件和库、失败保留、离开自动保存", async () => {
  const dir = mkdtempSync(join(tmpdir(), "novel-chapter-editor-"));
  try {
    const result = await runProbe(dir);
    expect(result.initial).toEqual({
      edit: true, prose: "旧正文", regen: true, label: "正文 · 第 1 版 · 约 3 字",
    });
    expect(result.published).toEqual({
      disabled: true,
      title: "已发布的正文不可编辑；把正文状态改为「定稿」后可编辑",
    });
    expect(result.missing).toEqual({
      disabled: true,
      title: "正文文件缺失或已被移动，无法编辑",
      placeholder: "（正文文件缺失或已被移动）",
    });
    expect(result.restored).toEqual({ disabled: false, title: "修改本章正文：自动暂存，⌘S / Ctrl+S 立即暂存" });

    expect(result.editing).toEqual({
      value: "旧正文",
      regen: false,
      statusDisabled: true,
      intervalMs: 120_000,
      statusLine: `已保存3 字自动保存每 2 分钟 · ${shortcutLabel} 立即保存`,
      saveDisabled: true,
      finish: "完成",
      label: "正文 · 第 1 版 · 约 3 字 · 编辑中",
      banner: false,
    });
    expect(result.dirty).toEqual({
      statusLine: `有未保存的修改9 字自动保存每 2 分钟 · ${shortcutLabel} 立即保存`,
      saveDisabled: false,
      finish: "保存并完成",
      banner: false,
      requests: 0,
    });
    // 自动保存到点：一次请求写回文件与库，字数与状态行同步更新
    expect(result.autosave).toEqual({
      requests: [{ id: "edit-ui", document: "第一章", content: "作者改写的第一章。" }],
      file: "作者改写的第一章。",
      label: "正文 · 第 2 版 · 约 9 字 · 编辑中",
      statusLine: expect.stringContaining("已保存"),
    });
    expect(result.shortcut).toEqual({
      metaPrevented: true,
      ctrlPrevented: true,
      // 没有未保存修改时：仍阻止默认行为，但不发请求
      idlePrevented: true,
      file: EDITED,
      label: `正文 · 第 3 版 · 约 ${EDITED.length} 字 · 编辑中`,
      noChangeNoRequest: true,
    });
    // 空白正文不保存
    expect(result.blank).toEqual({
      alerts: ["正文不能为空，暂不保存。"],
      saveDisabled: true,
      requests: expect.any(Number),
    });
    expect((result.blank as { requests: number }).requests).toBe(2);
    // 补回的内容与上一次保存的一致：草稿变干净，错误提示消失、保存按钮禁用（无东西可存）
    expect(result.blankRecovered).toEqual({ saveDisabled: true, alerts: 0 });
    expect(result.failed).toEqual({
      alert: "保存失败：输出目录不可写（修改已保留，可重试）",
      value: "保存失败也要留下的修改。",
      statusLine: expect.stringContaining("有未保存的修改"),
      file: EDITED,
      finish: "保存并完成",
    });
    expect(result.retried).toEqual({ alert: null, file: "保存失败也要留下的修改。", label: "正文 · 第 4 版 · 约 12 字 · 编辑中" });
    expect(result.finished).toEqual({
      editor: false,
      prose: "保存失败也要留下的修改。",
      regen: true,
      statusDisabled: false,
      label: "正文 · 第 4 版 · 约 12 字",
    });
    expect(result.left).toEqual({
      requests: 1,
      file: "离开前没有手动保存的修改。",
      editor: false,
      prose: "离开前没有手动保存的修改。",
      banner: false,
    });
    expect(result.lostOtherChapter).toEqual({ banner: false });
    expect(result.lostBanner).toEqual({
      text: "有未保存的修改未能保存：输出目录不可写。继续编辑",
      role: "alert",
      // 磁盘上仍是上一次成功保存的内容
      prose: "离开前没有手动保存的修改。",
    });
    expect(result.continued).toEqual({ value: FINAL, banner: false });
    expect(result.recovered).toEqual({ editor: false, banner: false, prose: FINAL, file: FINAL });
    // 失败一次 + 恢复后成功一次
    expect(result.finalRequests).toBe(2);

    // 子进程已退出：直接核对库与文件的最终状态——当前正文为新修订版本，旧版文件保留可回溯
    const db = openDatabase(join(dir, "test.db"));
    try {
      const entry = buildNovelDetail(db, "edit-ui", join(dir, "output")).documents[0]!;
      expect(entry).toMatchObject({ content: FINAL, wordCount: FINAL.length, status: "draft" });
      expect(readFileSync(join(dir, "output", "第一章.md"), "utf8")).toBe("旧正文");
      expect(readFileSync(buildNovelDetail(db, "edit-ui", join(dir, "output")).documents[0]!.filePath, "utf8")).toBe(FINAL);
      expect(readFileSync(join(dir, "output", "第二章.md"), "utf8")).toBe("第二章旧正文");
    } finally {
      db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("章卡评分展示：生成后显示评分，手动编辑保存后评分消失且不再展示", async () => {
  const dir = mkdtempSync(join(tmpdir(), "novel-style-score-"));
  const script = `
    import { Window } from 'happy-dom';
    import { openDatabase } from '../agent/src/state/db';
    import { NovelStore } from '../agent/src/state/novel-store';
    import { OutlineStore } from '../agent/src/state/outline-store';
    import { DocumentStore } from '../agent/src/state/document-store';
    import { StyleReferenceStore } from '../agent/src/state/style-reference-store';
    import * as query from '../agent/src/query';
    import { writeDocumentArtifact } from '../agent/src/output/document-writer';
    import { resetEditDrafts } from './src/components/chapter-writing/edit-drafts';
    const dir = process.env.EDIT_PROBE_DIR;
    const outputDir = dir + '/output';
    const db = openDatabase(dir + '/test.db');
    const novelId = 'style-ui';
    new NovelStore(db).createNovel({ id: novelId, name: '评分之书' });
    const outlines = new OutlineStore(db);
    outlines.saveOutlineTree(novelId, [{ name: '部', summary: '梗概', acts: [{ name: '幕', summary: '梗概', keyPlotPoints: ['点'] }] }]);
    const actNode = outlines.listOutlineNodes(novelId).find((node) => node.node.type === 'act');
    const [chapter] = outlines.saveChapters(novelId, actNode.id, [{ name: '第一章', summary: '开场' }]);
    // 启用一份参考文风 + 一份带评分的正文（模拟生成时审校给出 83 分）
    const styleStore = new StyleReferenceStore(db);
    styleStore.addStyleReference(novelId, { name: '样本', content: '文风文本。' });
    const documentStore = new DocumentStore(db);
    const filePath = outputDir + '/' + writeDocumentArtifact('第一章.md', '生成时的正文。', outputDir);
    documentStore.saveChapterDocument(novelId, chapter.id, filePath, 7, 83);
    resetEditDrafts();

    const dom = new Window({ url: 'http://localhost' });
    Object.assign(globalThis, { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true });
    const { act, createElement } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { PreviewPane } = await import('./src/components/PreviewPane');
    dom.agent = {
      getSettings: async () => ({ settings: { autosaveIntervalMinutes: 2 } }),
      saveDocumentContent: async (id, documentId, content) => query.saveDocumentContent(db, id, documentId, content, outputDir),
      onMessage: () => () => {}, onExit: () => () => {}, start: async () => {}, stop: async () => {},
    };
    // 截获自动保存定时器（本用例只走手动保存）
    globalThis.setInterval = () => 1;
    globalThis.clearInterval = () => {};

    const container = dom.document.createElement('div');
    dom.document.body.append(container);
    const root = createRoot(container);
    let detail = query.buildNovelDetail(db, novelId, outputDir);
    const render = async () => {
      detail = query.buildNovelDetail(db, novelId, outputDir);
      await act(async () => root.render(createElement(PreviewPane, {
        detail, loading: false, error: null, selection: { kind: 'outline', outlineNodeId: chapter.id },
        onSaveDocumentContent: async (id, documentId, content) => {
          await dom.agent.saveDocumentContent(id, documentId, content);
          detail = query.buildNovelDetail(db, novelId, outputDir);
        },
      })));
    };
    const label = () => container.querySelector('.chapter-document-header .card-label').textContent;
    const button = (text) => [...container.querySelectorAll('button')].find((node) => node.textContent.trim() === text);
    const out = {};

    await render();
    out.generated = { label: label(), enabled: !!button('编辑正文') };

    // 停用唯一的参考文风样本 → 评分不再展示（避免看到旧分数误以为仍在按文风审校）
    styleStore.updateStyleReference(styleStore.listStyleReferences(novelId)[0].id, { enabled: false });
    await render();
    out.disabledStyle = { label: label() };
    styleStore.updateStyleReference(styleStore.listStyleReferences(novelId)[0].id, { enabled: true });
    await render();

    // 手动编辑并保存 → 评分清空，章卡只剩字数
    await act(async () => button('编辑正文').click());
    const textarea = () => container.querySelector('.chapter-document-editor textarea');
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, 'value').set.call(textarea(), '作者手动改写的正文。');
      textarea().dispatchEvent(new dom.Event('input', { bubbles: true }));
    });
    // 有未保存修改时主按钮文案是「保存并完成」
    await act(async () => {
      container.querySelector('.chapter-editor-actions .primary').click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await render();
    out.edited = { label: label() };
    out.storedStyleScore = query.buildNovelDetail(db, novelId, outputDir).documents[0].styleScore;

    await act(async () => root.unmount());
    await dom.happyDOM.close();
    db.close();
    process.stdout.write(JSON.stringify(out));
  `;
  try {
    const proc = Bun.spawn([process.execPath, "--eval", script], {
      cwd: fileURLToPath(new URL("../../..", import.meta.url)),
      env: { ...process.env, EDIT_PROBE_DIR: dir }, stdout: "pipe", stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
    ]);
    expect(stderr).toBe("");
    expect(exit).toBe(0);
    const result = JSON.parse(stdout) as Record<string, unknown>;
    expect(result.generated).toEqual({ label: "正文 · 第 1 版 · 约 7 字 · 文风评分 83 分", enabled: true });
    // 停用样本后不显示评分
    expect(result.disabledStyle).toEqual({ label: "正文 · 第 1 版 · 约 7 字" });
    // 手动改写后评分被清空（库内 null）+ 章卡不再显示；保存新建人工修订版本（第 2 版）
    expect(result.storedStyleScore).toBeNull();
    expect(result.edited).toEqual({ label: "正文 · 第 2 版 · 约 10 字" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
