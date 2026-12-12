import { samePlot, type PlotDirection, type PlotMeta, type PlotVersion } from "@novel/shared";
import type { WorkflowInstance, WorkflowInstanceStore } from "./workflow-instance-store";

interface PlotInput {
  plotDirection?: PlotDirection | null;
  plotVersion?: number | null;
}

/** v33 已缓存的非空剧情只能来自第 1 版。内容相同的后续版仍是另一份依据。 */
export function usesCurrentPlot(input: PlotInput, current: PlotVersion | null): boolean {
  if (!input.plotDirection) return !current && input.plotVersion == null;
  return !!current && (input.plotVersion ?? 1) === current.version && samePlot(input.plotDirection, current.direction);
}

export function outlineTask(
  store: WorkflowInstanceStore, root: WorkflowInstance, current: PlotVersion | null,
): NonNullable<PlotMeta["task"]> {
  const kind = root.kind;
  if (kind !== "create" && kind !== "regen-outline") throw new Error("非大纲任务");
  const child = store.listChildren(root.id).find(row => row.kind === "outline");
  const saved = (child?.result as { save_tree?: unknown } | null)?.save_tree;
  const input = (root.result as { load_context?: PlotInput } | null)?.load_context;
  const stale = kind === "regen-outline" && input && !usesCurrentPlot(input, current);
  return { id: root.id, kind, action: saved ? "finish" : stale ? "replace" : "resume" };
}
