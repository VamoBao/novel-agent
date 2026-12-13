import type { Database } from "bun:sqlite";
import { samePlot, type PlotDirection, type PlotMeta, type PlotVersion } from "@novel/shared";
import type { WorkflowInstance, WorkflowInstanceStore } from "./workflow-instance-store";

interface PlotInput {
  plotDirection?: PlotDirection | null;
  plotVersion?: number | null;
}

interface OutlineBasis {
  outlineVersion: number | null;
  initialPartIds: string[];
}

// v33 的重生成快照有原部 ID，但没有大纲版本号。
type RegenBasis = PlotInput & Pick<OutlineBasis, "initialPartIds"> & Partial<Pick<OutlineBasis, "outlineVersion">>;

export function readOutlineBasis(db: Database, novelId: string): OutlineBasis {
  const parts = db.query<{ id: string; version: number }, [string]>(
    "SELECT id,version FROM outlines WHERE novel_id=? AND type='part' AND is_current_version=1 ORDER BY id",
  ).all(novelId);
  const outlineVersion = parts[0]?.version ?? null;
  if (parts.some(part => part.version !== outlineVersion)) throw new Error("当前大纲版本不唯一");
  return { outlineVersion, initialPartIds: parts.map(part => part.id) };
}

/** v33 已缓存的非空剧情只能来自第 1 版。内容相同的后续版仍是另一份依据。 */
function usesCurrentPlot(input: PlotInput, current: PlotVersion | null): boolean {
  if (!input.plotDirection) return !current && input.plotVersion == null;
  return !!current && (input.plotVersion ?? 1) === current.version && samePlot(input.plotDirection, current.direction);
}

export function regenBasisError(input: RegenBasis, plot: PlotVersion | null, outline: OutlineBasis): string | undefined {
  if (!usesCurrentPlot(input, plot)) return "剧情走向已更新";
  if ((input.outlineVersion !== undefined && input.outlineVersion !== outline.outlineVersion)
    || JSON.stringify(input.initialPartIds) !== JSON.stringify(outline.initialPartIds)) {
    return "大纲版本已变更";
  }
}

export function outlineTask(
  store: WorkflowInstanceStore, root: WorkflowInstance, plot: PlotVersion | null, outline: OutlineBasis,
): NonNullable<PlotMeta["task"]> & { staleReason?: string } {
  const kind = root.kind;
  if (kind !== "create" && kind !== "regen-outline") throw new Error("非大纲任务");
  const child = store.listChildren(root.id).find(row => row.kind === "outline");
  const saved = (child?.result as { save_tree?: unknown } | null)?.save_tree;
  const input = (root.result as { load_context?: RegenBasis } | null)?.load_context;
  const staleReason = !saved && kind === "regen-outline" && input ? regenBasisError(input, plot, outline) : undefined;
  return {
    id: root.id, kind, action: saved ? "finish" : staleReason ? "replace" : "resume",
    ...(staleReason ? { staleReason } : {}),
  };
}
