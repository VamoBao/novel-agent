import { z } from "zod";

/**
 * 工作流实例的运行契约（shared 纯 zod 层，双端共用）。
 *
 * 一次逻辑调用一个实例；根实例是用户可见的恢复入口（新建小说 / 单幕章节规划 /
 * 大纲重生成 / 角色润色），子实例是根编排内部的业务节点（世界观、角色、大纲、
 * 章节方案、自动建角、伏笔细化、ReAct 循环）。同一次调用的阶段写在同一行。
 *
 * 本文件只定义枚举与只读摘要——完整行（input / checkpoint / result / messages /
 * owner_token 等）留在 agent 侧 state 层，不进客户端载荷。
 */

/** 实例种类：根四类 + 子九类。kind 决定输入、阶段枚举、合法边与结果 schema。 */
export const workflowKindSchema = z.enum([
  // 根
  "create",
  "plan-chapters",
  "regen-outline",
  "polish-character",
  // 子
  "worldview",
  "character",
  "plot-direction",
  "outline",
  "chapter-plan",
  "auto-characters",
  "refine-recoveries",
  "react-loop",
]);
export type WorkflowKind = z.infer<typeof workflowKindSchema>;

/** 根 kind：只有这些出现在书库恢复列表里。 */
export const ROOT_WORKFLOW_KINDS = [
  "create",
  "plan-chapters",
  "regen-outline",
  "polish-character",
] as const satisfies readonly WorkflowKind[];
export type RootWorkflowKind = (typeof ROOT_WORKFLOW_KINDS)[number];

export function isRootWorkflowKind(kind: WorkflowKind): kind is RootWorkflowKind {
  return (ROOT_WORKFLOW_KINDS as readonly WorkflowKind[]).includes(kind);
}

/** 实例状态三态：pending 可继续，complete 终态，failure 需显式重试。 */
export const workflowStatusSchema = z.enum(["pending", "complete", "failure"]);
export type WorkflowStatus = z.infer<typeof workflowStatusSchema>;

/** 失败原因限定为两类字面值；非 failure 状态必须为空。 */
export const workflowFailureReasonSchema = z.enum(["workflow error", "llm error"]);
export type WorkflowFailureReason = z.infer<typeof workflowFailureReasonSchema>;

/**
 * 各 kind 的阶段枚举（顺序即推进顺序）。
 *
 * 阶段代表「当前可重新进入的处理段」：恢复时从该段入口重跑，已完成的前序段
 * 由 checkpoint 直接复用。complete 时保留最后阶段。
 */
export const WORKFLOW_STAGES: Record<WorkflowKind, readonly string[]> = {
  create: ["name", "type", "pov", "audience", "confirm_basics", "worldview", "character", "conflict", "plot_direction", "outline"],
  "plan-chapters": [
    "context",
    "plan",
    "save_chapters",
    "locations",
    "auto_characters",
    "bind_casts",
    "refine_recoveries",
    "foreshadows",
  ],
  "regen-outline": ["load_context", "outline"],
  "polish-character": ["validate_form", "polish", "store_result"],
  worldview: ["description", "collect", "persist"],
  character: ["description", "build_card", "persist"],
  "plot-direction": ["mode", "compose", "persist"],
  outline: ["size", "propose", "save_tree", "locations", "auto_characters", "foreshadows"],
  "chapter-plan": ["prepare", "propose", "accept"],
  "auto-characters": ["resolve_names", "fill_cards", "summarize"],
  "refine-recoveries": ["identify", "choose_chapters", "accept"],
  "react-loop": ["execute", "finalize"],
} as const;

/**
 * 合法父子边：父 kind → 允许挂接的子 kind。
 * 创建子实例时校验，kind 不符即拒绝（防止任意嵌套）。
 */
export const WORKFLOW_CHILD_KINDS: Record<WorkflowKind, readonly WorkflowKind[]> = {
  create: ["worldview", "character", "plot-direction", "outline"],
  "plan-chapters": ["chapter-plan", "auto-characters", "refine-recoveries"],
  "regen-outline": ["outline"],
  "polish-character": [],
  worldview: ["react-loop"],
  character: ["react-loop"],
  "plot-direction": [],
  outline: ["react-loop", "auto-characters"],
  "chapter-plan": ["react-loop"],
  "auto-characters": ["react-loop"],
  "refine-recoveries": ["react-loop"],
  "react-loop": [],
} as const;

export function canHaveChildKind(parent: WorkflowKind, child: WorkflowKind): boolean {
  return WORKFLOW_CHILD_KINDS[parent].includes(child);
}

/** 该 kind 的合法阶段列表；非法 kind 返回空数组（调用方据此拒绝写入）。 */
export function stagesForKind(kind: WorkflowKind): readonly string[] {
  return WORKFLOW_STAGES[kind];
}

export function isStageOfKind(kind: WorkflowKind, stage: string): boolean {
  return stagesForKind(kind).includes(stage);
}

/**
 * 根实例的恢复入口摘要（客户端书库「继续上次创作」卡片用）。
 * 只暴露定位与状态；错误原因按枚举给出，不含原始异常文本。
 */
export const workflowInstanceSummarySchema = z.object({
  id: z.string().min(1),
  kind: workflowKindSchema,
  /** 目标 ID：章节规划为幕节点 ID；其余为 null */
  targetId: z.string().nullable(),
  stage: z.string().min(1),
  status: workflowStatusSchema,
  /** 失败原因枚举（仅 status=failure 时非空） */
  reason: workflowFailureReasonSchema.nullable(),
  updatedAt: z.string(),
});
export type WorkflowInstanceSummary = z.infer<typeof workflowInstanceSummarySchema>;
