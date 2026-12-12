import { describe, expect, test } from "bun:test";
import {
  canHaveChildKind,
  isStageOfKind,
  stagesForKind,
  WORKFLOW_CHILD_KINDS,
  WORKFLOW_STAGES,
} from "./workflow-instance";

describe("剧情走向工作流实例契约", () => {
  test("create 在 conflict 与 outline 之间包含 plot_direction 阶段", () => {
    const stages = stagesForKind("create");
    expect(stages.indexOf("plot_direction")).toBe(stages.indexOf("conflict") + 1);
    expect(stages.indexOf("outline")).toBe(stages.indexOf("plot_direction") + 1);
    expect(isStageOfKind("create", "plot_direction")).toBe(true);
  });

  test("剧情子实例阶段固定为 mode → compose → persist，且无后代", () => {
    expect(stagesForKind("plot-direction")).toEqual(["mode", "compose", "persist"]);
    expect(WORKFLOW_STAGES["plot-direction"]).toEqual(["mode", "compose", "persist"]);
    expect(WORKFLOW_CHILD_KINDS["plot-direction"]).toEqual([]);
  });

  test("仅 create 允许挂剧情子实例，其他根与子类型均拒绝", () => {
    expect(canHaveChildKind("create", "plot-direction")).toBe(true);
    for (const parent of ["plan-chapters", "regen-outline", "polish-character"] as const) {
      expect(canHaveChildKind(parent, "plot-direction")).toBe(false);
    }
    expect(canHaveChildKind("outline", "plot-direction")).toBe(false);
    expect(canHaveChildKind("plot-direction", "outline")).toBe(false);
  });
});
