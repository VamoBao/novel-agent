import type { Database } from "bun:sqlite";
import {
  plotDirectionSchema, samePlot, savePlotDirectionSchema, plotSourceSchema,
  type PlotDirection, type PlotVersion, type PlotSummary, type PlotSaveResult,
  type SavePlotDirection, type PlotSource, type PlotCreation,
} from "@novel/shared";
import { DEFAULT_DB_PATH, getDefaultDatabase, openDatabase } from "./db";
import { WorkflowInstanceStore } from "./workflow-instance-store";

export type StoredPlotDirection = PlotVersion;

export class PlotDirectionStore {
  constructor(private readonly db: Database) {}

  get database(): Database {
    return this.db;
  }

  static open(path: string = DEFAULT_DB_PATH): PlotDirectionStore {
    return new PlotDirectionStore(openDatabase(path));
  }

  get(novelId: string, version?: number): PlotVersion | null {
    const row = this.db.prepare(`SELECT version,payload,created_at FROM plot_directions
      WHERE novel_id=? ${version === undefined ? "ORDER BY version DESC LIMIT 1" : "AND version=?"}`)
      .get(...(version === undefined ? [novelId] : [novelId, version])) as
      { version: number; payload: string; created_at: string } | null;
    if (!row) return null;
    try {
      const direction = plotDirectionSchema.parse(JSON.parse(row.payload));
      return { version: row.version, direction, createdAt: row.created_at };
    } catch (cause) {
      throw new Error(`小说 ${novelId} 的剧情走向数据损坏（第 ${row.version} 版）`, { cause });
    }
  }

  history(novelId: string): PlotSummary[] {
    return this.db.query<PlotSummary, [string]>(
      "SELECT version,created_at AS createdAt FROM plot_directions WHERE novel_id=? ORDER BY version DESC",
    ).all(novelId);
  }

  outlineVersion(novelId: string): number | null {
    const rows = this.db.query<{ version: number }, [string]>(
      "SELECT DISTINCT version FROM outlines WHERE novel_id=? AND type='part' AND is_current_version=1",
    ).all(novelId);
    if (rows.length > 1) throw new Error("当前大纲版本不唯一");
    return rows[0]?.version ?? null;
  }

  source(novelId: string, outlineVersion: number): PlotSource {
    const source = this.readSource(novelId, outlineVersion);
    if (!source) throw new Error("大纲缺少剧情来源记录");
    return source;
  }

  private readSource(novelId: string, outlineVersion: number): PlotSource | null {
    const row = this.db.prepare(`SELECT plot_version AS plotVersion,origin FROM outline_plot_sources
      WHERE novel_id=? AND outline_version=?`).get(novelId, outlineVersion);
    if (!row) return null;
    const source = plotSourceSchema.parse(row);
    if (source.plotVersion !== null && !this.get(novelId, source.plotVersion)) {
      throw new Error("大纲引用的剧情版本缺失");
    }
    return source;
  }

  /** 书库首存与详情共用同一份检查，旧书无来源证据时保留未知状态。 */
  creation(novelId: string, outlineVersion: number | null): PlotCreation {
    const source = outlineVersion === null ? null
      : this.readSource(novelId, outlineVersion) ?? { origin: "unknown", plotVersion: null } as const;
    const workflows = new WorkflowInstanceStore(this.db);
    const root = workflows.findLatestRoot("create", novelId, null);
    let blockedReason: string | null = null;
    if (root && root.status !== "complete") {
      blockedReason = "请先完成小说创建，再添加剧情走向";
    } else if (root) {
      const delivery = (root.result as { plot_direction?: { novelId: string; skipped?: boolean } } | null)?.plot_direction;
      const child = workflows.findChild(root.id, "plot_direction", "plot-direction");
      const persisted = (child?.result as { persist?: unknown } | null)?.persist;
      if (persisted || (delivery !== undefined && (delivery?.novelId !== novelId || delivery.skipped !== true))) {
        blockedReason = "已有剧情走向交付凭据，但缺少正式记录";
      }
    }
    return { outlineVersion, source, blockedReason };
  }

  bind(novelId: string, outlineVersion: number, source: PlotSource): void {
    plotSourceSchema.parse(source);
    this.db.prepare("INSERT INTO outline_plot_sources(novel_id,outline_version,plot_version,origin) VALUES (?,?,?,?)")
      .run(novelId, outlineVersion, source.plotVersion, source.origin);
  }

  /** 新建流程重入时只核对首版，不能把后续编辑当成初次交付。 */
  saveOnce(novelId: string, direction: PlotDirection): PlotVersion {
    const normalized = plotDirectionSchema.parse(direction);
    return this.db.transaction(() => {
      const existing = this.get(novelId, 1);
      if (existing) {
        if (!samePlot(existing.direction, normalized)) throw new Error("已有不同的剧情走向记录，禁止覆盖");
        return existing;
      }
      if (this.get(novelId)) throw new Error("缺少剧情走向首版");
      return this.insert(novelId, 1, normalized);
    }).immediate();
  }

  append(input: SavePlotDirection): PlotSaveResult {
    const { novelId, direction, expectedOutlineVersion, baseVersion } = savePlotDirectionSchema.parse(input);
    return this.db.transaction(() => {
      const current = this.get(novelId);
      if ((current?.version ?? null) !== baseVersion || this.outlineVersion(novelId) !== expectedOutlineVersion) {
        throw new Error("剧情走向或大纲版本已变更，请核对最新内容再保存");
      }
      if (!current) {
        if (!this.db.query("SELECT 1 FROM novels WHERE id=?").get(novelId)) throw new Error("小说不存在");
        const { blockedReason, source } = this.creation(novelId, expectedOutlineVersion);
        if (blockedReason) throw new Error(blockedReason);
        if (expectedOutlineVersion !== null && source?.origin === "unknown") {
          this.db.prepare(`INSERT INTO outline_plot_sources(novel_id,outline_version,plot_version,origin)
            VALUES (?,?,NULL,'unknown') ON CONFLICT(novel_id,outline_version) DO NOTHING`)
            .run(novelId, expectedOutlineVersion);
        }
        return { changed: true, saved: this.insert(novelId, 1, direction) };
      }
      if (samePlot(current.direction, direction)) return { changed: false, saved: current };
      return { changed: true, saved: this.insert(novelId, current.version + 1, direction) };
    }).immediate();
  }

  private insert(novelId: string, version: number, direction: PlotDirection): PlotVersion {
    const createdAt = new Date().toISOString();
    this.db.prepare("INSERT INTO plot_directions(novel_id,version,payload,created_at) VALUES (?,?,?,?)")
      .run(novelId, version, JSON.stringify(direction), createdAt);
    return { version, direction, createdAt };
  }

  close(): void { this.db.close(); }
}

let defaultStore: PlotDirectionStore | undefined;
export function getDefaultPlotDirectionStore(): PlotDirectionStore {
  return defaultStore ??= new PlotDirectionStore(getDefaultDatabase());
}
