import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

/**
 * 润色结果的表单绑定：只应用本表单所绑定运行（runId）的结果。
 * 丢失绑定会让迟到的旧请求覆盖另一份表单——用户改了表单却拿回上一次润色的内容。
 */
async function probe(body: string): Promise<unknown> {
  const script = `
    import { Window } from 'happy-dom';
    const dom = new Window({ url: 'http://localhost' });
    Object.assign(globalThis, { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true });
    const { act, createElement } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { CharacterEditForm } = await import('./src/components/CharacterEditForm');
    let onMessage;
    const starts = [];
    dom.agent = {
      onMessage: callback => { onMessage = callback; return () => {}; },
      onExit: () => () => {},
      start: async options => { starts.push(options); },
      stop: async () => {},
    };
    const container = dom.document.createElement('div');
    dom.document.body.append(container);
    const root = createRoot(container);
    const form = { basicInfo: { name: '甲当归' }, core: { desire: 'a', fear: 'a', narrativeRole: '主角' },
      background: 'a', creationPurpose: 'a', endingDirection: 'a' };
    const character = { basicInfo: { name: '甲当归', gender: '男', appearance: '清瘦' },
      core: { desire: 'a', fear: 'a', narrativeRole: '主角' }, background: 'a', personality: '坚韧',
      characterGoal: '目标', creationPurpose: 'a', trajectory: '轨迹', endingDirection: 'a', relationships: '无' };
    ${body}
    await act(async () => root.unmount());
    await dom.happyDOM.close();
    process.stdout.write(JSON.stringify(result));
  `;
  const proc = Bun.spawn([process.execPath, "--eval", script], {
    cwd: fileURLToPath(new URL("../..", import.meta.url)),
    env: { ...process.env }, stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  expect(stderr).toBe("");
  expect(exit).toBe(0);
  return JSON.parse(stdout);
}

test("迟到的旧润色结果不覆盖本表单，只应用本次请求的结果", async () => {
  const result = await probe(`
    await act(async () => root.render(createElement(CharacterEditForm, {
      novelId: 'n1', hasWorldview: true, onSubmitted: () => {}, onCancel: () => {},
    })));
    const setValue = (value) => {
      const input = container.querySelector('input');
      const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, 'value').set;
      setter.call(input, value);
      input.dispatchEvent(new dom.Event('input', { bubbles: true }));
    };
    await act(async () => setValue('甲当归'));
    // 点「AI 润色」：表单绑定新的请求
    await act(async () => [...container.querySelectorAll('button')]
      .find(button => button.textContent.includes('AI 润色')).click());
    await act(async () => onMessage({ type: 'workflow-run', runId: 'new-run', novelId: 'n1' }));
    // 旧请求的结果迟到 —— 必须被丢弃
    await act(async () => onMessage({ type: 'polish-result', runId: 'old-run',
      character: { ...character, basicInfo: { ...character.basicInfo, name: '旧结果' } } }));
    const afterStale = container.querySelector('input').value;
    // 本次请求的结果 —— 必须应用
    await act(async () => onMessage({ type: 'polish-result', runId: 'new-run', character }));
    const afterCurrent = container.querySelector('input').value;
    const result = { afterStale, afterCurrent, starts };
  `) as { afterStale: string; afterCurrent: string; starts: unknown[] };
  expect(result.afterStale).toBe("甲当归");
  expect(result.afterCurrent).toBe("甲当归");
  expect(result.starts).toEqual([{ mode: "polish-character", novelId: "n1", formJson: expect.any(String) }]);
});

test("书库「重试角色润色」进入表单即以 resume 模式续跑该次运行", async () => {
  const result = await probe(`
    await act(async () => root.render(createElement(CharacterEditForm, {
      novelId: 'n1', hasWorldview: true, resumePolishRunId: 'saved-run',
      onSubmitted: () => {}, onCancel: () => {},
    })));
    await act(async () => onMessage({ type: 'polish-result', runId: 'saved-run', character }));
    const result = { starts, value: container.querySelector('input').value,
      polishing: !!container.querySelector('.hint') };
  `) as { starts: unknown[]; value: string; polishing: boolean };
  expect(result.starts).toEqual([{ mode: "resume", runId: "saved-run" }]);
  expect(result.value).toBe("甲当归");
  expect(result.polishing).toBe(false);
});
