import { getDefaultNovelStore } from "../state/novel-store";
import { WorkflowInstanceStore } from "../state/workflow-instance-store";
import type { UiChannel } from "../ui/channel";
import { characterSchema, type Character } from "@novel/shared";
import { createNovel } from "./create-novel";
import { planActChapters } from "./plan-act-chapters";
import { regenerateOutline } from "./regen-outline";
import { polishCharacter } from "./agents/character-polish-agent";
import type { WorkflowRunNotice } from "../agents/workflow-runner";
import type { SessionCancellation } from "../agents/cancellation";

export interface ResumeWorkflowOptions {
  channel: UiChannel;
  onRun?: WorkflowRunNotice;
  cancellation?: SessionCancellation;
  /** 润色恢复时客户端页持有的表单；缺省读运行 input 里保存的种子 */
  polishForm?: Character;
}

/**
 * 按持久化根运行分发原流程；入口不允许重新指定小说或目标。
 *
 * 根类型决定走哪条编排：create / plan-chapters / regen-outline / polish-character。
 * 已完成根读取最终结果不重复执行；失败根由调度器显式重试。
 */
export interface ResumeWorkflowResult {
  novelId: string;
  /** 润色恢复的业务结果：由调用方（headless）以 polish-result 重发到表单 */
  polishedCharacter?: Character;
}

/**
 * 按持久化根运行分发原流程；入口不允许重新指定小说或目标。
 *
 * 根类型决定走哪条编排：create / plan-chapters / regen-outline / polish-character。
 * 已完成根读取最终结果不重复执行；失败根由调度器显式重试。
 */
export async function resumeWorkflow(
  runId: string,
  options: ResumeWorkflowOptions,
): Promise<ResumeWorkflowResult> {
  const novelStore = getDefaultNovelStore();
  const instanceStore = new WorkflowInstanceStore(novelStore.database);
  const run = instanceStore.get(runId);
  if (!run) throw new Error("需要恢复的工作流不存在");
  if (run.parentId !== null) throw new Error("恢复标识必须是根运行");

  const common = {
    channel: options.channel,
    novelStore,
    instanceStore,
    resumeRunId: run.id,
    ...(options.onRun === undefined ? {} : { onRun: options.onRun }),
    ...(options.cancellation === undefined ? {} : { cancellation: options.cancellation }),
  };

  switch (run.kind) {
    case "create":
      return { novelId: (await createNovel({ ...common, id: run.novelId })).id };
    case "plan-chapters":
      if (!run.targetId) throw new Error("章节规划恢复记录缺少目标幕");
      return {
        novelId: (await planActChapters({ ...common, novelId: run.novelId, actNodeId: run.targetId })).novelId,
      };
    case "regen-outline":
      return { novelId: (await regenerateOutline({ ...common, novelId: run.novelId })).novelId };
    case "polish-character": {
      // 种子表单在 validate_form 阶段产物的 seedForm 上；客户端带了新的表单时以客户端为准
      const stages = (run.result ?? {}) as { validate_form?: { seedForm?: unknown } };
      const seed = options.polishForm ?? stages.validate_form?.seedForm;
      const targetId = (run.input as { characterId?: string } | null)?.characterId
        ?? (run.targetId === null ? undefined : run.targetId);
      if (seed === undefined) {
        throw new Error("润色记录缺少种子表单，无法恢复；请在角色表单里重新点击 AI 润色");
      }
      const form = characterSchema.parse(seed);
      const polished = await polishCharacter({
        ...common,
        novelId: run.novelId,
        ...(targetId === undefined ? {} : { characterId: targetId }),
        form,
      });
      return { novelId: run.novelId, polishedCharacter: polished.character };
    }
    default:
      throw new Error(`不支持的恢复类型：${run.kind}`);
  }
}
