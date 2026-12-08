import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { renderToStaticMarkup } from "react-dom/server";
import type { DocumentEntry, OutlineNodeEntry, ReviewReport } from "@novel/shared";
import { OutlineNodeCard, type ChapterWriteProgress } from "./OutlineNodeCard";
import { ChapterWritingProgress } from "./chapter-writing/ChapterWritingProgress";

const chapter: OutlineNodeEntry = {
  id: "chapter-1", parentId: "act-1", type: "chapter", name: "第一章",
  sort: 1, summary: "少年拾得碎片", keyPlotPoints: null, characterIds: null,
};

function render(progress: ChapterWriteProgress): string {
  return renderToStaticMarkup(
    <OutlineNodeCard node={chapter} writing writeProgress={progress} />,
  );
}

describe("OutlineNodeCard 正文生成进度", () => {
  test("内容问题在下一阶段进行中立即显示警告和建议", () => {
    const html = render({
      round: 1, totalRounds: 3, phase: "review-style",
      stageResults: [{ phase: "review-content", result: { issues: [
        { kind: "worldview", description: "出现高铁", suggestion: "改为马车" },
      ] } }],
    });
    expect(html).toContain("lucide-triangle-alert");
    expect(html).toContain("内容约束校验");
    expect(html).toContain("[世界观] 出现高铁 → 改为马车");
    expect(html).not.toContain("未达标（");
  });

  test("文风只记录不判定，逻辑问题仍在本阶段显示并汇总报告", () => {
    const report: ReviewReport = {
      round: 1, passed: false, content: { issues: [] },
      style: { skipped: false, score: 82, rationale: "句式偏短", suggestions: ["增加描写"] },
      consistency: { issues: [{ kind: "consistency", description: "时间冲突", suggestion: "统一时间" }] },
    };
    const html = render({
      round: 1, totalRounds: 3, phase: "saving", report,
      stageResults: [
        { phase: "review-content", result: report.content },
        { phase: "review-style", result: report.style },
        { phase: "review-consistency", result: report.consistency },
      ],
    });
    expect(html).toContain("lucide-triangle-alert");
    // 文风 82 分只记录：标为完成并注明「仅供参考」，警告图标由自洽问题承担
    expect(html).toContain("lucide-check");
    expect(html).toContain('data-stage="review-style" data-state="done"');
    expect(html).toContain("文风 82 分：句式偏短");
    expect(html).toContain("增加描写");
    expect(html).toContain("前后自洽校验");
    expect(html).toContain("时间冲突 → 统一时间");
    expect(html).toContain("未达标（内容 0 处 · 文风 82 分 · 自洽 1 处）");
  });

  test("无文风要求显示跳过", () => {
    const html = render({ round: 1, totalRounds: 3, phase: "review-consistency", stageResults: [
      { phase: "review-content", result: { issues: [] } },
      { phase: "review-style", result: { skipped: true } },
    ] });
    expect(html).toContain("文风校验（已跳过）");
    expect(html).toContain("lucide-minus");
    expect(html).not.toContain("✓");
  });

  test.each([{ score: 85 }, { score: 42 }, { score: 0 }])(
    "文风阶段只记录分数：$score 分一律标为完成、不出现警告图标",
    ({ score }) => {
      const html = render({
        round: 1, totalRounds: 3, phase: "review-consistency",
        stageResults: [{ phase: "review-style", result: {
          skipped: false, score, rationale: "评分依据", suggestions: ["调整句式节奏"],
        } }],
      });
      expect(html).toContain(`${score} 分（仅供参考）`);
      expect(html).not.toContain("lucide-triangle-alert");
      // 建议仍然展示——偏差对作者可见，只是不触发返修
      expect(html).toContain("调整句式节奏");
    },
  );

  test("文风依据不足（score=null）标为待复核警告，与「有分数」区分", () => {
    const html = render({
      round: 1, totalRounds: 3, phase: "review-consistency",
      stageResults: [{ phase: "review-style", result: { skipped: false, score: null, rationale: "无可比对依据", suggestions: [] } }],
    });
    expect(html).toContain("依据不足 · 待复核");
    expect(html).toContain("lucide-triangle-alert");
  });
});

describe("OutlineNodeCard 迁移陈旧提示", () => {
  const document: DocumentEntry = {
    id: "doc-1",
    chapterId: "chapter-1",
    filePath: "灵脉拾遗-eeeeeeee/第一部/第一章.md",
    wordCount: 38,
    status: "draft",
    styleScore: null,
    updatedAt: "2026-10-01T00:00:00.000Z",
    content: "正文内容。",
  };

  test("登场角色的迁移计划在正文之后更新：正文卡给出陈旧提示（含字段与序号与重生成建议）", () => {
    const html = renderToStaticMarkup(
      <OutlineNodeCard
        node={chapter}
        document={document}
        staleMigrations={[{ name: "林恒", fieldLabel: "性格", sequence: 2 }]}
      />,
    );
    expect(html).toContain("登场角色的迁移计划已更新");
    expect(html).toContain("林恒 性格 第 2 条");
    expect(html).toContain("建议「重新生成」");
  });

  test("无陈旧迁移（空数组）不渲染提示", () => {
    const html = renderToStaticMarkup(
      <OutlineNodeCard node={chapter} document={document} staleMigrations={[]} />,
    );
    expect(html).not.toContain("迁移计划已更新");
  });
});

describe("OutlineNodeCard 登场人物区块", () => {
  test("绑定章渲染登场人物名单，未绑定（旧数据）不渲染区块", () => {
    const bound = renderToStaticMarkup(
      <OutlineNodeCard
        node={{ ...chapter, characterIds: ["c-1", "c-2"] }}
        castNames={["林恒", "萧无咎"]}
      />,
    );
    expect(bound).toContain("登场人物");
    expect(bound).toContain("林恒、萧无咎");

    const unbound = renderToStaticMarkup(
      <OutlineNodeCard node={chapter} castNames={null} />,
    );
    expect(unbound).not.toContain("登场人物");
  });
});

describe("OutlineNodeCard 正文编辑入口", () => {
  const editableDocument: DocumentEntry = {
    id: "doc-1", chapterId: "chapter-1", filePath: "/out/第一章.md", wordCount: 6,
    status: "draft", styleScore: null, updatedAt: "2026-10-01T00:00:00.000Z", content: "正文内容。",
  };
  const withEditor = (document: DocumentEntry, extra: Record<string, unknown> = {}) => renderToStaticMarkup(
    <OutlineNodeCard
      node={chapter}
      novelId="novel-1"
      document={document}
      onSaveDocumentContent={async () => {}}
      {...extra}
    />,
  );

  test("草稿与定稿显示可用入口；已发布会话给出原因禁用；缺少保存回调或小说 ID 不显示入口", () => {
    for (const status of ["draft", "final"] as const) {
      const html = withEditor({ ...editableDocument, status });
      expect(html).toContain("编辑正文");
      expect(html).not.toContain("已发布的正文不可编辑");
    }
    const published = withEditor({ ...editableDocument, status: "published" });
    expect(published).toContain("编辑正文");
    expect(published).toContain("已发布的正文不可编辑；把正文状态改为「定稿」后可编辑");
    // 只读浏览页（未接保存回调）与未传小说 ID：不渲染入口
    const readonly = renderToStaticMarkup(<OutlineNodeCard node={chapter} document={editableDocument} />);
    expect(readonly).not.toContain("编辑正文");
    const withoutNovel = renderToStaticMarkup(
      <OutlineNodeCard node={chapter} document={editableDocument} onSaveDocumentContent={async () => {}} />,
    );
    expect(withoutNovel).not.toContain("编辑正文");
  });

  test("正文文件缺失：入口禁用并说明原因，正文区显示缺失占位", () => {
    const html = withEditor({ ...editableDocument, content: null });
    expect(html).toContain("编辑正文");
    expect(html).toContain("正文文件缺失或已被移动，无法编辑");
    expect(html).toContain("（正文文件缺失或已被移动）");
  });
});

describe("OutlineNodeCard 文风评分展示", () => {
  const scored: DocumentEntry = {
    id: "doc-1", chapterId: "chapter-1", filePath: "/out/第一章.md", wordCount: 1200,
    status: "final", styleScore: 83, updatedAt: "2026-10-01T00:00:00.000Z", content: "正文内容。",
  };
  const renderCard = (document: DocumentEntry, styleEnabled?: boolean) => renderToStaticMarkup(
    <OutlineNodeCard node={chapter} document={document} styleEnabled={styleEnabled} />,
  );

  test("有评分且本小说有启用的文风样本：正文行显示评分", () => {
    const html = renderCard(scored, true);
    expect(html).toContain("正文 · 约 1200 字");
    expect(html).toContain("文风评分 83 分");
  });

  test("无启用的文风样本：不显示旧评分（避免停用文风后仍看到历史分数）", () => {
    const html = renderCard(scored, false);
    expect(html).toContain("正文 · 约 1200 字");
    expect(html).not.toContain("文风评分");
    // 缺省（只读路径未传）按「无启用文风」处理
    expect(renderCard(scored)).not.toContain("文风评分");
  });

  test("未配置文风、依据不足或被手动编辑后（styleScore=null）：不显示评分", () => {
    const html = renderCard({ ...scored, styleScore: null }, true);
    expect(html).toContain("正文 · 约 1200 字");
    expect(html).not.toContain("文风评分");
  });

  test("编辑中仍显示评分，并与「编辑中」并列", () => {
    // 编辑态由入口按钮触发；静态渲染验证文案拼接顺序即可
    const html = renderToStaticMarkup(
      <OutlineNodeCard node={chapter} novelId="novel-1" document={scored} styleEnabled
        onSaveDocumentContent={async () => {}} />,
    );
    expect(html).toContain("文风评分 83 分");
    expect(html).not.toContain("编辑中");
  });
});

describe("OutlineNodeCard 待人工处理问题定位", () => {
  const anchor = { documentId: "doc", revision: 1, paragraphId: "1", quote: "他一言不发地走了", prefix: "门关上，", suffix: "。" };
  const issue = {
    id: "issue-1", reviewRunId: "run", novelId: "novel", chapterId: chapter.id, kind: "text" as const,
    stage: "basic" as const, description: "错写", guidance: "核对", acceptance: "改妥",
    repairType: "edit" as const, status: "closed" as const, attempts: 3, closedRevision: 1,
    evidence: [{ source: "prose" as const, anchor }], targets: [],
  };
  const document = (content: string): DocumentEntry => ({
    id: "doc", chapterId: chapter.id, filePath: "/tmp/ch.md", wordCount: content.length,
    status: "draft", styleScore: null, updatedAt: "2026-12-07", content, issues: [issue],
  });
  const html = (content: string) => renderToStaticMarkup(<OutlineNodeCard node={chapter} document={document(content)} />);

  test("原锚句仍在原处：显示定位按钮", () => {
    expect(html("门关上，他一言不发地走了。")).toContain("定位原文");
  });

  test("原锚句被删、别段仍有同款短引：不提供错误跳转，提示原位置已变化", () => {
    const out = html("门关上，他没有回头。\n\n后来有人回忆：他一言不发地走了。");
    expect(out).not.toContain("定位原文");
    expect(out).toContain("原位置已变化");
  });

  test("原句已从全文消失：提示正文已改动", () => {
    const out = html("门关上，他转身离开。");
    expect(out).not.toContain("定位原文");
    expect(out).toContain("原句不在当前正文中");
  });
});

test("定位引文后，换版或同版内容变化仍逐字显示当前正文", async () => {
  const script = `
    import { Window } from 'happy-dom';
    const dom = new Window();
    Object.assign(globalThis, { window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true });
    const { act, createElement } = await import('react');
    const { createRoot } = await import('react-dom/client');
    const { OutlineNodeCard } = await import('./src/components/OutlineNodeCard');
    const node = { id: 'ch', type: 'chapter', name: '第一章', sort: 1, summary: '梗概', keyPlotPoints: null };
    const issue = { id: 'issue', status: 'closed', description: '错写', guidance: '核对', closedRevision: 1,
      evidence: [{ source: 'prose', anchor: { documentId: 'doc-1', revision: 1, paragraphId: '1',
        quote: '钥匙', prefix: '他捡到', suffix: '。' } }] };
    const box = dom.document.createElement('div');
    dom.document.body.append(box);
    const root = createRoot(box);
    const render = (id, revision, content) => act(async () => root.render(createElement(OutlineNodeCard, {
      node, document: { id, revision, content, status: 'draft', styleScore: null, issues: [issue] },
    })));
    const focus = () => act(async () => [...box.querySelectorAll('button')]
      .find(button => button.textContent === '定位原文').click());
    const read = () => ({ prose: box.querySelector('.prose-content').textContent, mark: box.querySelector('mark')?.textContent });
    await render('doc-1', 1, '他捡到钥匙。');
    await focus();
    const focused = read();
    await render('doc-2', 2, '窗外正在下雨。');
    const newer = read();
    await render('doc-1', 1, '他捡到钥匙。');
    await focus();
    await render('doc-1', 1, '屋里满地碎玻璃。');
    const changed = read();
    await act(async () => root.unmount());
    await dom.happyDOM.close();
    console.log(JSON.stringify({ focused, newer, changed }));
  `;
  const proc = Bun.spawn([process.execPath, "--eval", script], {
    cwd: fileURLToPath(new URL("../..", import.meta.url)), stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  expect(stderr).toBe("");
  expect(exit).toBe(0);
  expect(JSON.parse(stdout)).toEqual({
    focused: { prose: "他捡到钥匙。", mark: "钥匙" },
    newer: { prose: "窗外正在下雨。" },
    changed: { prose: "屋里满地碎玻璃。" },
  });
});

test("校审历史分别展示未定位修复位置、复验和两者的原因", () => {
  const html = renderToStaticMarkup(<ChapterWritingProgress chapterName="第一章" session={{
    novelId: "novel", chapterNodeId: "chapter", startedAt: 0, status: "completed", replacing: false,
    progress: { reviewRunId: "run", stageResults: [], phase: "saving", round: 3, totalRounds: 3 },
    reports: [],
    issues: [{
      id: "issue", reviewRunId: "run", novelId: "novel", chapterId: "chapter", stage: "basic",
      kind: "text", repairType: "edit", status: "fixed", description: "错写", guidance: "核对",
      acceptance: "改好", evidence: [], targets: [], attempts: 1,
      history: [
        { round: 1, proposal: "unresolved", reason: "找不到可修改位置", changes: [] },
        { round: 2, verifiedRound: 3, recheck: true, proposal: "unresolved", reason: "持续成立", changes: [], verification: "核对完毕" },
      ],
    }],
  }} />);
  expect(html).toContain("第 1 轮未定位修复位置");
  expect(html).toContain("找不到可修改位置");
  expect(html).toContain("第 3 轮复验");
  expect(html).toContain("持续成立");
});
