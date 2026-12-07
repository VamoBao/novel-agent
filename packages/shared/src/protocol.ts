import { chapterIssueSchema } from "./chapter-review";
import { z } from "zod";
import { characterSchema } from "./character";
import { reviewReportSchema, reviewStageResultSchema } from "./review";
import { viewSchema } from "./views";
import { activitySchema } from "./activity";

/** stdio JSON 行协议版本；hello 时不一致由 client 拒绝继续 */
export const PROTOCOL_VERSION = 7;

/** 创作流程阶段（client 侧 StageBar 进度展示用）；pov 为叙事视角步骤（类型之后），chapter 为单幕章节规划会话阶段，不进新建小说全流程 */
export const stageSchema = z.enum([
  "type",
  "pov",
  "audience",
  "worldview",
  "character",
  "conflict",
  "outline",
  "chapter",
]);
export type Stage = z.infer<typeof stageSchema>;

/** 正文进度。reviewing 承载联合审校，保留旧分项名称以解析已有报告。 */
export const writeProgressPhaseSchema = z.enum([
  "drafting",
  "revising",
  "reviewing",
  "review-basic",
  "review-logic",
  "review-verification",
  "review-content",
  "review-style",
  "review-consistency",
  "saving",
]);
export type WriteProgressPhase = z.infer<typeof writeProgressPhaseSchema>;

/** 提问载荷：与 UiChannel 提问原语一一对应（line 为 ask_user 工具的原始行提问） */
export const askSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("line"),
    prompt: z.string(),
  }),
  z.object({
    type: z.literal("text"),
    prompt: z.string(),
    optional: z.boolean(),
  }),
  z.object({
    type: z.literal("select"),
    prompt: z.string(),
    options: z.array(z.string()),
    allowCustom: z.boolean(),
  }),
  z.object({
    type: z.literal("multi"),
    prompt: z.string(),
    options: z.array(z.string()),
  }),
  z.object({
    type: z.literal("confirm"),
    prompt: z.string(),
    default: z.boolean(),
    view: viewSchema.optional(),
  }),
  z.object({
    type: z.literal("int"),
    prompt: z.string(),
    min: z.number().int(),
    max: z.number().int(),
    default: z.number().int(),
  }),
]);
export type Ask = z.infer<typeof askSchema>;

/** agent → client 消息（每行一个 JSON 对象）；run_finished 为一次会话正常结束（新建创作 / 单幕章节规划 / 大纲重生成 / 角色润色） */
export const agentMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    protoVersion: z.number().int(),
    dbPath: z.string(),
    outputDir: z.string(),
  }),
  z.object({ type: z.literal("stage"), stage: stageSchema }),
  z.object({ type: z.literal("notify"), text: z.string() }),
  z.object({ type: z.literal("activity"), activity: activitySchema }),
  z.object({ type: z.literal("workflow-run"), runId: z.string().min(1), novelId: z.string().min(1) }),
  z.object({ type: z.literal("view"), view: viewSchema }),
  z.object({ type: z.literal("request"), id: z.number().int(), ask: askSchema, activityId: z.string().optional() }),
  /** outputPath（大纲 JSON 产物路径）随大纲落盘退役移除；正文产物路径以 documents 表 file_path 为准 */
  z.object({
    type: z.literal("run_finished"),
    novelId: z.string(),
  }),
  /**
   * 角色润色结果：LLM 全字段润色后的完整角色卡（客户端回填表单，不自动入库）。
   * `runId` 标识该结果属于哪一次润色请求——客户端只应用当前表单所绑定运行的结果，
   * 避免迟到的旧请求覆盖另一份表单。
   */
  z.object({ type: z.literal("polish-result"), runId: z.string().min(1), character: characterSchema }),
  /** round 为当前尝试，report.round 为实际审校或保存的稿件版本。 */
  z.object({
    type: z.literal("write-progress"),
    chapterNodeId: z.string(),
    round: z.number().int().min(1),
    totalRounds: z.number().int().min(1),
    phase: writeProgressPhaseSchema,
    reviewRunId: z.string().optional(),
    documentId: z.string().optional(),
    revision: z.number().int().positive().optional(),
    issue: chapterIssueSchema.optional(),
    report: reviewReportSchema.optional(),
    note: z.string().optional(),
    stageResult: reviewStageResultSchema.optional(),
  }),
  z.object({ type: z.literal("error"), message: z.string(), fatal: z.boolean() }),
]);
export type AgentMessage = z.infer<typeof agentMessageSchema>;

/** client → agent 消息（answer 类型须与对应 request 的提问类型匹配） */
export const clientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("response"),
    id: z.number().int(),
    answer: z.union([z.string(), z.array(z.string()), z.boolean(), z.number()]),
  }),
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

/**
 * agent 会话启动参数（client main → headless argv 的映射契约，非协议消息；纯类型零运行时）。
 * renderer 经 agent:start IPC 传入，main 映射为 spawn 参数：
 * create → 无参（新建小说全流程）；plan-chapters → `plan-chapters <novelId> <actNodeId>`；
 * regen-outline → `regen-outline <novelId>`（大纲重新生成，新版本入库旧版本归档）；
 * polish-character → `polish-character <novelId> [characterId] <formJson>`（角色 AI 润色：
 * characterId 缺省 = 新建流润色（库中尚无此角色），formJson 为表单当前值的角色卡 JSON）；
 * write-chapter → `write-chapter <novelId> <chapterNodeId>`（章节正文生成：写作模型按
 * 章节剧情概述生成正文并入库，章节点绑定 document_id，无确认门）。
 */
export type AgentStartOptions =
  | { mode: "create" }
  | { mode: "resume"; runId: string }
  | { mode: "plan-chapters"; novelId: string; actNodeId: string }
  | { mode: "regen-outline"; novelId: string }
  | { mode: "polish-character"; novelId: string; characterId?: string; formJson: string }
  | { mode: "write-chapter"; novelId: string; chapterNodeId: string };
