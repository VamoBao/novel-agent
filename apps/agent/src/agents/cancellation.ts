import { AsyncLocalStorage } from "node:async_hooks";
import { UserAbortedError } from "../ui/aborted";

/**
 * 会话取消信号：把「用户主动停止」与「真实故障」区分开。
 *
 * 取消来源统一到一条路径——CLI 的 Ctrl+C / Ctrl+D、协议 stdin EOF、Electron
 * stop / SIGTERM。任一来源触发后：
 * - 进行中的模型调用经 AbortSignal 立刻中断；
 * - 工具内等待用户输入按通道既有语义结算（askLine 返回 null，其余抛 UserAbortedError）；
 * - 活动链保持 pending、reason 为空（不是失败），由调用方释放根锁。
 *
 * 与故障的区别：取消是「用户不想继续」，故障是「程序或模型出问题」。前者不得写
 * failure，否则恢复列表会把主动停止误报成错误。
 */
export class SessionCancellation {
  private readonly controller = new AbortController();
  private cancelled = false;

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  get isCancelled(): boolean {
    return this.cancelled;
  }

  /** 触发取消；重复调用幂等。 */
  cancel(): void {
    if (this.cancelled) return;
    this.cancelled = true;
    this.controller.abort();
  }

  /** 抛出与取消对应的中止异常；未取消时不做任何事。 */
  throwIfCancelled(): void {
    if (this.cancelled) throw new UserAbortedError();
  }
}

const cancellationContext = new AsyncLocalStorage<SessionCancellation>();

/** 在一次会话作用域内提供取消信号（工作流入口建立，模型调用与工具读取）。 */
export function withSessionCancellation<T>(cancellation: SessionCancellation, action: () => T): T {
  return cancellationContext.run(cancellation, action);
}

/** 当前会话的取消信号；未建立作用域时返回 undefined（测试与脚本场景）。 */
export function currentCancellation(): SessionCancellation | undefined {
  return cancellationContext.getStore();
}

/** 取消信号对应的 AbortSignal（无作用域时 undefined，SDK 按无信号处理）。 */
export function currentAbortSignal(): AbortSignal | undefined {
  return cancellationContext.getStore()?.signal;
}

/** 是否由用户主动取消（用于错误分类：先判取消，再判故障）。 */
export function isCancellation(error: unknown): boolean {
  return error instanceof UserAbortedError || currentCancellation()?.isCancelled === true;
}
