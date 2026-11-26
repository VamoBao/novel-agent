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
export async function resumeWorkflow(runId: string, options: ResumeWorkflowOptions): Promise<string> {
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
      return (await createNovel({ ...common, id: run.novelId })).id;
    case "plan-chapters":
      if (!run.targetId) throw new Error("章节规划恢复记录缺少目标幕");
      return (await planActChapters({ ...common, novelId: run.novelId, actNodeId: run.targetId })).novelId;
    case "regen-outline":
      return (await regenerateOutline({ ...common, novelId: run.novelId })).novelId;
    case "polish-character": {
      // 润色的种子表单存于运行 input：恢复不依赖客户端重新传参
      const stored = (run.input ?? {}) as { form?: unknown; characterId?: string };
      const form = characterSchema.parse(options.polishForm ?? stored.form);
      await polishCharacter({
        ...common,
        novelId: run.novelId,
        ...(stored.characterId === undefined ? {} : { characterId: stored.characterId }),
        form,
      });
      return run.novelId;
    }
    default:
      throw new Error(`不支持的恢复类型：${run.kind}`);
  }
}
