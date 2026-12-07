import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("暂存后离开仍须确认，放弃和提交分别携带编辑会话及问题状态", async () => {
  const script = `
    import { Window } from 'happy-dom';
    const dom = new Window({ url: 'http://localhost' });
    Object.assign(globalThis, { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true });
    const { act, createElement } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { ChapterRevisionEditor, requestChapterEditorLeave } =
      await import('./src/components/chapter-writing/ChapterRevisionEditor');
    const calls = [];
    let saves = 0;
    dom.agent = {
      getSettings: async () => ({ settings: { autosaveIntervalMinutes: 60 } }),
      editDocumentRevision: async (request) => {
        calls.push(request);
        if (request.action === 'stage') return { id: 'temporary', revision: 2 };
        return null;
      },
    };
    const host = dom.document.createElement('div');
    dom.document.body.append(host);
    const root = createRoot(host);
    const draft = { id: 'base', content: '旧正文。', issues: [{ id: 'q17', status: 'closed', description: '伏笔未回收' }] };
    const render = key => act(async () => root.render(createElement(ChapterRevisionEditor, {
      key, novelId: 'novel', document: draft, onSaved: () => saves++, onFinished: () => {},
    })));
    const button = (name) => [...host.querySelectorAll('button')].find(item => item.textContent === name);
    const input = async (text) => act(async () => {
      const element = host.querySelector('textarea');
      Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, 'value').set.call(element, text);
      element.dispatchEvent(new dom.Event('input', { bubbles: true }));
    });
    const click = async (element) => act(async () => { element.click(); await Promise.resolve(); });
    await render('discard');
    await input('更改正文。');
    await click(button('暂存'));
    await click(host.querySelector('input[type=checkbox]'));
    const staged = host.querySelector('[role=status]').textContent;
    let leave;
    await act(async () => { leave = requestChapterEditorLeave(); });
    await click(button('继续编辑'));
    const stay = await leave;
    await act(async () => { leave = requestChapterEditorLeave(); });
    await click(button('放弃修订'));
    const discarded = await leave;
    await render('commit');
    await click(host.querySelector('input[type=checkbox]'));
    await click(button('保存修订'));
    await act(async () => root.unmount());
    await dom.happyDOM.close();
    console.log(JSON.stringify({ calls, saves, staged, stay, discarded }));
  `;
  const process = Bun.spawn([globalThis.process.execPath, "--eval", script], {
    cwd: fileURLToPath(new URL("../../..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited,
  ]);
  expect(code, stderr).toBe(0);
  const result = JSON.parse(stdout);
  expect(result.staged).toContain("有待提交的修订");
  expect(result.stay).toBeFalse();
  expect(result.discarded).toBeTrue();
  expect(result.saves).toBe(1);
  expect(result.calls.map(({ action }: { action: string }) => action)).toEqual(["stage", "discard", "stage", "commit"]);
  expect(result.calls[0].text).toBe("更改正文。");
  expect(result.calls[0].sessionId).toBe(result.calls[1].sessionId);
  expect(result.calls[2].text).toBe("旧正文。");
  expect(result.calls[3]).toMatchObject({ baseId: "base", revisionId: "temporary", fixedIds: ["q17"] });
});
