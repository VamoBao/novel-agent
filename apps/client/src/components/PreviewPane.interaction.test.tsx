import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";

test("生成进度使用协议中的会话阈值，并在后续消息中保留", async () => {
  // 丢失 IPC 阈值、改用详情设置或后续消息覆盖阈值，会使 92 分错误地通过。
  const probe = `
    import { Window } from 'happy-dom';
    import { agentMessageSchema, novelDetailSchema } from '@novel/shared';
    const dom = new Window({ url: 'http://localhost' });
    Object.assign(globalThis, { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true });
    const { act, createElement } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { PreviewPane } = await import('./src/components/PreviewPane');
    let onMessage;
    dom.agent = {
      onMessage: callback => { onMessage = callback; return () => {}; },
      onExit: () => () => {}, start: async () => {}, stop: async () => {},
    };
    const detail = novelDetailSchema.parse({
      novel: { id: 'n1', name: '小说', pinned: false, favorite: false,
        createdAt: '', updatedAt: '', stylePassScore: 80 },
      worldview: null, characters: [], migrations: [], migrationVersions: [],
      documents: [], foreshadows: [], locations: [], styleReferences: [],
      outlineNodes: [{ id: 'ch1', parentId: 'act1', type: 'chapter', name: '第一章',
        sort: 1, summary: '剧情', keyPlotPoints: null, characterIds: null }],
    });
    const container = dom.document.createElement('div');
    dom.document.body.append(container);
    const root = createRoot(container);
    await act(async () => root.render(createElement(PreviewPane, {
      detail, loading: false, error: null, selection: { kind: 'outline', outlineNodeId: 'ch1' },
    })));
    await act(async () => [...container.querySelectorAll('button')]
      .find(button => button.textContent.includes('生成本章正文')).click());
    const base = { type: 'write-progress', chapterNodeId: 'ch1', round: 1, totalRounds: 3 };
    await act(async () => onMessage(agentMessageSchema.parse({
      ...base, phase: 'review-style', stylePassScore: 95,
      stageResult: { phase: 'review-style', result: {
        skipped: false, score: 92, rationale: '节奏不符', suggestions: ['调整叙述节奏'],
      } },
    })));
    await act(async () => onMessage(agentMessageSchema.parse({ ...base, phase: 'review-consistency' })));
    const styleStep = container.querySelector('.writing-review[data-stage="review-style"]').textContent;
    const review = {round:1, passed:false, content:{issues:[{
      kind:"summary", description:"缺少交接", suggestion:"补写动作", acceptance:"明确接过钥匙的人",
      evidence:[{paragraph:2,quote:"手里的钥匙"}],
    }]}, consistency:{issues:[]}, style:{skipped:false,score:null,rationale:"依据不足",suggestions:[]} };
    const send = data => act(async () => onMessage(agentMessageSchema.parse({...base,...data})));
    await send({phase:"reviewing",report:review});
    await send({phase:"reviewing",round:2,report:{...review,round:2,rejected:true}});
    await send({phase:"saving",round:3,report:review,note:"已保留修前稿"});
    const savingLabel = container.querySelector(".writing-status").textContent;
    await act(async () => onMessage(agentMessageSchema.parse({type:"run_finished",novelId:"n1"})));
    const finishedLabel = container.querySelector(".writing-status").textContent;
    const stepCount = container.querySelectorAll(".writing-steps li").length;
    const reports = container.querySelector(".writing-reports").textContent;
    await act(async () => root.unmount());
    await dom.happyDOM.close();
    process.stdout.write(JSON.stringify({ styleStep, savingLabel, finishedLabel, stepCount, reports }));
  `;
  const proc = Bun.spawn([process.execPath, "--eval", probe], {
    cwd: fileURLToPath(new URL("../..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  expect(stderr).toBe("");
  expect(exit).toBe(0);
  const result = JSON.parse(stdout);
  expect(result.styleStep).toContain("文风校验");
  expect(result.styleStep).toContain("调整叙述节奏");
  expect(result.savingLabel).toBe("正在保存正文");
  expect(result.finishedLabel).toBe("已保存 · 待复核");
  expect(result.stepCount).toBe(3);
  expect(result.reports).toContain("本次保存第 1 轮稿件");
  expect(result.reports).toContain("已回退");
  expect(result.reports).toContain("第 2 段「手里的钥匙」");
});
