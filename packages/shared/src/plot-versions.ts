import { z } from "zod";
import { plotDirectionSchema, type PlotDirection } from "./plot-direction";

const version = z.number().int().positive();
const novelId = z.string().min(1);
export const plotHistoryRequestSchema = z.strictObject({ novelId });
export const plotVersionRequestSchema = z.strictObject({ novelId, version });
export const plotSummarySchema = z.object({ version, createdAt: z.string() });
export const plotVersionSchema = plotSummarySchema.extend({ direction: plotDirectionSchema });
export const plotHistorySchema = z.array(plotSummarySchema);
export type PlotVersion = z.infer<typeof plotVersionSchema>;
export type PlotSummary = z.infer<typeof plotSummarySchema>;

export const savePlotDirectionSchema = z.strictObject({
  novelId, baseVersion: version.nullable(), expectedOutlineVersion: version.nullable(),
  direction: plotDirectionSchema, acknowledged: z.literal(true),
});
export type SavePlotDirection = z.infer<typeof savePlotDirectionSchema>;
export const plotSaveResultSchema = z.object({ changed: z.boolean(), saved: plotVersionSchema });
export type PlotSaveResult = z.infer<typeof plotSaveResultSchema>;

export const regenExpectationSchema = z.strictObject({
  plotVersion: version.nullable(), outlineVersion: version.nullable(),
  replaceRunId: z.string().min(1).optional(),
});
export type RegenExpectation = z.infer<typeof regenExpectationSchema>;

export const plotSourceSchema = z.discriminatedUnion("origin", [
  z.object({ origin: z.literal("generated"), plotVersion: version }),
  z.object({ origin: z.literal("baseline"), plotVersion: z.literal(1) }),
  z.object({ origin: z.enum(["unknown", "none"]), plotVersion: z.null() }),
]);
export type PlotSource = z.infer<typeof plotSourceSchema>;

export const plotCreationSchema = z.object({
  outlineVersion: version.nullable(),
  source: plotSourceSchema.nullable(),
  blockedReason: z.string().min(1).nullable(),
});
export type PlotCreation = z.infer<typeof plotCreationSchema>;

const outlineTaskSchema = z.object({
  id: z.string().min(1), kind: z.enum(["create", "regen-outline"]),
  action: z.enum(["resume", "replace", "finish"]),
});
export const outlineRecoverySchema = z.object({
  outlineVersion: version.nullable(),
  task: outlineTaskSchema,
});
export type OutlineTask = z.infer<typeof outlineTaskSchema>;

export const plotMetaSchema = plotSummarySchema.extend({
  outlineVersion: version.nullable(),
  source: plotSourceSchema.nullable(),
  state: z.enum(["noOutline", "current", "baseline", "outdated", "unknown"]),
  task: outlineTaskSchema.nullable(),
});
export type PlotMeta = z.infer<typeof plotMetaSchema>;

export function plotState(current: number, source: PlotSource | null): PlotMeta["state"] {
  if (!source) return "noOutline";
  if (source.origin === "unknown") return "unknown";
  if (source.plotVersion !== current) return "outdated";
  return source.origin === "baseline" ? "baseline" : "current";
}

export function samePlot(a: PlotDirection, b: PlotDirection): boolean {
  return JSON.stringify(plotDirectionSchema.parse(a)) === JSON.stringify(plotDirectionSchema.parse(b));
}
