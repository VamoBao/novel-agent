import type { Database } from "bun:sqlite";
import { plotDirectionSchema, type PlotDirection } from "@novel/shared";
import { DEFAULT_DB_PATH, getDefaultDatabase, openDatabase } from "./db";

interface PlotDirectionRow {
  novel_id: string;
  payload: string;
  created_at: string;
}

/** 正式记录读取结果：未采集（无记录）与已采集分开表达 */
export interface StoredPlotDirection {
  direction: PlotDirection;
  createdAt: string;
}

/**
 * 剧情走向持久化（v33 plot_directions）。
 *
 * 每本书最多一行，只允许首次写入：首次确认时 INSERT，之后仅能按书读取。
 * 草稿与模型请求快照留在 workflow_instances.checkpoint，不从这里读取。
 * 与 NovelStore / WorkflowInstanceStore 共用同一数据库连接。
 */
export class PlotDirectionStore {
  constructor(private readonly db: Database) {}

  get database(): Database {
    return this.db;
  }

  static open(path: string = DEFAULT_DB_PATH): PlotDirectionStore {
    return new PlotDirectionStore(openDatabase(path));
  }

  /** 读取本书正式记录；未采集返回 null。JSON 损坏或结构不符抛错（不静默吞掉） */
  get(novelId: string): StoredPlotDirection | null {
    const row = this.db
      .prepare("SELECT novel_id, payload, created_at FROM plot_directions WHERE novel_id = ?")
      .get(novelId) as PlotDirectionRow | null;
    if (!row) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.payload);
    } catch (error) {
      throw new Error(`小说 ${novelId} 的剧情走向数据损坏：JSON 解析失败`, { cause: error });
    }
    const direction = plotDirectionSchema.safeParse(parsed);
    if (!direction.success) {
      throw new Error(
        `小说 ${novelId} 的剧情走向数据损坏：${direction.error.issues[0]?.message ?? "结构不合法"}`,
        { cause: direction.error },
      );
    }
    return { direction: direction.data, createdAt: row.created_at };
  }

  /**
   * 首次写入（幂等）：已有记录与本次终稿完全一致时复用（恢复重入不报错），
   * 不一致时拒绝覆盖——正式记录只增不改。
   *
   * 单条 INSERT 自身原子；「写入正式行 + 工作流阶段推进」的整块原子性由调用方
   * 经 `runStageTx` 的同一事务保证。
   */
  saveOnce(novelId: string, direction: PlotDirection): StoredPlotDirection {
    const normalized = plotDirectionSchema.parse(direction);
    const existing = this.get(novelId);
    if (existing) {
      if (JSON.stringify(existing.direction) !== JSON.stringify(normalized)) {
        throw new Error(
          `小说 ${novelId} 已有不同的剧情走向记录，禁止覆盖；请以库内记录为准`,
        );
      }
      return existing;
    }
    const createdAt = new Date().toISOString();
    this.db
      .prepare("INSERT INTO plot_directions (novel_id, payload, created_at) VALUES (?, ?, ?)")
      .run(novelId, JSON.stringify(normalized), createdAt);
    return { direction: normalized, createdAt };
  }

  close(): void {
    this.db.close();
  }
}

let defaultStore: PlotDirectionStore | undefined;

/** 默认全局 store（懒加载，与其他 store 共享默认数据库连接） */
export function getDefaultPlotDirectionStore(): PlotDirectionStore {
  defaultStore ??= new PlotDirectionStore(getDefaultDatabase());
  return defaultStore;
}
