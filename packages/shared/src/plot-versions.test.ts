import { test, expect } from "bun:test";
import { plotState, savePlotDirectionSchema, samePlot } from "./plot-versions";

test("版本比较仅忽略首尾空白，首次保存必须显式提交空基版", () => {
  const direction = { opening: "始", trajectory: "中", ending: "终", keyFrames: ["甲", "乙"], constraints: [] };
  const request = { novelId: "a", baseVersion: 1, expectedOutlineVersion: null, direction, acknowledged: true as const };
  expect(savePlotDirectionSchema.parse(request)).toEqual(request);
  expect(savePlotDirectionSchema.parse({ ...request, baseVersion: null }).baseVersion).toBeNull();
  for (const patch of [{ acknowledged: false }, { baseVersion: 0 }, { baseVersion: undefined }, { expectedOutlineVersion: undefined }]) {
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
  expect(plotState(1, { origin: "unknown", plotVersion: null })).toBe("unknown");
  expect(plotState(1, { origin: "none", plotVersion: null })).toBe("outdated");
});
