import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { novelDetailSchema } from "@novel/shared";
import { PlotDirectionProfile } from "./library/ReadOnlyProfiles";
import { StructureTreePanel } from "./StructureTreePanel";

const direction = {
  opening: "停航通知贴出的早晨，女儿在旧船票上认出父亲的笔迹。",
  trajectory: "她沿票根追查父亲最后一趟航程，从怀疑弃家出走到查明救人遇难。",
  ending: "她接受父亲已死，接过船桨，送完最后一班客人。",
  keyFrames: ["票根日期晚于报案日。", "获救乘客交出救生哨。"],
  constraints: [
    { kind: "must" as const, text: "出现旧船票" },
    { kind: "must_not" as const, text: "父亲复活" },
  ],
};

function detail(withDirection: boolean, constraints: typeof direction.constraints = direction.constraints) {
  return novelDetailSchema.parse({
    novel: {
      id: "n1", name: "渡口", pinned: false, favorite: false,
      createdAt: "", updatedAt: "",
      genre: "悬疑", narrativePov: "第三人称限知", audience: ["情感向悬疑读者"],
      coreConflict: { origin: "失踪", impact: "决裂", idealResolution: "告别" },
      chapterLengthMin: null, chapterLengthMax: null,
    },
    worldview: { background: { geography: "雾港" }, taboos: ["不可出现现代科技"] },
    plotDirection: withDirection ? { ...direction, constraints } : null,
    characters: [], migrations: [], migrationVersions: [], outlineNodes: [],
    documents: [], foreshadows: [], locations: [], styleReferences: [],
  });
}

describe("剧情走向书库只读展示", () => {
  test("结构树在未采集时隐藏剧情走向，有正式记录时紧随世界观", () => {
    const hidden = renderToStaticMarkup(<StructureTreePanel detail={detail(false)} loading={false} error={null}
      selection={null} onSelect={() => {}} />);
    expect(hidden).not.toContain("剧情走向");

    const shown = renderToStaticMarkup(<StructureTreePanel detail={detail(true)} loading={false} error={null}
      selection={{ kind: "plot-direction" }} onSelect={() => {}} />);
    expect(shown).toContain("剧情走向");
    const groups = Array.from(shown.matchAll(/<section class="structure-group[^"]*" aria-label="([^"]+)"/gu), match => match[1]);
    expect(groups.slice(0, 4)).toEqual(["小说信息", "世界观", "剧情走向", "地点"]);
    // 与大组并列的独立叶节点：不能出现编辑/刷新入口
    expect(shown).not.toContain("重新生成剧情走向");
    expect(shown).not.toContain("编辑剧情走向");
  });

  test("预览用可读屏的图标标示约束方向，无约束时显示空态", () => {
    const markup = renderToStaticMarkup(<PlotDirectionProfile direction={detail(true).plotDirection!} />);
    expect(markup).toContain(direction.opening);
    expect(markup).toContain(direction.trajectory);
    expect(markup).toContain(direction.ending);
    expect(markup).toContain("01");
    expect(markup).toContain(direction.keyFrames[0]!);
    expect(markup).toMatch(/<svg[^>]*class="[^"]*lucide-circle-check[^"]*"[^>]*aria-label="必须出现"/u);
    expect(markup).toMatch(/<svg[^>]*class="[^"]*lucide-ban[^"]*"[^>]*aria-label="绝对不能出现"/u);
    expect(markup).not.toMatch(/>[^<]*(必须出现|绝对不能出现)[^<]*</u);
    expect(markup).toContain("父亲复活");

    const empty = renderToStaticMarkup(
      <PlotDirectionProfile direction={detail(true, []).plotDirection!} />,
    );
    expect(empty).toContain("未设置约束");
  });
});
