import { test, expect } from "bun:test";
import { plotState, savePlotDirectionSchema, samePlot } from "./plot-versions";

test("版本比较仅忽略首尾空白，拒绝未确认或无基版保存", () => {
  const direction = { opening: "始", trajectory: "中", ending: "终", keyFrames: ["甲", "乙"], constraints: [] };
  const request = { novelId: "a", baseVersion: 1, expectedOutlineVersion: null, direction, acknowledged: true as const };
  expect(savePlotDirectionSchema.parse(request)).toEqual(request);
  for (const patch of [{ acknowledged: false }, { baseVersion: 0 }, { expectedOutlineVersion: undefined }]) {
    expect(savePlotDirectionSchema.safeParse({ ...request, ...patch }).success).toBe(false);
  }
  expect(samePlot(direction, { ...direction, ending: "终 " })).toBe(true);
  expect(samePlot(direction, { ...direction, keyFrames: ["乙", "甲"] })).toBe(false);
});

test("来源状态不依赖大纲编号", () => {
  expect(plotState(1, null)).toBe("noOutline");
  expect(plotState(1, { origin: "baseline", plotVersion: 1 })).toBe("baseline");
  expect(plotState(2, { origin: "baseline", plotVersion: 1 })).toBe("outdated");
  expect(plotState(2, { origin: "generated", plotVersion: 2 })).toBe("current");
  expect(plotState(3, { origin: "generated", plotVersion: 2 })).toBe("outdated");
  for (const origin of ["unknown", "none"] as const) expect(plotState(1, { origin, plotVersion: null })).toBe("unknown");
});
