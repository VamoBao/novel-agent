import { generateObject } from "ai";
import { z } from "zod";
import {
  applyPlotDirectionPolish,
  coreConflictSchema,
  emptyPlotDirectionDraft,
  PLOT_DIRECTION_MODE_LABELS,
  plotDirectionDraftSchema,
  plotDirectionGenerationOutputSchema,
  plotDirectionModeFromLabel,
  plotDirectionModeSchema,
  plotDirectionPolishOutputSchema,
  plotDirectionSchema,
  plotDirectionToDraft,
  worldviewSchema,
  type PlotDirection,
  type PlotDirectionAction,
  type PlotDirectionAnswer,
  type PlotDirectionDraft,
  type PlotDirectionMode,
} from "@novel/shared";
import { model } from "../../../providers/agent-model";
import type { UiChannel } from "../../../ui/channel";
import { currentAbortSignal, currentCancellation } from "../../../agents/cancellation";
import { runAgentActivity } from "../../../agents/activity";
import { ModelOutputError, type WorkflowContext } from "../../../agents/workflow-context";
import type { NovelStore } from "../../../state/novel-store";
import type { WorldviewStore } from "../../../state/worldview-store";
import type { PlotDirectionStore } from "../../../state/plot-direction-store";
import {
  GENERATE_SYSTEM_PROMPT,
  POLISH_SYSTEM_PROMPT,
  generationPrompt,
  polishPrompt,
  type PlotDirectionCreationSnapshot,
} from "./prompts";

export type { PlotDirectionCreationSnapshot } from "./prompts";

/** 检查点里的同书设定快照：显式重试同一次请求时原样复用，不重新读库 */
const snapshotSchema = z.strictObject({
  genre: z.string().nullable(),
  audience: z.array(z.string()).nullable(),
  coreConflict: coreConflictSchema,
  worldview: worldviewSchema,
});

const requestSchema = z.strictObject({
  action: z.enum(["generate", "polish"]),
  form: plotDirectionDraftSchema,
  description: z.string(),
  original: plotDirectionDraftSchema.nullable(),
  snapshot: snapshotSchema,
});

/**
 * compose 阶段的检查点（每次整体替换）：
 * - editing：方式、描述与最近一次已保存的表单（允许不完整）；
 * - requesting：调模型前的完整请求快照，恢复时只提供重试/返回编辑，不自动计费重发；
 * - review：合法候选与操作前的原稿，恢复时直接回填、零模型调用。
 *
 * operation 单调递增，用于拒绝过期回调覆盖新稿。
 */
export const plotDirectionCheckpointSchema = z.strictObject({
  version: z.literal(1),
  state: z.enum(["editing", "requesting", "review"]),
  operation: z.number().int().min(0),
  mode: plotDirectionModeSchema,
  form: plotDirectionDraftSchema,
  description: z.string(),
  original: plotDirectionDraftSchema.nullable(),
  request: requestSchema.optional(),
  candidate: plotDirectionDraftSchema.optional(),
});
export type PlotDirectionCheckpoint = z.infer<typeof plotDirectionCheckpointSchema>;

export interface PlotDirectionAgentOptions {
  channel: UiChannel;
  novelId: string;
  novelStore: NovelStore;
  worldviewStore: WorldviewStore;
  plotDirectionStore: PlotDirectionStore;
}

export interface PlotDirectionDelivery {
  novelId: string;
  skipped?: true;
}

/** 跳过时直接交付初选结果。填写或生成时继续 compose、persist。 */
export async function runPlotDirectionChild(
  child: WorkflowContext,
  options: PlotDirectionAgentOptions,
): Promise<PlotDirectionDelivery> {
  const initialMode = await child.runStage<PlotDirectionMode | "skip">("mode", {}, async () => {
    options.channel.notify("跳过后，AI 将根据已有设定自行构思剧情。你可以稍后在书库中添加剧情走向。");
    const picked = await options.channel.askSelect("如何确定剧情走向？", [
      PLOT_DIRECTION_MODE_LABELS.manual,
      PLOT_DIRECTION_MODE_LABELS.generate,
      "跳过",
    ]);
    if (picked === "跳过") return "skip";
    const mode = plotDirectionModeFromLabel(picked);
    if (!mode) throw new Error(`无法识别的剧情走向方式：${picked}`);
    return mode;
  });

  if (initialMode === "skip") return { novelId: options.novelId, skipped: true };

  const direction = await child.runStage<PlotDirection>("compose", {}, () => composePlotDirection(child, options, initialMode));
  const alreadySaved = child.stageResult("persist") !== undefined;
  const delivery = child.runStageTx("persist", {}, () => {
    options.plotDirectionStore.saveOnce(options.novelId, direction);
    return { novelId: options.novelId };
  });
  // 等正式记录和阶段结果一起提交后再展示，命中缓存不重复发送。
  if (!alreadySaved) options.channel.present({ kind: "plot-direction", direction });
  return delivery;
}

/** 当前检查点；缺失返回 undefined，损坏显式报错（不拿猜测值恢复） */
function readCheckpoint(child: WorkflowContext): PlotDirectionCheckpoint | undefined {
  const raw = child.store.require(child.id).checkpoint;
  if (raw === null || raw === undefined) return undefined;
  const parsed = plotDirectionCheckpointSchema.safeParse(raw);
  if (!parsed.success) {
    throw new Error(
      `剧情走向检查点损坏，无法恢复：${parsed.error.issues[0]?.message ?? "结构不合法"}`,
    );
  }
  return parsed.data;
}

/** 写入检查点：只允许操作序号不倒退（旧请求的迟到结果不得覆盖新稿） */
function writeCheckpoint(child: WorkflowContext, checkpoint: PlotDirectionCheckpoint): void {
  const latest = readCheckpoint(child);
  if (latest && latest.operation > checkpoint.operation) {
    throw new Error("剧情走向已有更新的操作，过期结果已丢弃");
  }
  child.store.update(child.writeToken, { checkpoint });
}

function editingCheckpoint(
  state: Pick<PlotDirectionCheckpoint, "mode" | "form" | "description" | "original" | "operation">,
): PlotDirectionCheckpoint {
  return {
    version: 1,
    state: "editing",
    operation: state.operation,
    mode: state.mode,
    form: structuredClone(state.form),
    description: state.description,
    original: state.original === null ? null : structuredClone(state.original),
  };
}

function reviewCheckpoint(
  state: Pick<PlotDirectionCheckpoint, "mode" | "form" | "description" | "original" | "operation">,
): PlotDirectionCheckpoint {
  return {
    ...editingCheckpoint(state),
    state: "review",
    candidate: structuredClone(state.form),
  };
}

function issueText(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.map(String).join(".") || "表单"}：${issue.message}`)
    .join("；");
}

/** 生成与润色共用的同书设定快照；新书缺失关键设定时停止并说明原因 */
function loadSnapshot(options: PlotDirectionAgentOptions): PlotDirectionCreationSnapshot {
  const novel = options.novelStore.getNovel(options.novelId);
  if (!novel) throw new Error(`小说不存在：${options.novelId}`);
  const worldview = options.worldviewStore.getWorldview(options.novelId)?.worldview;
  if (!worldview) {
    throw new Error("本书世界观尚未确认，无法生成或润色剧情走向；请先完成世界观设定，或改用手动填写。");
  }
  if (!novel.coreConflict) {
    throw new Error("本书核心冲突尚未确认，无法生成或润色剧情走向；请先确认核心冲突，或改用手动填写。");
  }
  return {
    genre: novel.genre,
    audience: novel.audience,
    coreConflict: novel.coreConflict,
    worldview,
  };
}

async function askDirection(
  channel: UiChannel,
  state: {
    mode: PlotDirectionMode;
    form: PlotDirectionDraft;
    description: string;
    original: PlotDirectionDraft | null;
    actions: PlotDirectionAction[];
    notice?: string;
  },
): Promise<PlotDirectionAnswer> {
  currentCancellation()?.throwIfCancelled();
  return channel.askPlotDirection({
    type: "plot-direction",
    prompt: "填写剧情走向（提交后可在书库编辑）",
    mode: state.mode,
    form: structuredClone(state.form),
    description: state.description,
    original: state.original === null ? null : structuredClone(state.original),
    actions: state.actions,
    ...(state.notice === undefined ? {} : { notice: state.notice }),
  });
}

/** 可重入的表单循环；每次从最新检查点恢复，确认提交才把完整终稿交给阶段结果 */
async function composePlotDirection(
  child: WorkflowContext,
  options: PlotDirectionAgentOptions,
  initialMode: PlotDirectionMode,
): Promise<PlotDirection> {
  const restored = readCheckpoint(child);
  let mode = restored?.mode ?? initialMode;
  let form = restored ? structuredClone(restored.form) : emptyPlotDirectionDraft();
  let description = restored?.description ?? "";
  let original = restored?.original ?? null;
  let operation = restored?.operation ?? 0;
  let pending = restored?.state === "requesting" ? restored : undefined;
  let notice: string | undefined;

  for (;;) {
    currentCancellation()?.throwIfCancelled();

    if (pending) {
      const answer = await askDirection(options.channel, {
        mode: pending.mode,
        form: pending.form,
        description: pending.description,
        original: pending.original,
        actions: ["retry", "saveDraft", "switchMode"],
        notice: "上次请求没有保存结果：可以重试同一次请求，或返回编辑。",
      });
      if (answer.action === "retry") {
        if (!pending.request) throw new Error("剧情走向请求快照缺失，无法重试；请返回编辑");
        const direction = await performRequest(options, pending.request);
        mode = pending.mode;
        description = pending.request.description;
        original = pending.request.original;
        form = plotDirectionToDraft(direction);
        const checkpoint = reviewCheckpoint({ mode, form, description, original, operation: pending.operation });
        writeCheckpoint(child, checkpoint);
        pending = undefined;
        notice = "上次请求的结果已恢复，可继续编辑、润色或提交。";
        continue;
      }
      if (answer.action === "saveDraft") {
        mode = pending.mode;
        description = answer.description;
        original = pending.original;
        form = structuredClone(answer.form);
        writeCheckpoint(child, editingCheckpoint({ mode, form, description, original, operation: pending.operation }));
        pending = undefined;
        notice = "已暂存。";
        continue;
      }
      if (answer.action === "switchMode") {
        mode = answer.mode;
        form = structuredClone(pending.form);
        description = pending.description;
        original = pending.original;
        writeCheckpoint(child, editingCheckpoint({ mode, form, description, original, operation: pending.operation }));
        pending = undefined;
        notice = `已切换为「${PLOT_DIRECTION_MODE_LABELS[mode]}」。`;
        continue;
      }
      notice = "当前只能重试上次请求或返回编辑。";
      continue;
    }

    const actions: PlotDirectionAction[] = ["saveDraft", "switchMode", "polish", "submit"];
    if (mode === "generate") actions.push("generate");
    if (original) actions.push("restore");
    const currentNotice = notice;
    notice = undefined;
    const answer = await askDirection(options.channel, {
      mode, form, description, original, actions,
      ...(currentNotice === undefined ? {} : { notice: currentNotice }),
    });

    switch (answer.action) {
      case "saveDraft": {
        form = structuredClone(answer.form);
        description = answer.description;
        writeCheckpoint(child, editingCheckpoint({ mode, form, description, original, operation }));
        notice = "已暂存。";
        break;
      }
      case "switchMode": {
        mode = answer.mode;
        writeCheckpoint(child, editingCheckpoint({ mode, form, description, original, operation }));
        notice = `已切换为「${PLOT_DIRECTION_MODE_LABELS[mode]}」。`;
        break;
      }
      case "restore": {
        if (!original) {
          notice = "当前没有可恢复的原稿。";
          break;
        }
        form = structuredClone(original);
        original = null;
        writeCheckpoint(child, editingCheckpoint({ mode, form, description, original, operation }));
        notice = "已恢复上次 AI 操作前的内容。";
        break;
      }
      case "generate": {
        const snapshot = loadSnapshot(options);
        operation += 1;
        const request = {
          action: "generate" as const,
          form: structuredClone(answer.form),
          description: answer.description,
          original: structuredClone(answer.form),
          snapshot,
        };
        writeCheckpoint(child, {
          version: 1,
          state: "requesting",
          operation,
          mode,
          form: request.form,
          description: request.description,
          original: request.original,
          request,
        });
        const candidate = await performRequest(options, request);
        form = plotDirectionToDraft(candidate);
        description = answer.description;
        original = request.original;
        writeCheckpoint(child, reviewCheckpoint({ mode, form, description, original, operation }));
        notice = "剧情走向已生成，可继续编辑、润色或提交。";
        break;
      }
      case "polish": {
        const parsed = plotDirectionSchema.safeParse(answer.form);
        if (!parsed.success) {
          notice = `还不能润色：${issueText(parsed.error)}`;
          break;
        }
        const snapshot = loadSnapshot(options);
        description = answer.description ?? description;
        operation += 1;
        const request = {
          action: "polish" as const,
          form: plotDirectionToDraft(parsed.data),
          description,
          original: plotDirectionToDraft(parsed.data),
          snapshot,
        };
        writeCheckpoint(child, {
          version: 1,
          state: "requesting",
          operation,
          mode,
          form: answer.form,
          description,
          original: request.original,
          request,
        });
        const polished = await performRequest(options, request);
        form = plotDirectionToDraft(polished);
        original = request.original;
        writeCheckpoint(child, reviewCheckpoint({ mode, form, description, original, operation }));
        notice = "已润色，可继续编辑或提交。";
        break;
      }
      case "submit": {
        const parsed = plotDirectionSchema.safeParse(answer.form);
        if (!parsed.success) {
          notice = `还不能提交：${issueText(parsed.error)}`;
          break;
        }
        return parsed.data;
      }
      case "retry":
        notice = "没有待重试的请求；请继续编辑或提交。";
        break;
    }
  }
}

/** 执行一次已快照的结构化请求：生成或润色（显式重试与首次请求共用） */
async function performRequest(
  options: PlotDirectionAgentOptions,
  request: NonNullable<PlotDirectionCheckpoint["request"]>,
): Promise<PlotDirection> {
  if (request.action === "generate") {
    const generated = await runAgentActivity(
      { channel: options.channel, name: "生成剧情走向", input: request.description.slice(0, 2000) },
      async () => (await generateObject({
        model,
        system: GENERATE_SYSTEM_PROMPT,
        prompt: generationPrompt(request.description, request.form, request.snapshot),
        schema: plotDirectionGenerationOutputSchema,
        abortSignal: currentAbortSignal(),
      })).object,
    );
    return plotDirectionSchema.parse(generated);
  }
  const original = plotDirectionSchema.parse(request.form);
  return runAgentActivity(
    { channel: options.channel, name: "润色剧情走向", input: `润色当前剧情走向（${original.keyFrames.length} 个关键帧）` },
    async () => {
      const { object } = await generateObject({
        model,
        system: POLISH_SYSTEM_PROMPT,
        prompt: polishPrompt(original, request.snapshot),
        schema: plotDirectionPolishOutputSchema,
        abortSignal: currentAbortSignal(),
      });
      try {
        return applyPlotDirectionPolish(original, object);
      } catch (cause) {
        throw new ModelOutputError(cause instanceof Error ? cause.message : "润色结果不符合原稿要求", { cause });
      }
    },
  );
}

/** 阶段结果读取（父级在子实例完成后读取完整终稿；不入库时用于校验） */
export function readComposedPlotDirection(child: WorkflowContext): PlotDirection | undefined {
  return child.stageResult<PlotDirection>("compose");
}
