import type { Database } from "bun:sqlite";
import { modelMessageSchema, type ModelMessage } from "ai";
import { z } from "zod";
import {
  canHaveChildKind,
  isRootWorkflowKind,
  isStageOfKind,
  workflowFailureReasonSchema,
  workflowKindSchema,
  workflowStatusSchema,
  WORKFLOW_STAGES,
  type WorkflowFailureReason,
  type WorkflowKind,
  type WorkflowInstanceSummary,
  type WorkflowStatus,
} from "@novel/shared";
import { generateUuidV7 } from "./id";

/** 一次运行的完整行（agent 内部使用；客户端只见 WorkflowInstanceSummary）。 */
export interface WorkflowInstance {
  id: string;
  novelId: string;
  parentId: string | null;
  kind: WorkflowKind;
  stage: string;
  parentStage: string | null;
  callKey: string | null;
  targetId: string | null;
  status: WorkflowStatus;
  reason: WorkflowFailureReason | null;
  system: string | null;
  messages: ModelMessage[];
  input: unknown;
  checkpoint: unknown;
  result: unknown;
  attempt: number;
  revision: number;
  ownerPid: number | null;
  ownerToken: string | null;
  createdAt: string;
  updatedAt: string;
}

interface InstanceRow {
  id: string;
  novel_id: string;
  parent_id: string | null;
  kind: string;
  stage: string;
  parent_stage: string | null;
  call_key: string | null;
  target_id: string | null;
  status: string;
  reason: string | null;
  system: string | null;
  messages: string;
  input: string | null;
  checkpoint: string | null;
  result: string | null;
  attempt: number;
  revision: number;
  owner_pid: number | null;
  owner_token: string | null;
  created_at: string;
  updated_at: string;
}

/** 缓存值仅接受普通 JSON（与旧步骤缓存同款约束，杜绝隐藏属性与循环引用）。 */
function encodeJson(value: unknown): string {
  const ancestors = new Set<object>();
  const validate = (current: unknown): void => {
    if (current === null || typeof current === "string" || typeof current === "boolean") return;
    if (typeof current === "number" && Number.isFinite(current)) return;
    if (typeof current !== "object") throw new Error("运行载荷必须可 JSON 序列化");
    if (ancestors.has(current)) throw new Error("运行载荷不能包含循环引用");
    ancestors.add(current);
    if (Array.isArray(current)) {
      if (Reflect.ownKeys(current).length !== current.length + 1) throw new Error("运行载荷数组不能含空洞或额外属性");
      for (let index = 0; index < current.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(current, String(index));
        if (!descriptor || !("value" in descriptor)) throw new Error("运行载荷数组不能含空洞或访问器");
        validate(descriptor.value);
      }
    } else {
      const prototype: unknown = Object.getPrototypeOf(current);
      if (prototype !== Object.prototype && prototype !== null) throw new Error("运行载荷必须是普通 JSON 对象");
      for (const key of Reflect.ownKeys(current)) {
        if (typeof key !== "string") throw new Error("运行载荷不能包含 Symbol 键");
        const descriptor = Object.getOwnPropertyDescriptor(current, key)!;
        if (!descriptor.enumerable || !("value" in descriptor)) throw new Error("运行载荷不能包含隐藏属性或访问器");
        const entry: unknown = descriptor.value;
        if (entry !== undefined) validate(entry);
      }
    }
    ancestors.delete(current);
  };
  validate(value);
  return JSON.stringify(value);
}

function encodeMessages(messages: ModelMessage[]): string {
  const json = encodeJson(messages);
  // 只校验，不使用 parse 返回值：SDK schema 可能剔除 provider 扩展元信息。
  z.array(modelMessageSchema).parse(JSON.parse(json));
  return json;
}

function decodeMessages(json: string): ModelMessage[] {
  const value: unknown = JSON.parse(json);
  z.array(modelMessageSchema).parse(value);
  return value as ModelMessage[];
}

function decodePayload(json: string | null): unknown {
  if (json === null) return null;
  return JSON.parse(json) as unknown;
}

/** 失败时的可展示摘要：只留错误类型与消息（截断），不含堆栈与敏感载荷。 */
function summarizeError(error: unknown): { message: string; at: string } | undefined {
  if (error === undefined) return undefined;
  const message = error instanceof Error
    ? `${error.name}: ${error.message}`
    : String(error);
  return { message: message.slice(0, 600), at: new Date().toISOString() };
}

/** 进程存活判定：EPERM 等无法证明死亡时保守保留锁。 */
function isAlive(pid: number): boolean {  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    return true;
  }
}

function toInstance(row: InstanceRow): WorkflowInstance {
  return {
    id: row.id,
    novelId: row.novel_id,
    parentId: row.parent_id,
    kind: workflowKindSchema.parse(row.kind),
    stage: row.stage,
    parentStage: row.parent_stage,
    callKey: row.call_key,
    targetId: row.target_id,
    status: workflowStatusSchema.parse(row.status),
    reason: row.reason === null ? null : workflowFailureReasonSchema.parse(row.reason),
    system: row.system,
    messages: decodeMessages(row.messages),
    input: decodePayload(row.input),
    checkpoint: decodePayload(row.checkpoint),
    result: decodePayload(row.result),
    attempt: row.attempt,
    revision: row.revision,
    ownerPid: row.owner_pid,
    ownerToken: row.owner_token,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** 写操作携带的执行权凭据：只有当前持有者能推进本实例。 */
export interface InstanceToken {
  id: string;
  token: string;
}

export interface CreateRootInput {
  kind: WorkflowKind;
  novelId: string;
  /** 目标定位（章节规划为幕节点 ID）；根级其余为 null */
  targetId?: string | null;
  /** 初始阶段，必须是该 kind 的首个合法阶段 */
  stage?: string;
}

export interface FindOrCreateChildInput {
  parent: WorkflowInstance;
  /** 父实例当前阶段——子节点固定挂在该阶段下 */
  parentStage: string;
  /** 阶段内调用位置（角色序号 / 细化轮次 / 唯一调用） */
  callKey: string;
  kind: WorkflowKind;
  /** 子实例初始阶段，缺省取该 kind 首个阶段 */
  stage?: string;
  targetId?: string | null;
}

/**
 * 运行实例存储：一次逻辑调用一行，父子按 parent_id 组织。
 *
 * 关键不变量（与设计文档一致）：
 * - 同一父级、同一父阶段、同一调用位置至多一个子实例（唯一索引）；
 * - 子实例只能挂到同小说、kind 合规的父实例（复合外键 + 代码校验）；
 * - 只有根持有执行权（owner_pid / owner_token），后代写操作校验根 token；
 * - status 三态与 reason 两值由数据库 CHECK 约束；
 * - 业务写入与阶段推进由调用方在同一事务内完成（本类只提供原语）。
 */
export class WorkflowInstanceStore {
  constructor(readonly db: Database) {}

  /** 创建根实例（未领取）。调用方负责与 novels 行的创建保持同事务。 */
  createRoot(input: CreateRootInput): WorkflowInstance {
    if (!isRootWorkflowKind(input.kind)) {
      throw new Error(`只能创建根实例，kind 应为根类型：${input.kind}`);
    }
    const stages = this.stagesOf(input.kind);
    const stage = input.stage ?? stages[0]!;
    this.assertStage(input.kind, stage);
    const id = generateUuidV7();
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO workflow_instances
      (id, novel_id, parent_id, kind, stage, parent_stage, call_key, target_id,
       status, reason, system, messages, input, checkpoint, result,
       attempt, revision, owner_pid, owner_token, created_at, updated_at)
      VALUES (?, ?, NULL, ?, ?, NULL, NULL, ?, 'pending', NULL, NULL, '[]', NULL, NULL, NULL,
              1, 0, NULL, NULL, ?, ?)`)
      .run(id, input.novelId, input.kind, stage, input.targetId ?? null, now, now);
    return this.require(id);
  }

  /**
   * 按「父 ID + 父阶段 + 调用位置」查找或创建子实例。
   * 已存在时返回原行（恢复不重复建），并校验 kind 未被改写。
   */
  findOrCreateChild(input: FindOrCreateChildInput): WorkflowInstance {
    const { parent, parentStage, callKey, kind } = input;
    this.assertStage(parent.kind, parentStage);
    if (!canHaveChildKind(parent.kind, kind)) {
      throw new Error(`父类型 ${parent.kind} 不允许包含子类型 ${kind}`);
    }
    if (parent.status === "complete") {
      throw new Error("已完成的实例不能再创建子实例");
    }
    const stages = this.stagesOf(kind);
    const stage = input.stage ?? stages[0]!;
    this.assertStage(kind, stage);

    const existing = this.db
      .prepare(`SELECT * FROM workflow_instances
        WHERE parent_id = ? AND parent_stage = ? AND call_key = ?`)
      .get(parent.id, parentStage, callKey) as InstanceRow | null;
    if (existing) {
      const found = toInstance(existing);
      if (found.kind !== kind) {
        throw new Error(
          `调用位置 ${parentStage}/${callKey} 已登记为 ${found.kind}，不能作为 ${kind} 复用`,
        );
      }
      return found;
    }

    const id = generateUuidV7();
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO workflow_instances
      (id, novel_id, parent_id, kind, stage, parent_stage, call_key, target_id,
       status, reason, system, messages, input, checkpoint, result,
       attempt, revision, owner_pid, owner_token, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, '[]', NULL, NULL, NULL,
              1, 0, NULL, NULL, ?, ?)`)
      .run(
        id, parent.novelId, parent.id, kind, stage, parentStage, callKey,
        input.targetId ?? null, now, now,
      );
    return this.require(id);
  }

  get(id: string): WorkflowInstance | undefined {
    const row = this.db.prepare("SELECT * FROM workflow_instances WHERE id = ?").get(id) as InstanceRow | null;
    return row ? toInstance(row) : undefined;
  }

  require(id: string): WorkflowInstance {
    const instance = this.get(id);
    if (!instance) throw new Error(`运行实例不存在：${id}`);
    return instance;
  }

  /** 沿 parent_id 找回根；外部恢复标识始终是根 ID。 */
  findRoot(instance: WorkflowInstance): WorkflowInstance {
    let current = instance;
    const guard = new Set<string>([current.id]);
    while (current.parentId !== null) {
      const parent = this.get(current.parentId);
      if (!parent) {
        throw new Error(`运行实例 ${current.id} 的父实例缺失：${current.parentId}`);
      }
      if (guard.has(parent.id)) throw new Error(`运行实例父子链存在环：${parent.id}`);
      guard.add(parent.id);
      current = parent;
    }
    if (!isRootWorkflowKind(current.kind)) {
      throw new Error(`运行实例 ${current.id} 的根类型非法：${current.kind}`);
    }
    return current;
  }

  /** 子实例列表（按创建顺序），恢复时按调用位置匹配。 */
  listChildren(parentId: string): WorkflowInstance[] {
    const rows = this.db
      .prepare("SELECT * FROM workflow_instances WHERE parent_id = ? ORDER BY created_at, id")
      .all(parentId) as InstanceRow[];
    return rows.map(toInstance);
  }

  findChild(parentId: string, parentStage: string, callKey: string): WorkflowInstance | undefined {
    const row = this.db
      .prepare(`SELECT * FROM workflow_instances
        WHERE parent_id = ? AND parent_stage = ? AND call_key = ?`)
      .get(parentId, parentStage, callKey) as InstanceRow | null;
    return row ? toInstance(row) : undefined;
  }

  /**
   * 未完成的根摘要（客户端恢复列表）。
   * 只返回 pending / failure 的根；目标可选按小说过滤。
   */
  listPendingRoots(novelId?: string): WorkflowInstanceSummary[] {
    const sql = `SELECT * FROM workflow_instances
      WHERE parent_id IS NULL AND superseded_at IS NULL AND status != 'complete'${novelId === undefined ? "" : " AND novel_id = ?"}
      ORDER BY created_at, id`;
    const rows = (novelId === undefined
      ? this.db.prepare(sql).all()
      : this.db.prepare(sql).all(novelId)) as InstanceRow[];
    return rows
      .map(toInstance)
      .filter((instance) => isRootWorkflowKind(instance.kind))
      .map((instance) => ({
        id: instance.id,
        kind: instance.kind,
        targetId: instance.targetId,
        stage: instance.stage,
        status: instance.status,
        reason: instance.reason,
        updatedAt: instance.updatedAt,
      }));
  }

  /** 同一小说 + kind + 目标下未完成且非本 ID 的根（互斥约束的显式检查）。 */
  findOtherPendingRoot(
    kind: WorkflowKind,
    novelId: string,
    targetId: string | null,
    exceptId?: string,
  ): WorkflowInstance | undefined {
    const rows = this.db
      .prepare(`SELECT * FROM workflow_instances
        WHERE parent_id IS NULL AND kind = ? AND novel_id = ? AND target_id IS ?
          AND superseded_at IS NULL AND status != 'complete'`)
      .all(kind, novelId, targetId) as InstanceRow[];
    return rows
      .map(toInstance)
      .find((instance) => instance.id !== exceptId);
  }

  /** 同一小说 + kind + 目标的未完成根（最新的一个）；恢复默认入口。 */
  findPendingRoot(kind: WorkflowKind, novelId: string, targetId: string | null): WorkflowInstance | undefined {
    const row = this.db
      .prepare(`SELECT * FROM workflow_instances
        WHERE parent_id IS NULL AND kind = ? AND novel_id = ? AND target_id IS ?
          AND superseded_at IS NULL AND status != 'complete'
        ORDER BY created_at DESC, id DESC LIMIT 1`)
      .get(kind, novelId, targetId) as InstanceRow | null;
    return row ? toInstance(row) : undefined;
  }

  /** 同一小说 + kind + 目标的最新根（含已完成），用于「同目标不重复执行」判定。 */
  findLatestRoot(kind: WorkflowKind, novelId: string, targetId: string | null): WorkflowInstance | undefined {
    const row = this.db
      .prepare(`SELECT * FROM workflow_instances
        WHERE parent_id IS NULL AND kind = ? AND novel_id = ? AND target_id IS ? AND superseded_at IS NULL
        ORDER BY created_at DESC, id DESC LIMIT 1`)
      .get(kind, novelId, targetId) as InstanceRow | null;
    return row ? toInstance(row) : undefined;
  }

  private assertAvailable(root: WorkflowInstance): void {
    if (this.db.prepare("SELECT 1 FROM workflow_instances WHERE id=? AND superseded_at IS NOT NULL").get(root.id)) {
      throw new Error("该重生成任务已被替代，请返回书库");
    }
    if (root.ownerPid !== null && isAlive(root.ownerPid)) throw new Error("运行仍被活进程占用");
  }

  /** 仅在领取新根的事务内调用。保留旧根、子实例和已确认提案。 */
  supersedeRegen(rootId: string): void {
    const root = this.require(rootId);
    this.assertAvailable(root);
    if (!this.db.inTransaction || root.kind !== "regen-outline" || root.parentId || root.status === "complete"
      || this.listChildren(root.id).some(c => c.kind === "outline" && (c.result as { save_tree?: unknown })?.save_tree)) {
      throw new Error("任务已变化，无法替换");
    }
    this.db.prepare(`UPDATE workflow_instances SET superseded_at=?,owner_pid=NULL,owner_token=NULL,
      revision=revision+1 WHERE id=?`).run(new Date().toISOString(), root.id);
  }

  /**
   * 领取根的执行权：同一 immediate 事务内校验状态与活进程占用，轮换随机 token。
   * 死进程可接管（SIGKILL 后由新进程回收）。
   */
  acquireRoot(id: string): InstanceToken {
    return this.db.transaction(() => {
      const instance = this.require(id);
      if (instance.parentId !== null) throw new Error("只有根实例可领取执行权");
      if (instance.status === "complete") throw new Error("运行已完成，不能再次执行");
      this.assertAvailable(instance);
      const token = generateUuidV7();
      this.db.prepare(`UPDATE workflow_instances
        SET owner_pid = ?, owner_token = ?, status = 'pending', reason = NULL,
            revision = revision + 1, updated_at = ?
        WHERE id = ?`)
        .run(process.pid, token, new Date().toISOString(), id);
      return { id, token };
    }).immediate();
  }

  /** 释放执行权（手动停止 / 正常收尾后），保持当前 status 与 stage。 */
  releaseRoot(id: string, token: string): void {
    this.assertOwned(id, token);
    this.db.prepare(`UPDATE workflow_instances
      SET owner_pid = NULL, owner_token = NULL, revision = revision + 1, updated_at = ?
      WHERE id = ?`)
      .run(new Date().toISOString(), id);
  }

  /**
   * 推进阶段或改写状态：携带执行权校验，并递增 revision。
   * 过期回调由执行权 token 轮换拒绝（接管后旧 token 失效），不按 revision 比较。
   */
  update(
    target: InstanceToken,
    patch: {
      stage?: string;
      input?: unknown;
      checkpoint?: unknown;
      result?: unknown;
      system?: string | null;
      messages?: ModelMessage[];
      status?: WorkflowStatus;
      reason?: WorkflowFailureReason | null;
      /** 阶段重启时递增（新一次尝试，旧回调不得覆盖） */
      attempt?: number;
    },
  ): WorkflowInstance {
    return this.db.transaction(() => {
      const instance = this.assertOwned(target.id, target.token);
      const assignments: string[] = ["revision = revision + 1", "updated_at = ?"];
      const values: Array<string | number | null> = [new Date().toISOString()];

      if (patch.stage !== undefined) {
        this.assertStage(instance.kind, patch.stage);
        assignments.push("stage = ?");
        values.push(patch.stage);
      }
      if (patch.input !== undefined) {
        assignments.push("input = ?");
        values.push(encodeJson(patch.input));
      }
      if (patch.checkpoint !== undefined) {
        assignments.push("checkpoint = ?");
        values.push(encodeJson(patch.checkpoint));
      }
      if (patch.result !== undefined) {
        assignments.push("result = ?");
        values.push(encodeJson(patch.result));
      }
      if (patch.system !== undefined) {
        assignments.push("system = ?");
        values.push(patch.system);
      }
      if (patch.attempt !== undefined) {
        if (!Number.isInteger(patch.attempt) || patch.attempt < 1) {
          throw new Error(`attempt 必须为不小于 1 的整数：${patch.attempt}`);
        }
        assignments.push("attempt = ?");
        values.push(patch.attempt);
      }
      if (patch.messages !== undefined) {
        assignments.push("messages = ?");
        values.push(encodeMessages(patch.messages));
      }
      if (patch.status !== undefined || patch.reason !== undefined) {
        const status = patch.status ?? instance.status;
        const reason = patch.reason === undefined
          ? (status === "failure" ? instance.reason : null)
          : patch.reason;
        this.assertStatusReason(status, reason);
        assignments.push("status = ?", "reason = ?");
        values.push(status, reason);
      }
      values.push(target.id);
      const result = this.db
        .prepare(`UPDATE workflow_instances SET ${assignments.join(", ")} WHERE id = ?`)
        .run(...values);
      if (result.changes === 0) throw new Error(`运行实例更新失败：${target.id}`);
      return this.require(target.id);
    }).immediate();
  }

  /** 标记完成：与最后一次业务写入同事务由调用方包住；完成即释放执行权。 */
  complete(target: InstanceToken, result?: unknown): WorkflowInstance {
    const updated = this.update(target, {
      status: "complete",
      reason: null,
      ...(result === undefined ? {} : { result }),
    });
    this.db.prepare(`UPDATE workflow_instances
      SET owner_pid = NULL, owner_token = NULL WHERE id = ?`)
      .run(target.id);
    return this.require(updated.id);
  }

  /** 标记失败：reason 必填且限定字面值；失败即释放执行权（供显式重试或他人接管）。 */
  fail(target: InstanceToken, reason: WorkflowFailureReason, error?: unknown): WorkflowInstance {
    const detail = summarizeError(error);
    const instance = this.assertOwned(target.id, target.token);
    const results = { ...((instance.result ?? {}) as Record<string, unknown>) };
    // 异常摘要写进 result.__error（与 failChain 一致），不改动 checkpoint（跨阶段业务数据）
    if (detail !== undefined) results.__error = detail;
    const updated = this.update(target, {
      status: "failure",
      reason,
      result: results,
    });
    this.db.prepare(`UPDATE workflow_instances
      SET owner_pid = NULL, owner_token = NULL WHERE id = ?`)
      .run(target.id);
    return this.require(updated.id);
  }

  /**
   * 用户显式重试失败根：本行及其失败后代在一次事务内 failure → pending，
   * 清 reason、递增 attempt（阶段重启语义）、重置消息；其他 complete 子节点直接复用。
   * 只翻转状态与释放占用，不抢占——随后由 `acquireRoot` 正常领取。
   */
  retryRoot(rootId: string): void {
    this.db.transaction(() => {
      const root = this.require(rootId);
      if (root.parentId !== null) throw new Error("只有根实例可发起重试");
      if (root.kind === "regen-outline") this.assertAvailable(root);
      if (root.status === "complete") throw new Error("运行已完成，无需重试");
      const now = new Date().toISOString();
      for (const instance of this.collectChain(root.id)) {
        if (instance.status !== "failure") continue;
        // 重试即清掉上一次失败的异常摘要（诊断信息不跨尝试残留）
        const results = { ...((instance.result ?? {}) as Record<string, unknown>) };
        delete results.__error;
        this.db.prepare(`UPDATE workflow_instances
          SET status = 'pending', reason = NULL, attempt = attempt + 1,
              result = ?, messages = '[]', revision = revision + 1, updated_at = ?
          WHERE id = ?`)
          .run(encodeJson(results), now, instance.id);
      }
      this.db.prepare(`UPDATE workflow_instances
        SET owner_pid = NULL, owner_token = NULL, revision = revision + 1, updated_at = ?
        WHERE id = ?`)
        .run(now, root.id);
    }).immediate();
  }

  /** 本根下全部后代实例（用于失败标记与重试，广度优先）。 */
  collectChain(rootId: string): WorkflowInstance[] {
    const collected: WorkflowInstance[] = [];
    const queue = [rootId];
    const seen = new Set<string>();
    while (queue.length > 0) {
      const id = queue.shift()!;
      if (seen.has(id)) continue;
      seen.add(id);
      const instance = this.get(id);
      if (!instance) continue;
      collected.push(instance);
      for (const child of this.listChildren(id)) queue.push(child.id);
    }
    return collected;
  }

  /** 把发生异常的实例及其待定祖先标为 workflow error（同一短事务）。 */
  failChain(chain: WorkflowInstance[], reason: WorkflowFailureReason, error?: unknown): void {
    this.db.transaction(() => {
      const now = new Date().toISOString();
      // 原始异常的可展示摘要写进 result.__error（reason 保持枚举，列表只暴露枚举）；
      // 重试时随 retryRoot 清除，避免旧失败信息残留
      const detail = summarizeError(error);
      for (const instance of chain) {
        if (instance.status === "complete") continue;
        const results = { ...((instance.result ?? {}) as Record<string, unknown>) };
        if (detail !== undefined) results.__error = detail;
        this.db.prepare(`UPDATE workflow_instances
          SET status = 'failure', reason = ?, result = ?, revision = revision + 1, updated_at = ?
          WHERE id = ? AND superseded_at IS NULL AND status != 'complete'`)
          .run(reason, encodeJson(results), now, instance.id);
      }
    }).immediate();
  }

  private assertOwned(id: string, token: string): WorkflowInstance {
    const instance = this.require(id);
    const root = this.findRoot(instance);
    if (root.ownerToken === null || root.ownerToken !== token) {
      throw new Error("运行执行权已失效（token 过期或已被接管），拒绝写入");
    }
    if (root.ownerPid !== null && !isAlive(root.ownerPid)) {
      throw new Error("运行持有进程已退出，拒绝写入");
    }
    return instance;
  }

  private assertStage(kind: WorkflowKind, stage: string): void {
    if (!isStageOfKind(kind, stage)) {
      throw new Error(`阶段 ${stage} 不属于运行类型 ${kind}（合法阶段：${this.stagesOf(kind).join(" / ")}）`);
    }
  }

  private assertStatusReason(status: WorkflowStatus, reason: WorkflowFailureReason | null): void {
    if (status === "failure" && reason === null) {
      throw new Error("失败状态必须给出原因");
    }
    if (status !== "failure" && reason !== null) {
      throw new Error("非失败状态不能携带原因");
    }
  }

  private stagesOf(kind: WorkflowKind): readonly string[] {
    const stages = WORKFLOW_STAGES[kind];
    if (!stages) throw new Error(`未知运行类型：${kind}`);
    return stages;
  }
}
