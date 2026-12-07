/**
 * 关窗协调（纯逻辑，不 import electron——main 进程接线、bun:test 直测）。
 *
 * 关闭窗口前先把请求交给渲染进程：编辑中的正文若有未保存的修改，由它保存完再回报。
 * - 渲染进程回报「可以关闭」→ 本次关闭放行，随后应用退出；
 * - 回报「留在应用内」（有修改未能保存）→ 窗口保持打开，界面给出原因；
 * - 渲染进程已消失 → 无人可问，直接放行（没有可丢失的界面输入）；
 * - 询问后超过时限仍未回报（渲染进程卡死）→ 下一次关闭请求直接放行，保证应用关得掉。
 */

/** 询问渲染进程后等待回报的时限（ms）：超过后下一次关闭请求不再等待 */
export const CLOSE_RESPONSE_TIMEOUT_MS = 10_000;

export interface CloseCoordinator {
  /** 渲染进程已回报可以关闭：下一次窗口关闭事件放行 */
  approved: boolean;
  /** 上一次向渲染进程发出关闭询问的时刻（ms）；null = 没有未决的询问 */
  askedAt: number | null;
  awaitingUser?: boolean;
}

export function createCloseCoordinator(): CloseCoordinator {
  return { approved: false, askedAt: null };
}

/** 窗口关闭事件的处理决策 */
export type CloseDecision =
  /** 放行关闭 */
  | "allow"
  /** 拦下关闭并通知渲染进程 */
  | "intercept"
  /** 拦下关闭、不重复通知（上一次询问仍在时限内等待回报） */
  | "wait";

/**
 * 每次窗口关闭事件调用一次并按返回值接线：allow → 不拦截；intercept / wait → preventDefault，
 * 其中 intercept 还需向渲染进程发送关闭询问。`now` 为当前时刻（ms），便于测试注入。
 */
export function decideWindowClose(
  coordinator: CloseCoordinator,
  now: number,
  rendererAlive: boolean,
): CloseDecision {
  // 已获回报，或渲染进程已消失、已卡死（询问超时未回报）：放行，保证应用关得掉
  if (coordinator.approved || !rendererAlive) return "allow";
  if (coordinator.askedAt !== null) {
    if (!coordinator.awaitingUser && now - coordinator.askedAt >= CLOSE_RESPONSE_TIMEOUT_MS) return "allow";
    return "wait";
  }
  coordinator.askedAt = now;
  return "intercept";
}

/**
 * 渲染进程对关闭询问的回报：shouldClose=true 关闭应用，false 留在应用内。
 * 两种结果都结束本次询问——留在应用内时，下一次关闭请求会重新询问（而不是被当作卡死放行）。
 */
export function resolveCloseRequest(coordinator: CloseCoordinator, shouldClose: boolean): void {
  coordinator.askedAt = null;
  delete coordinator.awaitingUser;
  coordinator.approved = shouldClose;
}
