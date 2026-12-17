import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { PlotDirection, Worldview } from "@novel/shared";
import { NumberedTextList } from "./NumberedTextList";
import { PlotDirectionProfile, WorldviewProfile } from "./ReadOnlyProfiles";

function rows(markup: string) {
  return Array.from(markup.matchAll(/<li><span aria-hidden="true">([^<]*)<\/span><p>([^<]*)<\/p><\/li>/gu), match => [match[1], match[2]] as const);
}

describe("书库只读编号列表", () => {
  test("按输入顺序渲染有序列表，编号从 01 起至少两位、三位完整显示", () => {
    const markup = renderToStaticMarkup(<NumberedTextList items={["丙", "甲", "乙"]} />);
    expect(markup.startsWith('<ol class="numbered-text-list"><li>')).toBe(true);
    expect(markup.endsWith("</ol>")).toBe(true);
    expect(rows(markup)).toEqual([["01", "丙"], ["02", "甲"], ["03", "乙"]]);

    const hundred = renderToStaticMarkup(
      <NumberedTextList items={Array.from({ length: 100 }, (_, index) => `第 ${index + 1} 条`)} />,
    );
    const list = rows(hundred);
    expect(list).toHaveLength(100);
    // 自绘编号全部对读屏隐藏：序号由 <ol> 的列表语义承担，不重复朗读
    expect(hundred.match(/<span aria-hidden="true">/gu)).toHaveLength(100);
    expect(list[8]).toEqual(["09", "第 9 条"]);
    expect(list[9]).toEqual(["10", "第 10 条"]);
    expect(list[10]).toEqual(["11", "第 11 条"]);
    expect(list[98]).toEqual(["99", "第 99 条"]);
    expect(list[99]).toEqual(["100", "第 100 条"]);
  });

  test("原文与手动换行保留，重复文案按原位置完整展示", () => {
    const items = ["第一行\n第二行", "重复的文案", "重复的文案", "ContinuousEnglishTextWithoutAnySpaces0123456789"];
    expect(rows(renderToStaticMarkup(<NumberedTextList items={items} />))).toEqual([
      ["01", "第一行\n第二行"], ["02", "重复的文案"], ["03", "重复的文案"],
      ["04", "ContinuousEnglishTextWithoutAnySpaces0123456789"],
    ]);
  });

  test("空列表不渲染，空态由调用方决定", () => {
    expect(renderToStaticMarkup(<NumberedTextList items={[]} />)).toBe("");
  });

  test("世界禁忌与关键帧经同一组件渲染", () => {
    const worldview: Worldview = { background: { geography: "雾港" }, taboos: ["记忆不能改变过去", "记忆不能凭空创造"] };
    const direction: PlotDirection = {
      opening: "停航", trajectory: "追查", ending: "告别",
      keyFrames: ["票根日期晚于报案日。", "获救乘客交出救生哨。"], constraints: [],
    };
    const taboos = renderToStaticMarkup(<WorldviewProfile worldview={worldview} />);
    const frames = renderToStaticMarkup(<PlotDirectionProfile direction={direction} />);
    expect(rows(taboos)).toEqual([["01", "记忆不能改变过去"], ["02", "记忆不能凭空创造"]]);
    expect(rows(frames)).toEqual([["01", "票根日期晚于报案日。"], ["02", "获救乘客交出救生哨。"]]);
    expect(taboos.match(/class="numbered-text-list"/gu)).toHaveLength(1);
    expect(frames.match(/class="numbered-text-list"/gu)).toHaveLength(1);
    expect(taboos + frames).not.toMatch(/worldview-rules|plot-direction-frames/u);
  });
});
