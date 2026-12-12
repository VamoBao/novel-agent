import { isRootWorkflowKind, type WorkflowKind } from "@novel/shared";
import type { WorkflowInstanceStore } from "../state/workflow-instance-store";
import { UserAbortedError } from "../ui/aborted";
import { SessionCancellation, withSessionCancellation } from "./cancellation";
import {
  classifyFailure,
  currentWorkflowContext,
  WorkflowContext,
  withWorkflowContext,
  type WorkflowChannelLike,
} from "./workflow-context";

export interface RunWorkflowOptions {
  store: WorkflowInstanceStore;
  /** 目标小说创作 ID */
  novelId: string;
  /** 根类型 */
  kind: WorkflowKind;
  /** 目标定位（章节规划为幕节点 ID）；根级其余不传 */
  targetId?: string | null;
  /**
   * 恢复指定根；省略时按 kind + novelId + targetId 查找未完成根（`reusePending: false`
   * 时不查找），都没有则新建。调用方（headless resume）只传 runId。
   */
  resumeRunId?: string;
  /**
   * 是否接续「同 kind + novelId + targetId」的未完成根（默认 true）。
   *
   * 单次请求型编排（角色润色）必须传 false：否则用户停止或失败后改了输入再点，
   * 会接上旧根并复用其已提交的阶段结果（旧表单的种子）。传 false 时只按
   * resumeRunId / resumeCompleted 恢复，其余情况一律新建根。
   */
  reusePending?: boolean;
  /** 在查找、创建和领取的同一写事务内核对调用方的启动条件。 */
  beforeClaim?: () => void;
  /**
   * 显式恢复入口（headless `resume <runId>` / 客户端恢复卡片）：允许复用已完成根的结果。
   * 普通新建入口为 false——同目标重复发起视为新一次调用。
   */
  resumeCompleted?: boolean;
  channel: WorkflowChannelLike;
  /** 根实例就绪后立刻回调（客户端据此记录恢复标识） */
  onRun?: WorkflowRunNotice;
  /** 外部取消信号（宿主 stop / SIGTERM）；与内部取消合并 */
  cancellation?: SessionCancellation;
}

/** 根实例就绪通知：客户端据此保留恢复标识并刷新书库。 */
export type WorkflowRunNotice = (run: { id: string; novelId: string; kind: WorkflowKind }) => void;

export interface RunWorkflowResult<T> {
  novelId: string;
  runId: string;
  /** 根阶段结果（各 stage 的产物集合） */
  result: T;
  /** true = 本次为恢复已有运行 */
  resumed: boolean;
}

/**
 * 根调度器：领取 → 建立上下文 → 执行 → 收尾。
 *
 * 收尾规则（与设计文档状态机一致）：
 * - 正常完成：根 pending → complete，结果与状态同事务；
 * - 用户主动取消：活动路径保持 pending、reason 为空，释放根锁（不是失败）；
 * - 程序或模型故障：异常的节点及待定祖先标 failure，释放根锁，向上抛原始错误。
 */
export async function runWorkflow<T>(
  options: RunWorkflowOptions,
  action: (context: WorkflowContext) => Promise<T>,
): Promise<RunWorkflowResult<T>> {
  const { store, novelId, channel } = options;
  if (!isRootWorkflowKind(options.kind)) {
    throw new Error(`调度入口只接受根类型，收到：${options.kind}`);
  }

  const cancellation = options.cancellation ?? new SessionCancellation();
  const targetId = options.targetId ?? null;

  // 查找、创建、领取在同一 immediate 事务内完成，避免两个进程同时判定「没有未完成运行」
  const { root, token, resumed } = store.db.transaction(() => {
    options.beforeClaim?.();
    if (options.resumeRunId) {
      const existing = store.get(options.resumeRunId);
      if (!existing) throw new Error("需要恢复的工作流不存在");
      if (existing.parentId !== null) throw new Error("恢复标识必须是根运行");
      if (existing.kind !== options.kind || existing.novelId !== novelId
        || existing.targetId !== targetId) {
        throw new Error("恢复记录与小说或会话目标不匹配");
      }
      if (existing.status === "complete") {
        return { root: existing, token: null, resumed: true };
      }
      if (existing.status === "failure") store.retryRoot(existing.id);
      return {
        root: store.require(existing.id),
        token: store.acquireRoot(existing.id),
        resumed: true,
      };
    }

    // 单次请求型编排不参与隐式接续：只有显式 resume 才复用既有根
    const pending = options.reusePending === false
      ? undefined
      : store.findPendingRoot(options.kind, novelId, targetId);
    if (pending) {
      if (pending.status === "failure") store.retryRoot(pending.id);
      return {
        root: store.require(pending.id),
        token: store.acquireRoot(pending.id),
        resumed: true,
      };
    }

    // 没有未完成运行：显式 resume 才复用已完成结果，否则视为新一次发起
    if (options.resumeCompleted) {
      const latest = store.findLatestRoot(options.kind, novelId, targetId);
      if (latest?.status === "complete") return { root: latest, token: null, resumed: true };
      throw new Error("需要恢复的工作流不存在");
    }

    const created = store.createRoot({ kind: options.kind, novelId, targetId });
    return { root: created, token: store.acquireRoot(created.id), resumed: false };
  }).immediate();

  options.onRun?.({ id: root.id, novelId: root.novelId, kind: root.kind });

  if (root.status === "complete") {
    // 根的最终交付值存于 final 键；各阶段产物保留在其余键下
    const stored = (root.result ?? {}) as { final?: T };
    return { novelId: root.novelId, runId: root.id, result: stored.final as T, resumed: true };
  }
  if (!token) throw new Error(`运行 ${root.id} 未能取得执行权`);

  const context = new WorkflowContext(root, store, token, channel);
  let completed = false;

  try {
    const value = await withSessionCancellation(cancellation, () =>
      withWorkflowContext(context, () => action(context)));
    // 根完成与结果写入同事务：result 列已是各阶段产物集合，
    // 根的返回值另存到 final 条目（阶段结果与最终交付分开，互不覆盖）
    store.db.transaction(() => {
      const merged = {
        ...((store.require(root.id).result ?? {}) as Record<string, unknown>),
        final: value,
      };
      store.complete(token, merged);
    }).immediate();
    completed = true;
    return { novelId: root.novelId, runId: root.id, result: (value as T), resumed };
  } catch (error) {
    // 先判主动取消：不写 failure，保持 pending 供下次继续
    const cancelled = cancellation.isCancelled || error instanceof UserAbortedError;
    if (!cancelled) {
      const reason = classifyFailure(error);
      markChainFailure(store, root.id, reason, error);
    }
    throw error;
  } finally {
    if (!completed) {
      try {
        store.releaseRoot(root.id, token.token);
      } catch {
        // 锁已被接管或已释放：收尾不掩盖原始错误
      }
    }
    void currentWorkflowContext();
  }
}

/** 把发生异常的节点与待定祖先标为该原因（同一短事务），异常摘要随行保存供诊断。 */
function markChainFailure(
  store: WorkflowInstanceStore,
  rootId: string,
  reason: "workflow error" | "llm error",
  error: unknown,
): void {
  store.failChain(store.collectChain(rootId), reason, error);
}
