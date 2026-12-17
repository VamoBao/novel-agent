import { chapterIssueSchema } from "./chapter-review";
import { z } from "zod";
import { characterSchema } from "./character";
import {
  plotDirectionDraftSchema,
  plotDirectionModeSchema,
  type PlotDirectionMode,
} from "./plot-direction";
import { reviewReportSchema, reviewStageResultSchema } from "./review";
import { viewSchema } from "./views";
import { activitySchema } from "./activity";

/** stdio JSON 行协议版本；hello 时不一致由 client 拒绝继续 */
export const PROTOCOL_VERSION = 10;

/** 创作流程阶段（client 侧阶段导航与进度展示用）；plot-direction 为剧情走向步骤
 *  （核心冲突之后、大纲之前），chapter 为单幕章节规划会话阶段，不进新建小说全流程 */
export const stageSchema = z.enum([
  "type",
  "pov",
  "audience",
  "worldview",
  "character",
  "conflict",
  "plot-direction",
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
  z.object({
    type: z.literal("plot-direction"),
    prompt: z.string(),
    /** 当前方式（切换方式后由服务端在下一请求中更新） */
    mode: plotDirectionModeSchema,
    /** 当前完整表单快照（草稿，允许不完整） */
    form: plotDirectionDraftSchema,
    /** 「根据描述生成」的输入描述（手动方式下可为空） */
    description: z.string(),
    /** 最近一次 AI 操作前的原稿（可恢复；无快照为 null） */
    original: plotDirectionDraftSchema.nullable(),
    /** 本次请求允许的动作；服务端按当前状态收窄 */
    actions: z.array(
      z.enum(["saveDraft", "switchMode", "restore", "retry", "generate", "polish", "submit"]),
    ),
    /** 暂存回执或上次中断提示 */
    notice: z.string().optional(),
  }),
]);
export type Ask = z.infer<typeof askSchema>;
/** 剧情走向提问载荷（UiChannel.askPlotDirection 入参，含 prompt 与可行动作） */
export type PlotDirectionAsk = Extract<Ask, { type: "plot-direction" }>;

/** 剧情走向表单应答：动作联合；生成携带描述，润色与提交必须携带完整表单 */
export const plotDirectionActionSchema = z.enum([
  "saveDraft",
  "switchMode",
  "restore",
  "retry",
  "generate",
  "polish",
  "submit",
]);
export type PlotDirectionAction = z.infer<typeof plotDirectionActionSchema>;

export const plotDirectionAnswerSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("saveDraft"),
    form: plotDirectionDraftSchema,
    description: z.string(),
  }),
  z.strictObject({
    action: z.literal("switchMode"),
    mode: plotDirectionModeSchema,
  }),
  z.strictObject({ action: z.literal("restore") }),
  z.strictObject({ action: z.literal("retry") }),
  z.strictObject({
    action: z.literal("generate"),
    description: z.string().trim().min(1, "生成描述不能为空"),
    form: plotDirectionDraftSchema,
  }),
  z.strictObject({
    action: z.literal("polish"),
    form: plotDirectionDraftSchema,
    description: z.string().optional(),
  }),
  z.strictObject({
    action: z.literal("submit"),
    form: plotDirectionDraftSchema,
  }),
]);
export type PlotDirectionAnswer = z.infer<typeof plotDirectionAnswerSchema>;

/** 剧情走向方式对应的界面文案（客户端与 CLI 共用） */
export type { PlotDirectionMode };

/** agent → client 消息（每行一个 JSON 对象）；run_finished 为一次会话正常结束（新建创作 / 单幕章节规划 / 大纲重生成 / 角色润色） */
export const agentMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("hello"),
    protoVersion: z.number().int(),
    dbPath: z.string(),
    outputDir: z.string(),
  }),
  z.object({ type: z.literal("stage"), stage: stageSchema, savedViews: z.array(viewSchema).optional() }),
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

/** 应答载荷：基础四类 + 剧情走向动作联合（不把对象塞进文本答案） */
export const clientAnswerSchema = z.union([
  z.string(),
  z.array(z.string()),
  z.boolean(),
  z.number(),
  plotDirectionAnswerSchema,
]);
export type ClientAnswer = z.infer<typeof clientAnswerSchema>;

/** client → agent 消息（answer 类型须与对应 request 的提问类型匹配） */
export const clientMessageSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("response"),
    id: z.number().int(),
    answer: clientAnswerSchema,
  }),
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

/**
 * agent 会话启动参数（client main → headless argv 的映射契约，非协议消息；纯类型零运行时）。
 * renderer 经 agent:start IPC 传入，main 映射为 spawn 参数：
 * create → 无参（新建小说全流程）；plan-chapters → `plan-chapters <novelId> <actNodeId>`；
 * regen-outline → `regen-outline <novelId> [expectedJson]`（大纲重新生成，新版本入库旧版本归档）；
 * polish-character → `polish-character <novelId> [characterId] <formJson>`（角色 AI 润色：
 * characterId 缺省 = 新建流润色（库中尚无此角色），formJson 为表单当前值的角色卡 JSON）；
 * write-chapter → `write-chapter <novelId> <chapterNodeId>`（章节正文生成：写作模型按
 * 章节剧情概述生成正文并入库，章节点绑定 document_id，无确认门）。
 */
export type AgentStartOptions =
  | { mode: "create" }
  | { mode: "resume"; runId: string }
  | { mode: "plan-chapters"; novelId: string; actNodeId: string }
  | { mode: "regen-outline"; novelId: string; expected?: import("./plot-versions").RegenExpectation }
  | { mode: "polish-character"; novelId: string; characterId?: string; formJson: string }
  | { mode: "write-chapter"; novelId: string; chapterNodeId: string };
