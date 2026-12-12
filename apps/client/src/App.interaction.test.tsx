import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

/**
 * 真 App/书库/弹窗联动，仅替换 Electron IPC；独立进程避免 ReactDOM 的 DOM 检测缓存串扰。
 * 无条件刷新目标详情、遗漏当前小说刷新或接纳切换前的迟到响应，均应被这些场景捕获。
 * 写作偏好入口自 2026-11-28 起在选中小说后的操作组（顶栏与书库整页同源）。
 */
async function probe(body: string, env: Record<string, string> = {}): Promise<Record<string, unknown>> {
  const script = `
    import { Window } from 'happy-dom';
    const dom = new Window({ url: 'http://localhost' });
    Object.assign(globalThis, { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true });
    const { act, createElement } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { App } = await import('./src/App');
    const scenario = process.env.PREFS_SCENARIO;
    const novels = ['A', 'B'].map(id => ({
      id, name: '小说' + id, pinned: false, favorite: false,
      createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z',
    }));
    let saved = false;
    let finishRefresh;
    const infoEdits = [];
    // DOC_SCORE：带评分正文场景（章卡评分展示 / 手动编辑后清空）只在该场景种数据
    const DOC_SCORE = process.env.DOC_SCORE;
    const detail = id => ({
      novel: { ...novels.find(n => n.id === id), genre: null, narrativePov: null, audience: null,
        coreConflict: null, chapterLengthMin: null, chapterLengthMax: null },
      worldview: null, plotDirection: null, characters: [], migrations: [], migrationVersions: [], foreshadows: [],
      outlineNodes: DOC_SCORE ? [{ id: 'ch-' + id, parentId: null, type: 'chapter', name: '第一章',
        sort: 1, summary: '剧情', keyPlotPoints: null, characterIds: null }] : [],
      documents: DOC_SCORE ? [{ id: 'doc-' + id, chapterId: 'ch-' + id, filePath: '/tmp/第一章.md',
        wordCount: 7, status: 'draft', styleScore: Number(DOC_SCORE),
        updatedAt: '2026-10-01T00:00:00.000Z', content: '生成时的正文。' }] : [],
      styleReferences: DOC_SCORE ? [{ id: 'sr-1', name: '样本', content: '文风文本。', enabled: true }] : [],
      locations: [{ id: 'loc-' + id, name: '地点' + id + (saved && id === 'A' ? '更新' : ''),
        description: '定位' }],
    });
    const lastNovelWrites = [];
    let onMessage;
    dom.agent = {
      isAutostart: () => false, autoSelectNovelId: () => null, isSettingsOpen: () => false,
      listNovels: async () => novels,
      getNovelDetail: async id => {
        // 保存后对 A 的刷新挂起：切换场景用它模拟「切换前发出的迟到响应」
        if (scenario === 'switch' && saved && id === 'A') {
          return new Promise(resolve => { finishRefresh = () => resolve(detail(id)); });
        }
        return detail(id);
      },
      setWritingPrefs: async id => { saved = true; return novels.find(n => n.id === id); },
      // 手动编辑保存：只回字数（详情不回全量，App 需自行清空评分）
      saveDocumentContent: async (novelId, documentId, content) => ({
        // 探针是模板字符串：须写 \\s，否则送进探针的正则退化成 /s/（只删字母 s）
        id: documentId, wordCount: content.replace(/\\s/g, '').length,
      }),
      getSettings: async () => ({ settings: { autosaveIntervalMinutes: 2, theme: 'system' } }),
      setNovelCreationParams: async (id, patch) => {
        infoEdits.push({ id, patch });
        return novels.find(n => n.id === id);
      },
      getUiState: async () => ({ lastNovelId: process.env.RESTORE_ID || null }),
      setLastNovelId: async id => { lastNovelWrites.push(id); return { lastNovelId: id }; },
      onMessage: callback => { onMessage = callback; return () => {}; }, onExit: () => () => {}, stop: async () => {},
      // 关窗协调：未触发关闭询问时（本文件用例不覆盖关窗）只提供订阅
      onCloseRequested: () => () => {}, resolveClose: async () => {},
    };
    const container = dom.document.createElement('div');
    dom.document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(createElement(App)));
    const select = async id => {
      await act(async () => container.querySelector('.novel-switcher-trigger').click());
      await act(async () => {
        [...container.querySelectorAll('.switcher-option')].find(n => n.textContent === '小说' + id).click();
      });
    };
    ${body}
    await act(async () => root.unmount());
    await dom.happyDOM.close();
    process.stdout.write(JSON.stringify({ ...result, lastNovelWrites }));
  `;
  const proc = Bun.spawn([process.execPath, "--eval", script], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  expect(stderr).toBe("");
  expect(exit).toBe(0);
  return JSON.parse(stdout) as Record<string, unknown>;
}

test.each(["current", "switch"] as const)(
  "保存写作偏好保持详情与选中小说一致：%s",
  async (scenario) => {
    const result = await probe(`
      await select('A');
      // 管理操作只作用于当前小说：写作偏好从选中后的操作组进入
      await act(async () => container.querySelector('.header-left .novel-actions [aria-label^="设置"]').click());
      await act(async () => container.querySelector('.dialog button.primary').click());
      if ('${scenario}' === 'switch') {
        await select('B');
        await act(async () => { if (finishRefresh) finishRefresh(); });
      }
      const result = {
        active: container.querySelector('.novel-switcher-trigger').textContent,
        tree: container.querySelector('.tree-pane').textContent,
        dialogClosed: container.querySelector('.dialog') === null,
      };
    `);
    expect(result.dialogClosed).toBe(true);
    if (scenario === "switch") {
      // 切换后迟到的 A 详情响应不得覆盖 B
      expect(result.active).toBe("小说B");
      expect(result.tree).toContain("地点B");
      expect(result.tree).not.toContain("地点A");
      expect(result.lastNovelWrites).toEqual(["A", "B"]);
    } else {
      // 保存后当前详情刷新（地点名带「更新」标记）
      expect(result.active).toBe("小说A");
      expect(result.tree).toContain("地点A更新");
      expect(result.tree).not.toContain("地点B");
      expect(result.lastNovelWrites).toEqual(["A"]);
    }
  },
);

test("小说信息可从结构返回，验证后保存且只提交编辑字段", async () => {
  const result = await probe(`
    await select('A');
    const preview = container.querySelector('.preview');
    const initiallyVisible = !!preview.querySelector('[aria-label="小说信息"]');
    await act(async () => container.querySelector('.tree-node[title="地点A"]').click());
    await act(async () => container.querySelector('.tree-node[title="小说信息"]').click());
    await act(async () => preview.querySelector('button').click());
    const enter = async (field, value) => act(async () => {
      const input = preview.querySelector('#novel-info-' + field);
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, value);
      input.dispatchEvent(new dom.Event('input', { bubbles: true }));
    });
    const save = () => act(async () => preview.querySelector('button[type="submit"]').click());
    await enter('pov', '第三人称限知');
    await enter('origin', '线索遗失');
    await save();
    const incomplete = preview.querySelector('[role="alert"]')?.textContent;
    const writesBeforeValid = infoEdits.length;
    await enter('impact', '主角失去同伴信任');
    await enter('idealResolution', '查明真相');
    await save();
    const result = { initiallyVisible, incomplete, writesBeforeValid, infoEdits, preview: preview.textContent };
  `);
  expect(result.initiallyVisible).toBe(true);
  expect(result.incomplete).toContain("填完核心冲突");
  expect(result.writesBeforeValid).toBe(0);
  expect(result.infoEdits).toEqual([{
    id: "A",
    patch: { narrativePov: "第三人称限知", coreConflict: { origin: "线索遗失", impact: "主角失去同伴信任", idealResolution: "查明真相" } },
  }]);
  expect(result.preview).toContain("第三人称限知");
  expect(result.preview).toContain("主角失去同伴信任");
});

test("已生成正文可切换状态，保存失败保留原值", async () => {
  const result = await probe(`
    const writes = [];
    let fail = false;
    dom.agent.getNovelDetail = async id => ({
      ...detail(id),
      outlineNodes: ['一', '二'].map((number, index) => ({
        id: number, parentId: null, type: 'chapter', name: '第' + number + '章', sort: index,
        summary: '章梗概', keyPlotPoints: null, characterIds: null,
      })),
      documents: [{ id: 'doc-a', chapterId: '一', filePath: 'one.md', wordCount: 2,
        content: '有稿', updatedAt: '2026-11-30', status: 'draft' }],
    });
    dom.agent.setDocumentStatus = async (...args) => {
      writes.push(args);
      if (fail) throw new Error('暂时不可写');
      return args[2];
    };
    await select('A');
    const chapter = number => act(async () => container.querySelector('.tree-node[title="第' + number + '章"]').click());
    const control = () => container.querySelector('.chapter-document-status select');
    const change = status => act(async () => {
      const select = control();
      select.value = status;
      select.dispatchEvent(new dom.Event('change', { bubbles: true }));
    });
    await chapter('二');
    const hiddenWithoutDocument = !control();
    await chapter('一');
    const choices = [...control().options].map(option => option.textContent);
    const initial = control().value;
    await change('final');
    const afterSave = control().value;
    fail = true;
    await change('published');
    const kept = control().value;
    const error = container.querySelector('.chapter-document-status [role="alert"]')?.textContent;
    fail = false;
    await change('published');
    const published = control().value;
    await chapter('二');
    await chapter('一');
    const afterSwitch = control().value;
    const result = { hiddenWithoutDocument, choices, initial, afterSave, kept, error, published, afterSwitch, writes };
  `);
  expect(result.hiddenWithoutDocument).toBe(true);
  expect(result.choices).toEqual(["草稿", "定稿", "已发布"]);
  expect(result.initial).toBe("draft");
  expect(result.afterSave).toBe("final");
  expect(result.kept).toBe("final");
  expect(result.error).toContain("暂时不可写");
  expect(result.published).toBe("published");
  expect(result.afterSwitch).toBe("published");
  expect(result.writes).toEqual([["A", "doc-a", "final"], ["A", "doc-a", "published"], ["A", "doc-a", "published"]]);
});

test("启动恢复上次选中的小说；记录已失效时不选中并清空记录", async () => {
  // 无记录：不自动选中，顶栏也没有管理操作
  const none = await probe(`
    const result = {
      active: container.querySelector('.novel-switcher-trigger').textContent,
      actions: container.querySelectorAll('.header-left .novel-actions').length,
      tree: container.querySelector('.tree-pane').textContent,
    };
  `);
  expect(none.active).toBe("选择小说");
  expect(none.actions).toBe(0);
  expect(none.tree).toContain("选择一本小说");
  expect(none.lastNovelWrites).toEqual([]);

  // 命中列表：自动选中并加载详情，顶栏出现该小说的操作
  const hit = await probe(`
    const result = {
      active: container.querySelector('.novel-switcher-trigger').textContent,
      actions: [...container.querySelectorAll('.header-left .novel-actions button')].map(b => b.getAttribute('aria-label')),
      tree: container.querySelector('.tree-pane').textContent,
    };
  `, { RESTORE_ID: "B" });
  expect(hit.active).toBe("小说B");
  expect(hit.tree).toContain("地点B");
  expect(hit.actions).toEqual([
    "重命名《小说B》", "置顶《小说B》", "收藏《小说B》",
    "设置《小说B》的写作偏好", "删除《小说B》",
  ]);
  // 恢复本身不写盘（避免启动即重复写同一记录）
  expect(hit.lastNovelWrites).toEqual([]);

  // 记录指向已删除的小说：不选中，并把记录清空
  const stale = await probe(`
    const result = {
      active: container.querySelector('.novel-switcher-trigger').textContent,
      actions: container.querySelectorAll('.header-left .novel-actions').length,
    };
  `, { RESTORE_ID: "已删除的小说" });
  expect(stale.active).toBe("选择小说");
  expect(stale.actions).toBe(0);
  expect(stale.lastNovelWrites).toEqual([null]);
});

test("正文手动编辑保存后原地清空文风评分：章卡不再显示旧分数", async () => {
  const result = await probe(
    `
    await select('A');
    const chapter = () => container.querySelector('.tree-node[title="第一章"]');
    const labelText = () => container.querySelector('.preview .card-label:nth-of-type(2)')?.textContent
      ?? [...container.querySelectorAll('.preview .card-label')].map(n => n.textContent).find(t => t.startsWith('正文'));
    await act(async () => chapter().click());
    const before = { label: labelText(), edit: !!([...container.querySelectorAll('.preview button')]
      .find(b => b.textContent.trim() === '编辑正文')) };
    await act(async () => [...container.querySelectorAll('.preview button')]
      .find(b => b.textContent.trim() === '编辑正文').click());
    await act(async () => {
      const input = container.querySelector('.chapter-document-editor textarea');
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, '作者手动改写的正文。');
      input.dispatchEvent(new dom.Event('input', { bubbles: true }));
    });
    await act(async () => container.querySelector('.chapter-editor-actions .primary').click());
    const result = { before, after: labelText(), scoreGone: !labelText().includes('文风评分') };
  `,
    { DOC_SCORE: "83" },
  );
  expect(result.before).toEqual({ label: "正文 · 约 7 字 · 文风评分 83 分", edit: true });
  // 保存链路把 style_score 置 NULL，App 原地更新时同步清空 → 章卡只剩字数
  expect(result.after).toBe("正文 · 约 10 字");
  expect(result.scoreGone).toBe(true);
});

test("旧宿主保存中的新输入续存到新正文版本，失败后可用当前 ID 重试", async () => {
  const result = await probe(`
    let active;
    const requests = [];
    const firstSave = Promise.withResolvers();
    const followUpSave = Promise.withResolvers();
    dom.agent.getNovelDetail = async id => {
      const loaded = detail(id);
      active ??= loaded.documents[0];
      return { ...loaded, documents: [active] };
    };
    dom.agent.saveDocumentContent = async (_novelId, documentId, content) => {
      requests.push({ documentId, content });
      if (requests.length === 1) await firstSave.promise;
      if (requests.length === 2) await followUpSave.promise;
      if (documentId !== active.id) throw new Error('正文已被替换');
      active = { ...active, id: 'version-' + requests.length, revision: requests.length + 1, content };
      return { id: active.id, revision: active.revision, wordCount: content.length };
    };
    const button = label => [...container.querySelectorAll('button')].find(b => b.textContent.trim() === label);
    const click = label => act(async () => button(label).click());
    const textarea = () => container.querySelector('textarea');
    const type = content => act(async () => {
      const input = textarea();
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, content);
      input.dispatchEvent(new dom.Event('input', { bubbles: true }));
    });
    await select('A');
    await click('第一章');
    await click('编辑正文');
    await type('第一份改写');
    await click('保存');
    await type('第一份改写。接着写了一句。');
    await act(async () => firstSave.resolve());
    const duringFollowUp = textarea().value;
    const followUp = requests.at(1);
    if (followUp) {
      await act(async () => followUpSave.reject(new Error('暂时不可写')));
    }
    const afterFailure = textarea().value;
    const error = container.querySelector('.chapter-editor-error')?.textContent;
    if (!button('保存').disabled) await click('保存');
    const result = { requests, duringFollowUp, afterFailure, error, finalContent: active.content };
  `, { DOC_SCORE: "83" });
  expect(result.duringFollowUp).toBe("第一份改写。接着写了一句。");
  expect(result.afterFailure).toBe("第一份改写。接着写了一句。");
  expect(result.error).toContain("暂时不可写");
  expect(result.requests).toEqual([
    { documentId: "doc-A", content: "第一份改写" },
    { documentId: "version-1", content: "第一份改写。接着写了一句。" },
    { documentId: "version-1", content: "第一份改写。接着写了一句。" },
  ]);
  expect(result.finalContent).toBe("第一份改写。接着写了一句。");
});

test("章卡先显示初稿，较晚到达的旧详情不会覆盖最终版", async () => {
  const result = await probe(`
    let generating = false;
    const responses = [];
    dom.agent.start = async () => { generating = true; };
    dom.agent.getNovelDetail = async id => {
      const loaded = detail(id);
      if (!generating) return { ...loaded, documents: [] };
      const pending = Promise.withResolvers();
      responses.push(revision => pending.resolve({
        ...loaded, documents: [{ ...loaded.documents[0], revision, id: 'version-' + revision,
          content: ['','初稿正文','修订稿正文','最终正文'][revision] }],
      }));
      return pending.promise;
    };
    await select('A');
    const click = label => act(async () => [...container.querySelectorAll('button')]
      .find(b => b.textContent.trim() === label).click());
    await click('第一章');
    await click('生成本章正文');
    const progress = (revision, phase) => act(async () => onMessage({ type: 'write-progress',
      chapterNodeId: 'ch-A', round: 1, totalRounds: 3, phase, revision, documentId: 'version-' + revision,
      reviewRunId: 'review' }));
    const prose = () => container.querySelector('.prose-content')?.textContent;
    await progress(1, 'review-basic');
    await act(async () => responses[0](1));
    const firstLanding = prose();
    await progress(2, 'review-verification');
    await progress(3, 'saving');
    await act(async () => onMessage({ type: 'run_finished', novelId: 'A' }));
    await act(async () => responses.at(-1)(3));
    const afterFinish = prose();
    await act(async () => { responses[1](2); responses[2](2); });
    const result = { firstLanding, afterFinish, afterLate: prose() };
  `, { DOC_SCORE: "83" });
  expect(result).toMatchObject({ firstLanding: "初稿正文", afterFinish: "最终正文", afterLate: "最终正文" });
});

test.each(["已有正文", "尚无初稿"])("放弃校审失败保留任务，成功立即解锁且重载仍可操作（%s）", async (scenario) => {
  const result = await probe(`
    const hasDocument = '${scenario}' === '已有正文';
    const availableAction = hasDocument ? '重新生成' : '生成本章正文';
    let active = true;
    let reviewId = 'review-A';
    let fail = true;
    let blockReload = false;
    let reload;
    const requests = [];
    dom.confirm = () => true;
    dom.agent.getNovelDetail = async id => {
      const data = detail(id);
      const loaded = { ...data, documents: hasDocument ? data.documents : [],
        chapterReviews: [{ id: reviewId, chapterId: 'ch-A', stage: hasDocument ? 'verify' : 'draft',
          active, round: 1, limit: 3, documentId: 'doc-A', issues: [] }] };
      if (blockReload) return new Promise(resolve => { reload = () => resolve(loaded); });
      return loaded;
    };
    dom.agent.abandonChapterReview = async (...args) => {
      requests.push(args);
      if (fail) { reviewId = 'replacement-review'; throw new Error('校审任务已更新，请刷新后重试'); }
      active = false;
      blockReload = true;
      return { runId: reviewId, chapterId: 'ch-A' };
    };
    const button = label => [...container.querySelectorAll('button')].find(b => b.textContent.trim() === label);
    const click = label => act(async () => button(label).click());
    const openChapter = () => click('第一章');
    await select('A');
    await openChapter();
    const initiallyLocked = !button(availableAction) && (!hasDocument || button('编辑正文').disabled);
    await click('放弃本次校审');
    const error = container.querySelector('.writing-recovery [role="alert"]')?.textContent;
    const lockedAfterFailure = !button(availableAction) && (!hasDocument || button('编辑正文').disabled);
    fail = false;
    await click('放弃本次校审');
    const immediately = {
      locked: hasDocument && button('编辑正文').disabled,
      canGenerate: Boolean(button(availableAction)),
      status: container.querySelector('.writing-status')?.textContent,
    };
    blockReload = false;
    await act(async () => reload?.());
    await select('B');
    await select('A');
    await openChapter();
    const reloaded = Boolean(button(availableAction));
    dom.agent.start = async () => { throw new Error('新任务无法启动'); };
    if (reloaded) {
      await click(availableAction);
      if (hasDocument) await click('开始重新生成');
    }
    const restartError = container.querySelector('.writing-current').textContent;
    const result = { initiallyLocked, error, lockedAfterFailure, immediately, reloaded, requests, restartError };
  `, { DOC_SCORE: "83" });
  expect(result.initiallyLocked).toBe(true);
  expect(result.error).toContain("校审任务已更新");
  expect(result.lockedAfterFailure).toBe(true);
  expect(result.immediately).toEqual({ locked: false, canGenerate: true, status: "已放弃校审" });
  expect(result.reloaded).toBe(true);
  expect(result.requests).toEqual([["A", "ch-A", "review-A"], ["A", "ch-A", "replacement-review"]]);
  expect(result.restartError).toContain("新任务无法启动");
});
