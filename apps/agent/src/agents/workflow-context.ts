import { AsyncLocalStorage } from "node:async_hooks";
import type { ModelMessage } from "ai";
import {
  type Stage,
  type WorkflowFailureReason,
  type WorkflowKind,
} from "@novel/shared";
import type {
  InstanceToken,
  WorkflowInstance,
  WorkflowInstanceStore,
} from "../state/workflow-instance-store";
import { UserAbortedError } from "../ui/aborted";
import { currentCancellation } from "./cancellation";

/**
 * 阶段执行上下文：工作流节点的统一运行原语。
 *
 * 一次逻辑调用 = 一行 workflow_instances。每次「进入阶段」都通过 runStage：
 * - 已存在本阶段结果 → 直接复用（恢复不重复提问、不重复调模型、不重复入库）；
 * - 否则在同事务内记录阶段入口（stage + input + checkpoint 种子）、执行，
 *   成功后写入 result 并推进 stage。
 *
 * 子节点经 runChild 挂到「父 ID + 父当前阶段 + 调用位置」上，完成的结果被父级
 * 消费一次；pending 子节点递归执行；failure 交给显式重试。
 */
export class WorkflowContext {
  readonly instance: WorkflowInstance;
  readonly store: WorkflowInstanceStore;
  readonly channel: WorkflowChannelLike;
  private readonly token: InstanceToken;
  /** 最近一次读取到的行（阶段推进后同步刷新）。 */
  private current: WorkflowInstance;

  constructor(
    instance: WorkflowInstance,
    store: WorkflowInstanceStore,
    token: InstanceToken,
    channel: WorkflowChannelLike,
  ) {
    this.instance = instance;
    this.store = store;
    this.token = token;
    this.channel = channel;
    this.current = instance;
  }

  get id(): string {
    return this.instance.id;
  }

  get kind(): WorkflowKind {
    return this.instance.kind;
  }

  /** 当前已提交的阶段结果（未执行过该阶段返回 undefined；已执行但结果为 null 时返回 null）。 */
  stageResult<T>(stage: string): T | undefined {
    const results = (this.current.result ?? {}) as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(results, stage)) return undefined;
    return results[stage] as T;
  }

  /**
   * 执行（或复用）一个阶段。
   *
   * `action` 返回该阶段的可持久化产物；`commit` 提供时，其副作用与该阶段结果
   * 写入在**同一个 immediate 事务**内提交——「确定性入库 + 阶段推进」原子化，
   * 中途失败整块回滚，阶段不前进。
   *
   * `restart` 表示调用方判定已提交的阶段结果不再适用（例如后续幕新出现的待细化
   * 条目），强制重进：跳过缓存、递增 attempt、重置本阶段消息后重新执行。
   *
   * 返回 undefined 表示该阶段不产出结果（纯副作用段），只推进阶段。
   */
  async runStage<T>(
    stage: string,
    input: unknown,
    action: () => Promise<T> | T,
    commit?: (value: T) => void,
    options?: { restart?: boolean },
  ): Promise<T> {
    const cached = options?.restart ? undefined : this.stageResult<T>(stage);
    if (cached !== undefined) {
      // 复用时只把阶段指针移回该阶段，不重置消息：后续 runChild 必须以
      // 该阶段为「父阶段」定位既有子节点，否则恢复会误建新的子行
      this.reenterStage(stage);
      return cached;
    }

    this.assertNotCancelled();
    this.markStageEntered(stage, input, options?.restart === true);
    const value = await action();
    if (commit) {
      this.store.db.transaction(() => {
        commit(value);
        this.commitStage(stage, value as unknown);
      }).immediate();
    } else {
      this.commitStage(stage, value as unknown);
    }
    return value;
  }

  /**
   * 同步阶段（确定性入库）：副作用与阶段推进在同一个 immediate 事务内提交。
   * 中途失败整块回滚，阶段不前进。
   */
  runStageTx<T>(stage: string, input: unknown, action: () => T): T {
    const cached = this.stageResult<T>(stage);
    if (cached !== undefined) {
      this.reenterStage(stage);
      return cached;
    }

    this.assertNotCancelled();
    return this.store.db.transaction(() => {
      this.markStageEntered(stage, input);
      const value = action();
      this.commitStage(stage, value as unknown);
      return value;
    }).immediate();
  }

  /**
   * 查找或创建子节点，并驱动它到完成。
   *
   * - 已 complete 的子节点：直接返回其 result（模型调用次数为零）；
   * - pending：递归执行（恢复时只补未完成的部分）；
   * - failure：抛错交调用方决定是否显式重试。
   */
  async runChild<T>(
    options: {
      callKey: string;
      kind: WorkflowKind;
      stage?: string;
      targetId?: string | null;
    },
    action: (child: WorkflowContext) => Promise<T>,
  ): Promise<T> {
    const parentStage = this.current.stage;
    const child = this.store.findOrCreateChild({
      parent: this.current,
      parentStage,
      callKey: options.callKey,
      kind: options.kind,
      ...(options.stage === undefined ? {} : { stage: options.stage }),
      ...(options.targetId === undefined ? {} : { targetId: options.targetId }),
    });

    if (child.status === "complete") {
      // 交付值存于 delivery 键；阶段产物仍在各自阶段名下
    
      return (child.result as { delivery: T }).delivery;
    }
    if (child.status === "failure") {
      throw new Error(
        `子流程 ${child.kind}（${options.callKey}）已失败（${child.reason ?? "未记录原因"}），需显式重试`,
      );
    }

    const context = new WorkflowContext(child, this.store, this.token, this.channel);
    // 进入子节点作用域：子 Agent 内的 currentWorkflowContext() 必须解析到子实例，
    // 否则会把父级的接纳凭据/消息当成自己的（跨节点污染）
    const value = await withWorkflowContext(context, () => action(context));
    // 子节点完成：各阶段产物保留（供子节点自身恢复判定），交付值另存 delivery
    this.store.db.transaction(() => {
      const stages = (this.store.require(child.id).result ?? {}) as Record<string, unknown>;
      this.store.complete(context.writeToken, { ...stages, delivery: value });
    }).immediate();
    return value;
  }

  /** 子节点完成：结果与状态同事务提交。 */
  completeChild<T>(child: WorkflowContext, result: T): void {
    this.store.db.transaction(() => {
      this.store.complete({ id: child.id, token: this.token.token }, result);
    }).immediate();
  }

  /** 本实例的写凭据：id 指向自身行，token 用于校验根持有权。 */
  get writeToken(): InstanceToken {
    return { id: this.id, token: this.token.token };
  }

  /**
   * 进入阶段：同事务写 stage、该阶段 input 与该阶段的消息种子。
   * 换了阶段就重置 messages（不得把上一阶段的消息挂到新阶段下）；
   * `restart` 时递增 attempt 并同样重置消息——旧尝试迟到的回调不得覆盖新尝试。
   */
  private markStageEntered(stage: string, input: unknown, restart = false): void {
    const changed = stage !== this.current.stage;
    this.current = this.store.update(this.writeToken, {
      stage,
      ...(input === undefined ? {} : { input }),
      ...(changed || restart ? { messages: [] } : {}),
      ...(restart ? { attempt: this.current.attempt + 1 } : {}),
    });
  }

  /** 复用已缓存阶段：只把阶段指针移回该段，不动不相关字段。 */
  private reenterStage(stage: string): void {
    if (this.current.stage === stage) return;
    this.current = this.store.update(this.writeToken, { stage });
  }

  /** 提交阶段产物：写入 result 条目（同一事务内 revision 递增）。 */
  private commitStage(stage: string, value: unknown): void {
    if (value === undefined) return;
    const results = { ...((this.current.result ?? {}) as Record<string, unknown>) };
    results[stage] = value;
    this.current = this.store.update(this.writeToken, { result: results });
  }

  /** 记录本阶段的模型消息（ReAct 循环逐步写入；父行保存自身阶段输入）。 */
  saveMessages(system: string | null, messages: ModelMessage[]): void {
    this.current = this.store.update(this.writeToken, { system, messages });
  }

  /** 写入 checkpoint（跨阶段必须复用的业务数据，如幕数、确认方案、角色序号）。 */
  saveCheckpoint(checkpoint: unknown): void {
    this.current = this.store.update(this.writeToken, { checkpoint });
  }

  /** 读取本实例的 checkpoint。 */
  readCheckpoint<T>(): T | undefined {
    return this.current.checkpoint as T | undefined;
  }

  /**
   * 终态接纳凭据：终态工具在用户确认成功时立即写入，与业务写入同事务。
   *
   * 存在的理由是一个真实故障窗口——用户在确认框点了「确认」、工具已接纳，
   * 但 SDK 还没走到下一步就断电了。此时消息里可能没有完整的终态 tool-result；
   * 恢复时先查凭据即可直接交付，不必让用户重新确认一遍。
   */
  acceptedResult<T>(): T | undefined {
    const results = (this.current.result ?? {}) as Record<string, unknown>;
    return results.__accepted as T | undefined;
  }

  /** 写入接纳凭据（独立事务提交，先于后续 SDK step）。 */
  acceptResult<T>(value: T): void {
    const results = { ...((this.current.result ?? {}) as Record<string, unknown>) };
    results.__accepted = value;
    this.current = this.store.update(this.writeToken, { result: results });
  }

  /** 标记本实例失败（reason 限定两值）；由调度层在边界处调用。 */
  fail(reason: WorkflowFailureReason, error?: unknown): void {
    this.current = this.store.fail(this.writeToken, reason, error);
  }

  /** 标记本实例完成（与最后一次业务写入同事务由调用方包住）。 */
  complete(result?: unknown): void {
    this.current = this.store.complete(this.writeToken, result);
  }

  private assertNotCancelled(): void {
    const cancellation = currentCancellation();
    if (cancellation?.isCancelled) throw new UserAbortedError();
  }
}

/** 上下文只依赖通道的提问与通知（收窄接口，便于测试替身）。 */
export interface WorkflowChannelLike {
  notify(text: string): void;
  stage(stage: Stage): void;
}

const contextStorage = new AsyncLocalStorage<WorkflowContext>();

/** 在节点作用域内提供当前上下文（工具与子 Agent 经此定位自身实例）。 */
export function withWorkflowContext<T>(context: WorkflowContext, action: () => T): T {
  return contextStorage.run(context, action);
}

/** 当前节点上下文；不在工作流内（脚本/测试）时为 undefined。 */
export function currentWorkflowContext(): WorkflowContext | undefined {
  return contextStorage.getStore();
}

/**
 * ReAct 循环未达成终态的专用错误：模型在步数预算内没交出合法终态结果。
 *
 * 归为 llm error（模型侧问题）而非 workflow error（程序侧问题），
 * 与设计文档的状态机分类一致。
 */
export class ReactTerminalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReactTerminalError";
  }
}

/**
 * 错误分类：在模型调用边界识别 llm error，在工具与代码边界识别 workflow error。
 *
 * 判定顺序（与设计文档一致）：先识别本会话主动取消（不写 failure），
 * 再按错误来源分派；无法判定时归为 workflow error（程序侧问题）。
 */
export function classifyFailure(error: unknown): WorkflowFailureReason {
  if (error instanceof UserAbortedError) throw error;
  if (error instanceof ReactTerminalError) return "llm error";
  if (isLlmError(error)) return "llm error";
  return "workflow error";
}

/** 模型侧错误特征：SDK 的 API 错误、配额与上下文超限、结构化输出失败。 */
function isLlmError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  if (typeof name === "string") {
    if (
      name.startsWith("AI_") ||
      name === "NoObjectGeneratedError" ||
      name === "NoOutputGeneratedError" ||
      name === "APICallError" ||
      name === "TypeValidationError" ||
      name === "JSONParseError"
    ) {
      return true;
    }
  }
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  if (typeof statusCode === "number") return true;
  const isRetryable = (error as { isRetryable?: unknown }).isRetryable;
  return isRetryable === true;
}
