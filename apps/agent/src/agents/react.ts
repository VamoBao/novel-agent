import {
  generateText,
  hasToolCall,
  stepCountIs,
  type ModelMessage,
  type LanguageModelUsage,
  type ToolSet,
} from "ai";
import { model } from "../providers/agent-model";
import { UserAbortedError } from "../ui/aborted";
import { currentAbortSignal, currentCancellation } from "./cancellation";
import { AgentActivity, type AgentActivityOptions } from "./activity";
import { currentWorkflowContext, type ReactLoopSession } from "./workflow-context";

export interface ReactAgentOptions {
  activity?: AgentActivityOptions;
  model?: typeof model;
  abortSignal?: AbortSignal;
  onUsage?: (usage: LanguageModelUsage) => void;
  /** 每次 SDK 模型步骤前复查业务输入，抛错会停止循环。 */
  beforeModelStep?: () => void;
  system: string;
  prompt: string;
  tools: ToolSet;
  /** 触发循环终止的「终态工具」名（如 submit_worldview / save_outline） */
  stopTool?: string;
  /** 最大步数上限（每次调用独立计算），防止死循环 */
  maxSteps?: number;
  /**
   * 终态判定（通常闭包检查终态工具是否已执行）。
   * 循环自然结束但判定未完成时（模型只输出文本未调用工具的偶发情况），
   * 自动注入提醒消息续跑，最多 continuationMax 次。
   */
  isDone?: () => boolean;
  /** 续跑次数上限，默认 1 */
  continuationMax?: number;
  /** 续跑时注入的提醒文本（默认按 stopTool 生成） */
  continuationHint?: string;
  /**
   * 上一次尝试已发送的消息（恢复用）。提供时从该历史继续，
   * 不重新拼装初始 prompt——已完成的工具结果不会重复产生副作用。
   */
  resumeMessages?: ModelMessage[];
  /**
   * 循环实例会话（分层恢复）：提供时消息与接纳凭据写入该 react-loop 子实例，
   * 而不是当前业务节点行；不提供时写当前运行上下文（脚本 / 单测直调则纯内存）。
   */
  loop?: ReactLoopSession;
}

export interface ReactAgentResult {
  /** Agent 最终输出的文本（终态工具触发停止时可能为空） */
  text: string;
  stepCount: number;
  finishReason: string;
  /** 实际发生的续跑次数 */
  continuations: number;
  /** 本次结束时已发送的全部消息（供上层写入运行实例） */
  messages: ModelMessage[];
}

/**
 * 通用 ReAct Agent 运行器：单次 generateText 内自动完成「推理 → 工具调用 → 观察」循环。
 *
 * 终态工具模式：调用方定义一个携带 zod schema 的「提交/保存」工具并在 execute 中
 * 闭包记录结果，通过 stopTool 指定其名字，循环在该工具被调用后停止。
 * 这样结果天然经过 schema 校验，也无需解析 toolResults 结构。
 *
 * 续跑：弱模型偶发「宣告要调用工具却只输出文本」即结束轮次；传入 isDone 后，
 * 循环自然结束但终态未达成时会自动追加提醒并带着完整对话历史续跑。
 *
 * 消息持久化（分层恢复）：每次 SDK step 结束把「已发送消息」写入当前运行实例
 * （workflow_instances.messages），供中断后从最后一次完整 step 继续。
 * 回调里的写入失败会记入运行动作并主动中断本次请求——SDK 的 notify 会吞掉
 * 回调异常，不主动中断会让模型继续在没有断点的情况下前进。
 */
export async function runReactAgent(options: ReactAgentOptions): Promise<ReactAgentResult> {
  const { system, tools, stopTool, maxSteps = 12, isDone, continuationHint, beforeModelStep } = options;
  const continuationMax = options.continuationMax ?? 1;
  const hint =
    continuationHint ??
    (stopTool !== undefined
      ? `请立即调用 ${stopTool} 工具完成任务，不要只输出文本。`
      : "请继续执行任务并调用相应工具，不要只输出文本。");

  const savedMessages = options.resumeMessages ?? [];
  const resumed = savedMessages.slice(0, findCancelledToolStep(savedMessages) ?? savedMessages.length);
  let messages: ModelMessage[] = resumed.length > 0 ? resumed : [{ role: "user", content: options.prompt }];
  let text: string | undefined;
  let stepCount = 0;
  let finishReason: string | undefined;
  let continuations = 0;
  const context = currentWorkflowContext();
  let persistedMessages = messages;
  let persistenceError: unknown;
  // 运行器自持的中止源：断点写入失败时立即打断当前请求，与外部取消信号合并后交给 SDK。
  // SDK 的 notify 会吞掉回调异常，不主动 abort 会让模型继续在没有断点的情况下前进。
  const abort = new AbortController();
  /** 工具内用户中止：优先于其他错误上抛（模型不能把它当成普通工具失败继续重试） */
  let toolAbortError: unknown;
  const externalAbort = options.abortSignal ?? currentAbortSignal();
  if (externalAbort) {
    if (externalAbort.aborted) abort.abort(externalAbort.reason);
    else externalAbort.addEventListener("abort", () => abort.abort(externalAbort.reason), { once: true });
  }
  const activity = options.activity ? new AgentActivity(options.activity) : undefined;
  const observedTools = activity?.observeTools(tools) ?? tools;

  /** 写入运行断点：优先写循环实例（react-loop），否则写当前节点行。 */
  const persist = (toSave: ModelMessage[]): void => {
    // 先更新内存态：没有运行上下文（脚本 / 单测直调）时续跑仍须带上上一轮回复
    persistedMessages = toSave;
    const sink = options.loop ?? context;
    if (!sink || persistenceError !== undefined) return;
    try {
      sink.saveMessages(system, toSave);
    } catch (error) {
      if (persistenceError === undefined) persistenceError = error;
      abort.abort(error);
      throw error;
    }
  };

  /** 每次模型调用前检查：取消信号、持久化异常。 */
  const assertHealthy = (): void => {
    currentCancellation()?.throwIfCancelled();
    if (persistenceError !== undefined) {
      throw new Error("运行断点写入失败，已停止后续模型调用", { cause: persistenceError });
    }
  };

  try {
    for (;;) {
      assertHealthy();
      const initialMessages = messages;
      const responseMessages: ModelMessage[] = [];
      // 进入本次请求就把已发送上下文落库（含续跑提醒），便于追溯首步失败
      persist([...initialMessages]);
      const result = await generateText({
        model: options.model ?? model,
        system,
        messages,
        tools: observedTools,
        prepareStep: beforeModelStep && (() => { beforeModelStep(); return undefined; }),
        abortSignal: abort.signal,
        onToolExecutionStart: ({ toolCall }) => activity?.startTool(toolCall),
        onToolExecutionEnd: ({ toolCall, toolOutput }) => {
          // 工具抛的是「用户中止」：SDK 会把它包装成 tool-error 结果交回模型，
          // 模型会把它当成普通失败继续重试（实测空转到步数上限）。这里立即打断本次请求，
          // 让中止沿调用栈上抛，调度层按主动取消处理（保持 pending、不写 failure）。
          if (toolOutput.type === "tool-error" && isAbortLikeError(toolOutput.error)) {
            toolAbortError = toolOutput.error;
            abort.abort(toolOutput.error);
          }
          activity?.endTool(toolCall.toolCallId,
            toolOutput.type === "tool-error" ? toolOutput.error : toolOutput.output,
            toolOutput.type === "tool-error");
        },
        stopWhen: [
          ...(stopTool ? [hasToolCall(stopTool)] : []),
          ...(isDone ? [() => isDone()] : []),
          stepCountIs(maxSteps),
        ],
        onStepEnd: (step) => {
          options.onUsage?.(step.usage);
          // SDK 仍会交付含工具错误的 step。保留上一轮断点，让恢复重新询问。
          if (abort.signal.aborted) return;
          responseMessages.push(...step.response.messages);
          // SDK 的 notify 会捕获回调异常：这里主动中断，避免无断点继续推进
          try {
            persist([...initialMessages, ...responseMessages]);
          } catch {
            return;
          }
        },
      });
      if (toolAbortError !== undefined) throw toolAbortError;
      assertHealthy();
      if (responseMessages.length === 0) {
        persistedMessages = [...initialMessages, ...(result.response?.messages ?? [])];
        const sink = options.loop ?? context;
        if (sink && persistenceError === undefined) {
          try { sink.saveMessages(system, persistedMessages); } catch { /* 已记录 */ }
        }
      }

      text = result.text;
      stepCount += result.steps.length;
      finishReason = result.finishReason;

      if (isDone?.() ?? true) break;
      if (continuations >= continuationMax) break;
      continuations += 1;
      messages = [...persistedMessages, { role: "user", content: hint }];
    }
    activity?.finish(isDone?.() === false ? "尚未完成任务，请继续流程重试" : text || `已完成 ${stepCount} 步执行`, isDone?.() === false);
    return {
      text: text ?? "",
      stepCount,
      finishReason: finishReason ?? "",
      continuations,
      messages: persistedMessages,
    };
  } catch (error) {
    activity?.finish(error, true);
    // 工具内用户中止（ask_user 拿不到应答等）：原样上抛，调度层据此保持 pending
    if (toolAbortError !== undefined) throw toolAbortError;
    // 断点写入失败触发的 abort 会让 SDK 抛 AbortError：把原始持久化异常挂在 SDK 错误上抛出，
    // 便于调度层按 workflow error 归类并保留可诊断信息
    if (persistenceError !== undefined && error instanceof Error) {
      (error as Error & { persistenceError?: unknown }).persistenceError = persistenceError;
      throw error;
    }
    throw error instanceof Error ? error : new Error(String(error));
  }
}

/**
 * 是否为「用户中止」类错误：主动取消信号或工具内抛出 UserAbortedError。
 * SDK 会把工具异常包装进 tool-error，需在回调里还原性质。
 */
function isAbortLikeError(error: unknown): boolean {
  if (error instanceof UserAbortedError) return true;
  if (error instanceof Error && error.name === "UserAbortedError") return true;
  return currentCancellation()?.isCancelled === true;
}

/** 旧版可能保存了中止结果。用工具调用 ID 定位被取消轮次的起点。 */
export function findCancelledToolStep(messages: ModelMessage[]): number | undefined {
  for (const [index, message] of messages.entries()) {
    if (message.role !== "tool") continue;
    const cancelled = message.content.find((part) => {
      if (part.type !== "tool-result") return false;
      const { output } = part;
      if (output.type === "error-text") return output.value === "UserAbortedError: 用户终止了输入";
      // 更早的 ask_user 把 EOF 作为普通 JSON 结果返回。
      if (part.toolName !== "ask_user" || output.type !== "json") return false;
      const value = output.value;
      return value !== null && typeof value === "object" &&
        "ok" in value && value.ok === false &&
        "answer" in value && value.answer === null &&
        "note" in value && value.note === "用户已终止输入（EOF），请立即停止提问并结束任务";
    });
    if (cancelled?.type !== "tool-result") continue;
    const assistant = messages.findLastIndex((candidate, candidateIndex) =>
      candidateIndex < index && candidate.role === "assistant" && Array.isArray(candidate.content) &&
      candidate.content.some((part) => part.type === "tool-call" && part.toolCallId === cancelled.toolCallId));
    return assistant === -1 ? index : assistant;
  }
  return undefined;
}
