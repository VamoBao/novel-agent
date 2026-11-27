import type { ReactAgentOptions, ReactAgentResult } from "../../agents/react";
import { runReactAgent } from "../../agents/react";
import {
  currentWorkflowContext,
  type ReactLoopSession,
} from "../../agents/workflow-context";

/**
 * 业务 Agent 的 ReAct 循环驱动：把「循环实例 + 续跑判定」的样板收敛到一处。
 *
 * 恢复语义（用户确认的方案）：
 * - 已接纳的终态结果先交付，不重复花钱也不重复确认；
 * - 提示词（system + 初始 prompt）与已保存历史一致时，从最后一次完整 step 续跑；
 * - 提示词变了（全书幕章、待绑清单等库内输入变化）则换新上下文重跑，
 *   旧循环结果作废——不能在过期清单上继续。
 *
 * 不在工作流上下文内（脚本 / 单测直调）时退化为单次调用，行为与以前一致。
 */

/** 循环实例的调用位置：一个业务阶段至多一次循环。 */
export const LOOP_CALL_KEY = "react-loop";

/** 当前业务节点上的循环会话（无运行上下文时 undefined）。 */
export function currentSession(callKey = LOOP_CALL_KEY): ReactLoopSession | undefined {
  return currentWorkflowContext()?.loopSession(callKey);
}

/** 已接纳结果（不执行循环）；命中即可直接交付。 */
export function acceptedLoopResult<T>(callKey = LOOP_CALL_KEY): T | undefined {
  return currentSession(callKey)?.acceptedResult<T>();
}

/** 写入接纳凭据（终态工具内、用户确认成功后调用）。 */
export function acceptLoopResult<T>(value: T, callKey = LOOP_CALL_KEY): void {
  currentSession(callKey)?.acceptResult(value);
}

/**
 * 执行（或续跑）本业务阶段的 ReAct 循环。
 *
 * `accept` 在循环实例就绪后立即回调：终态工具的 execute 用它的 acceptResult 写凭据。
 * 无运行上下文时拿到 undefined，工具照常执行、只不落库。
 */
export async function runLoop(
  options: Omit<ReactAgentOptions, "resumeMessages" | "loop">,
  accept: (session: ReactLoopSession | undefined) => void,
): Promise<ReactAgentResult> {
  const context = currentWorkflowContext();
  if (!context) {
    accept(undefined);
    return runReactAgent(options);
  }
  return context.runReactLoop(options, accept);
}
