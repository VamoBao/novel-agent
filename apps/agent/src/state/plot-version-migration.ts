import type { Database } from "bun:sqlite";
import { plotDirectionSchema, samePlot, type PlotDirection, type PlotSource } from "@novel/shared";

export const PLOT_TABLES_SQL = `
  CREATE TABLE IF NOT EXISTS plot_directions (
    novel_id TEXT NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
    version INTEGER NOT NULL CHECK(version >= 1),
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY(novel_id, version)
  );
  CREATE TABLE IF NOT EXISTS outline_plot_sources (
    novel_id TEXT NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
    outline_version INTEGER NOT NULL CHECK(outline_version >= 1),
    plot_version INTEGER,
    origin TEXT NOT NULL,
    PRIMARY KEY(novel_id, outline_version),
    FOREIGN KEY(novel_id, plot_version) REFERENCES plot_directions(novel_id, version) ON DELETE CASCADE,
    CHECK ((origin IN ('none','unknown') AND plot_version IS NULL)
      OR (origin='baseline' AND plot_version IS NOT NULL AND plot_version=1)
      OR (origin='generated' AND plot_version IS NOT NULL))
  );
`;

export const ROOT_INDEX_SQL = `
  CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_instances_root_target
    ON workflow_instances(novel_id, kind, COALESCE(target_id, ''))
    WHERE parent_id IS NULL AND status != 'complete' AND kind != 'polish-character'
      AND superseded_at IS NULL;
`;

type Evidence = { kind: string; result: string; child: string | null };
function sourceFromEvidence(rows: Evidence[], partId: string, first?: PlotDirection): PlotSource {
  for (const row of rows) {
    const tree = JSON.parse(row.child ?? "{}")?.save_tree;
    const nodes = Array.isArray(tree) ? tree : tree?.nodes;
    if (!Array.isArray(nodes) || !nodes.some(node => node?.id === partId)) continue;
    const root = JSON.parse(row.result);
    if (row.kind === "create" && root?.plot_direction && first) {
      return { origin: "generated", plotVersion: 1 };
    }
    const input = root?.load_context?.plotDirection;
    if (input === null) return { origin: "none", plotVersion: null };
    if (input !== undefined) {
      if (!first) throw new Error("大纲已使用剧情走向，但缺少正式记录");
      return samePlot(input, first)
        ? { origin: "generated", plotVersion: 1 }
        : { origin: "unknown", plotVersion: null };
    }
  }
  return first ? { origin: "baseline", plotVersion: 1 } : { origin: "none", plotVersion: null };
}

/** v33 的首版不可修改。只用同书已提交的建树节点匹配旧工作流。 */
export function migratePlotVersions(db: Database): void {
  db.transaction(() => {
    if (Number(db.query("PRAGMA user_version").values()[0]?.[0]) >= 34) return;
    const hasColumn = (table: string, name: string) =>
      db.query("SELECT 1 FROM pragma_table_info(?) WHERE name=?").get(table, name);
    if (!hasColumn("workflow_instances", "superseded_at")) {
      db.exec("ALTER TABLE workflow_instances ADD COLUMN superseded_at TEXT");
    }
    db.exec("DROP INDEX IF EXISTS idx_workflow_instances_root_target");
    db.exec(ROOT_INDEX_SQL);
    const legacy = !hasColumn("plot_directions", "version");
    if (legacy) db.exec("ALTER TABLE plot_directions RENAME TO plot_directions_v33");
    db.exec(PLOT_TABLES_SQL);
    if (legacy) {
      db.exec("INSERT INTO plot_directions SELECT novel_id,1,payload,created_at FROM plot_directions_v33");
      db.exec("DROP TABLE plot_directions_v33");
    }
    const first = new Map<string, PlotDirection>();
    for (const row of db.query<{ novel_id: string; payload: string }, []>(
      "SELECT novel_id,payload FROM plot_directions WHERE version=1").all()) {
      try {
        first.set(row.novel_id, plotDirectionSchema.parse(JSON.parse(row.payload)));
      } catch (cause) {
        throw new Error("剧情走向数据损坏，升级已回滚：" + row.novel_id, { cause });
      }
    }
    const evidence = new Map<string, Evidence[]>();
    for (const row of db.query<Evidence & { novel_id: string }, []>(`
      SELECT r.novel_id,r.kind,r.result,c.result AS child FROM workflow_instances r
      LEFT JOIN workflow_instances c ON c.parent_id=r.id AND c.kind='outline'
      WHERE r.parent_id IS NULL AND r.kind IN ('create','regen-outline') AND r.result IS NOT NULL
    `).all()) {
      const delivery: unknown = row.kind === "create" ? JSON.parse(row.result)?.plot_direction : undefined;
      if (delivery !== undefined) {
        if (!delivery || typeof delivery !== "object" || !("novelId" in delivery) || delivery.novelId !== row.novel_id) {
          throw new Error("剧情走向交付凭据无效或引用其他小说，升级已回滚：" + row.novel_id);
        }
        if (!first.has(row.novel_id)) {
          throw new Error("已有剧情走向交付凭据，但缺少正式记录：" + row.novel_id);
        }
      }
      const rows = evidence.get(row.novel_id) ?? [];
      rows.push(row);
      evidence.set(row.novel_id, rows);
    }
    if (hasColumn("outlines", "version")) {
      const insert = db.prepare("INSERT INTO outline_plot_sources VALUES (?,?,?,?)");
      for (const row of db.query<{ novel_id: string; version: number; part: string }, []>(`
        SELECT novel_id,version,min(id) AS part FROM outlines o WHERE type='part'
        AND NOT EXISTS (SELECT 1 FROM outline_plot_sources s WHERE s.novel_id=o.novel_id AND s.outline_version=o.version)
        GROUP BY novel_id,version`).all()) {
        const source = sourceFromEvidence(evidence.get(row.novel_id) ?? [], row.part, first.get(row.novel_id));
        insert.run(row.novel_id, row.version, source.plotVersion, source.origin);
      }
    }
    if (db.query("PRAGMA foreign_key_check(outline_plot_sources)").get()) throw new Error("大纲剧情来源无效");
    db.exec("PRAGMA user_version=34");
  }).immediate();
}
