import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  CHARACTER_FIELD_PATHS,
  characterSchema,
  readCharacterField,
  type Character,
} from "@novel/shared";
import { migratePlotVersions, PLOT_TABLES_SQL, ROOT_INDEX_SQL } from "./plot-version-migration";
import { generateUuidV7 } from "./id";

/** 数据库文件路径（相对项目根；可用环境变量 NOVEL_DB_PATH 覆盖，测试用） */
export const DEFAULT_DB_PATH = process.env.NOVEL_DB_PATH ?? "data/novel.db";

/** schema 版本：结构变更时递增；4→5 起 client 书库已投产，仅做保数据的增量迁移，
 *  DROP 重建仅保留给开发期旧库（<4），更高版本拒绝打开 */
const SCHEMA_VERSION = 34;
const ALIASES_SQL = `
  CREATE TABLE IF NOT EXISTS outline_character_aliases (
    novel_id TEXT NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    alias TEXT NOT NULL,
    character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
    PRIMARY KEY(novel_id, version, alias)
  );
`;
const CAST_SQL = `
  CREATE TABLE IF NOT EXISTS chapter_characters (
    chapter_id TEXT NOT NULL REFERENCES outlines(id) ON DELETE CASCADE,
    character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK(length(trim(role)) > 0),
    sort INTEGER NOT NULL CHECK(sort > 0 AND typeof(sort) = 'integer'),
    PRIMARY KEY(chapter_id, character_id), UNIQUE(chapter_id, sort)
  );
  CREATE TABLE IF NOT EXISTS planned_character_names (
    root_id TEXT NOT NULL REFERENCES workflow_instances(id) ON DELETE CASCADE,
    temp_id TEXT NOT NULL,
    name TEXT NOT NULL CHECK(length(trim(name)) > 0),
    PRIMARY KEY(root_id, temp_id), UNIQUE(root_id, name)
  );
  CREATE TABLE IF NOT EXISTS planned_characters (
    root_id TEXT NOT NULL REFERENCES workflow_instances(id) ON DELETE CASCADE,
    temp_id TEXT NOT NULL,
    character_id TEXT NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
    PRIMARY KEY(root_id, temp_id)
  );
`;

/** 剧情走向（v33）：每本书最多一行，payload 为规范化的五字段 JSON；
 *  只读生命周期——只允许首次写入，草稿与请求快照留在工作流实例行 */
const CREATE_PLOT_DIRECTIONS_SQL = `
  CREATE TABLE IF NOT EXISTS plot_directions (
    novel_id TEXT PRIMARY KEY NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
    payload TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`;

const DOCUMENTS_SQL = `
  CREATE TABLE IF NOT EXISTS documents (
    id TEXT PRIMARY KEY,
    novel_id TEXT NOT NULL REFERENCES novels(id),
    chapter_id TEXT NOT NULL REFERENCES outlines(id),
    file_path TEXT NOT NULL DEFAULT '',
    word_count INTEGER NOT NULL CHECK (word_count >= 0),
    style_score INTEGER CHECK (style_score IS NULL OR (style_score BETWEEN 0 AND 100)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    is_current INTEGER NOT NULL DEFAULT 1 CHECK (is_current IN (0, 1)),
    parent_document_id TEXT REFERENCES documents(id),
    source TEXT NOT NULL DEFAULT 'generated' CHECK (source IN ('generated', 'reviewed', 'manual')),
    owner_id TEXT,
    UNIQUE (chapter_id, revision)
  );
  CREATE INDEX IF NOT EXISTS idx_documents_novel_id ON documents(novel_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_documents_current ON documents(chapter_id) WHERE is_current = 1;
  CREATE TABLE IF NOT EXISTS document_statuses (
    document_id TEXT PRIMARY KEY NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('draft', 'final', 'published'))
  );
`;

const CHAPTER_REVIEW_SQL = `
  CREATE TABLE IF NOT EXISTS chapter_revision_counters (
    chapter_id TEXT PRIMARY KEY REFERENCES outlines(id) ON DELETE CASCADE,
    revision INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS document_edit_sessions (
    id TEXT PRIMARY KEY,
    chapter_id TEXT NOT NULL REFERENCES outlines(id) ON DELETE CASCADE,
    base_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('editing', 'committed', 'discarded'))
  );
  CREATE TABLE IF NOT EXISTS chapter_review_runs (
    id TEXT PRIMARY KEY,
    chapter_id TEXT NOT NULL REFERENCES outlines(id) ON DELETE CASCADE,
    active INTEGER NOT NULL CHECK (active IN (0, 1)),
    state TEXT NOT NULL
  );
  CREATE UNIQUE INDEX IF NOT EXISTS idx_active_chapter_review
    ON chapter_review_runs(chapter_id) WHERE active = 1;
  CREATE TABLE IF NOT EXISTS chapter_review_issues (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES chapter_review_runs(id) ON DELETE CASCADE,
    closed_document_id TEXT REFERENCES documents(id) ON DELETE SET NULL,
    state TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS document_review_issues (
    document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    issue_id TEXT NOT NULL REFERENCES chapter_review_issues(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('closed', 'fixed')),
    PRIMARY KEY (document_id, issue_id)
  );
`;


const CREATE_TOKEN_USAGE_SQL = `
  CREATE TABLE IF NOT EXISTS llm_token_usage (
    id TEXT PRIMARY KEY NOT NULL,
    received_at_ms INTEGER NOT NULL,
    usage_date TEXT NOT NULL,
    model_name TEXT NOT NULL CHECK (length(trim(model_name)) > 0),
    input_tokens INTEGER CHECK (input_tokens >= 0),
    output_tokens INTEGER CHECK (output_tokens >= 0),
    cache_read_tokens INTEGER CHECK (cache_read_tokens >= 0),
    cache_rate REAL GENERATED ALWAYS AS (
      CASE WHEN input_tokens > 0 AND cache_read_tokens <= input_tokens
        THEN 1.0 * cache_read_tokens / input_tokens
      END
    ) STORED,
    total_tokens INTEGER CHECK (total_tokens >= 0)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS idx_llm_token_usage_date_model ON llm_token_usage(usage_date, model_name);
`;

/**
 * 分层运行实例表（v26）：一次逻辑调用一行，父子按 parent_id 组织。
 *
 * 与旧 workflow_runs / workflow_steps / agent_message_traces 的区别是「实例即节点」——
 * 子 Agent 拥有独立行与自身阶段、checkpoint 和消息，恢复沿 parent_id 逐层递归。
 *
 * - 根实例的 novels 行与根实例同事务创建，恢复标识始终是根 ID；
 * - 子实例只能挂到同小说、kind 合规的父实例（UNIQUE(id, novel_id) + 复合自引用外键）；
 * - (parent_id, parent_stage, call_key) 唯一：同一调用位置只有一个子节点；
 * - status 三态与 reason 两值由 CHECK 联合约束；
 * - 执行权只在根（owner_pid / owner_token），后代写入在事务内校验根 token。
 */
const CREATE_WORKFLOW_INSTANCES_SQL = `
  CREATE TABLE IF NOT EXISTS workflow_instances (
    id TEXT PRIMARY KEY,
    novel_id TEXT NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
    parent_id TEXT,
    kind TEXT NOT NULL,
    stage TEXT NOT NULL,
    parent_stage TEXT,
    call_key TEXT,
    target_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('pending', 'complete', 'failure')),
    reason TEXT CHECK (reason IN ('workflow error', 'llm error')),
    system TEXT,
    messages TEXT NOT NULL DEFAULT '[]',
    input TEXT,
    checkpoint TEXT,
    result TEXT,
    attempt INTEGER NOT NULL DEFAULT 1 CHECK (attempt >= 1),
    revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
    superseded_at TEXT,
    owner_pid INTEGER,
    owner_token TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE (id, novel_id),
    FOREIGN KEY (parent_id, novel_id) REFERENCES workflow_instances(id, novel_id),
    -- 根无父级字段、子必须有父级与调用位置；reason 仅在 failure 时非空
    CHECK (
      (parent_id IS NULL AND parent_stage IS NULL AND call_key IS NULL)
      OR (parent_id IS NOT NULL AND parent_stage IS NOT NULL AND call_key IS NOT NULL)
    ),
    CHECK ((status = 'failure' AND reason IS NOT NULL) OR (status != 'failure' AND reason IS NULL))
  );
  CREATE INDEX IF NOT EXISTS idx_workflow_instances_novel_root
    ON workflow_instances(novel_id, status) WHERE parent_id IS NULL;
  CREATE INDEX IF NOT EXISTS idx_workflow_instances_parent
    ON workflow_instances(parent_id);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_instances_call_slot
    ON workflow_instances(parent_id, parent_stage, call_key) WHERE parent_id IS NOT NULL;
`;

/**
 * 历史运行缓存表（v22 引入，v26 已退役）。
 *
 * 仅 21→22 历史迁移段仍需要它——低版本库链式直升到 v26 时，先按 v22 形态建出
 * 旧表再由 25→26 段删除，保持迁移链完整。新库与升级后库不再创建这些表，
 * 基线 DDL 只建 workflow_instances。
 */
const CREATE_WORKFLOW_CACHE_SQL = `
  CREATE TABLE IF NOT EXISTS workflow_runs (
    id TEXT PRIMARY KEY,
    novel_id TEXT NOT NULL REFERENCES novels(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK (kind IN ('create', 'plan-chapters', 'regen-outline')),
    target_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('running', 'failed', 'completed')),
    error TEXT,
    owner_pid INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_workflow_runs_pending ON workflow_runs(novel_id, status);
  CREATE UNIQUE INDEX IF NOT EXISTS idx_workflow_runs_pending_target
    ON workflow_runs(novel_id, kind, COALESCE(target_id, '')) WHERE status != 'completed';
  CREATE TABLE IF NOT EXISTS workflow_steps (
    run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
    key TEXT NOT NULL,
    result TEXT NOT NULL,
    created_at TEXT NOT NULL,
    PRIMARY KEY (run_id, key)
  );
  CREATE TABLE IF NOT EXISTS agent_message_traces (
    id TEXT PRIMARY KEY,
    run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
    agent_name TEXT NOT NULL,
    system TEXT NOT NULL,
    messages TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'failed', 'completed')),
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_agent_message_traces_run ON agent_message_traces(run_id);
`;

/** character_migrations 建表（18→19 迁移段与基线 DDL 共用，保证两处形态一致） */
const CREATE_CHARACTER_MIGRATIONS_SQL = `
  CREATE TABLE IF NOT EXISTS character_migrations (
    id TEXT PRIMARY KEY,
    novel_id TEXT NOT NULL REFERENCES novels(id),
    character_id TEXT NOT NULL REFERENCES characters(id),
    outline_version INTEGER,
    migrate_field TEXT NOT NULL,
    old_value TEXT,
    new_value TEXT,
    start_chapter_id TEXT,
    end_chapter_id TEXT,
    trigger TEXT,
    transition_guidance TEXT,
    sequence INTEGER NOT NULL CHECK (sequence >= 1),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'confirmed', 'cancelled')),
    group_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

/** character_migration_versions 建表（被修订记录的完整 JSON 快照，与角色卡历史表区分） */
const CREATE_CHARACTER_MIGRATION_VERSIONS_SQL = `
  CREATE TABLE IF NOT EXISTS character_migration_versions (
    id TEXT PRIMARY KEY,
    migration_id TEXT NOT NULL REFERENCES character_migrations(id),
    novel_id TEXT NOT NULL REFERENCES novels(id),
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
    migration TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
`;

/**
 * 18→19 历史数据升级：固定角色基准 + 逐字段差异导入草案。
 *
 * - version=1 的角色保持原卡（首版即基准）
 * - version>1 的角色从 character_versions 的**第 1 版快照**恢复基准写入主行
 *   （id / novel_id / created_at / version / updated_at 保持稳定），随后沿
 *   「快照版本升序 + 当前卡」的变化链逐字段比较，改动项各建一条 draft 迁移
 *   （old_value = 前一版值、new_value = 后一版值、同次编辑的多个字段共用 group_id），
 *   未改字段不建迁移；历史草案不猜测起始章 / 结束章 / 诱因 / 过渡过程
 * - 找不到或校验不过第一版时**抛错回滚**（由调用方事务保证库不变），绝不把当前卡冒充第一版
 * - 原 character_versions 历史记录保留；旧正文文件与章节不被改写
 */
function migrateCharactersToMigrations(db: Database): void {
  const tableExists = (name: string): boolean =>
    db
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) !== null;
  // 非完整形态的旧库（异常版本兜底重建路径 / 早期最小化夹具）没有角色表：无数据可导入。
  if (!tableExists("characters")) return;
  if (!tableExists("character_versions")) {
    const edited = db.query("SELECT id FROM characters WHERE version > 1 LIMIT 1").get() as
      | { id: string }
      | null;
    if (edited) {
      throw new Error(`角色 ${edited.id} 缺少第一版快照：character_versions 历史表不存在`);
    }
    return;
  }

  interface LegacyCharacterRow {
    id: string;
    novel_id: string;
    name: string;
    gender: string | null;
    appearance: string | null;
    desire: string;
    fear: string;
    narrative_role: string;
    background: string;
    personality: string | null;
    character_goal: string | null;
    creation_purpose: string;
    trajectory: string | null;
    ending_direction: string;
    relationships: string | null;
    version: number;
    created_at: string;
  }
  const characters = db
    .prepare(
      `SELECT id, novel_id, name, gender, appearance, desire, fear, narrative_role,
              background, personality, character_goal, creation_purpose, trajectory,
              ending_direction, relationships, version, created_at
       FROM characters ORDER BY created_at ASC, id ASC;`,
    )
    .all() as LegacyCharacterRow[];

  const restoreSql = `
    UPDATE characters SET name = ?, gender = ?, appearance = ?, desire = ?, fear = ?,
      narrative_role = ?, background = ?, personality = ?, character_goal = ?,
      creation_purpose = ?, trajectory = ?, ending_direction = ?, relationships = ?
    WHERE id = ?;
  `;
  const insertSql = `
    INSERT INTO character_migrations (
      id, novel_id, character_id, outline_version, migrate_field, old_value, new_value,
      start_chapter_id, end_chapter_id, trigger, transition_guidance, sequence, revision,
      status, group_id, created_at, updated_at
    ) VALUES (?, ?, ?, NULL, ?, ?, ?, NULL, NULL, NULL, NULL, ?, 1, 'draft', ?, ?, ?);
  `;
  const restore = db.prepare(restoreSql);
  const insert = db.prepare(insertSql);
  const snapshotsStmt = db.prepare(
    "SELECT version, character FROM character_versions WHERE character_id = ? ORDER BY version ASC, created_at ASC;",
  );
  const now = new Date().toISOString();

  for (const row of characters) {
    if (row.version <= 1) continue;

    const current: Character = characterSchema.parse({
      basicInfo: {
        name: row.name,
        gender: row.gender ?? undefined,
        appearance: row.appearance ?? undefined,
      },
      core: { desire: row.desire, fear: row.fear, narrativeRole: row.narrative_role },
      background: row.background,
      personality: row.personality ?? undefined,
      characterGoal: row.character_goal ?? undefined,
      creationPurpose: row.creation_purpose,
      trajectory: row.trajectory ?? undefined,
      endingDirection: row.ending_direction,
      relationships: row.relationships ?? undefined,
    });

    const snapshots = snapshotsStmt.all(row.id) as Array<{ version: number; character: string }>;
    const baselineRow = snapshots.find((snapshot) => snapshot.version === 1);
    if (!baselineRow) {
      throw new Error(
        `角色「${row.name}」（${row.id}）缺少第一版快照（character_versions 无 version=1 行），无法恢复固定基准——升级中止，库未改动`,
      );
    }
    const parseCard = (json: string, label: string): Character => {
      try {
        return characterSchema.parse(JSON.parse(json));
      } catch (cause) {
        throw new Error(
          `角色「${row.name}」（${row.id}）的${label}快照损坏，无法恢复固定基准——升级中止，库未改动`,
          { cause },
        );
      }
    };
    const baseline = parseCard(baselineRow.character, "第一版");
    restore.run(
      baseline.basicInfo.name,
      baseline.basicInfo.gender ?? null,
      baseline.basicInfo.appearance ?? null,
      baseline.core.desire,
      baseline.core.fear,
      baseline.core.narrativeRole,
      baseline.background,
      baseline.personality ?? null,
      baseline.characterGoal ?? null,
      baseline.creationPurpose,
      baseline.trajectory ?? null,
      baseline.endingDirection,
      baseline.relationships ?? null,
      row.id,
    );

    // 变化链 = 历史快照（版本升序，含第 1 版）+ 主行当前卡；逐对比较相邻版本
    const chain: Character[] = [
      ...snapshots.map((snapshot) => parseCard(snapshot.character, `第 ${snapshot.version} 版`)),
      current,
    ];
    let sequence = 0;
    for (let step = 0; step + 1 < chain.length; step++) {
      const from = chain[step];
      const to = chain[step + 1];
      if (!from || !to) continue;
      const changed = CHARACTER_FIELD_PATHS.filter(
        (field) => readCharacterField(from, field) !== readCharacterField(to, field),
      );
      if (changed.length === 0) continue;
      // 同一次历史编辑的多个字段差异共用 group_id（保留来源版本关联）
      const groupId = generateUuidV7();
      for (const field of changed) {
        sequence += 1;
        insert.run(
          generateUuidV7(),
          row.novel_id,
          row.id,
          field,
          readCharacterField(from, field),
          readCharacterField(to, field),
          sequence,
          groupId,
          now,
          now,
        );
      }
    }
  }
}


/**
 * 打开（必要时创建）数据库并完成建表。
 * 主键均为应用层生成的 UUIDv7（时间有序，索引友好）：
 * - novels：小说信息（pinned / favorite 为书库管理标记；name 在大纲确认后回填；
 *   genre / narrative_pov / audience JSON / core_conflict JSON 为分阶段采集的创作条件，历史 NULL；
 *   chapter_length_min / chapter_length_max / style_pass_score 为写作偏好的小说级覆盖，
 *   NULL=未设置——正文生成按「小说级 > 系统设置 > 内置默认」解析生效值），
 *   其余业务表经 novel_id 外键关联
 * - characters：角色卡，1:N（novel_id 索引），version 为当前版本号（编辑提交递增），
 *   updated_at 为最近更新时间（编辑提交刷新——章卡据此判断已生成正文是否早于角色设定更新）
 * - character_versions：角色历史版本快照（编辑时旧卡整卡 JSON 归档），character_id 外键关联，
 *   主行 id / novel_id 稳定不变，外部引用（如伏笔的服务角色 IDs）不因编辑换代失效
 * - worldviews：世界观，1:1（novel_id 唯一），taboos 数组存 JSON 文本
 * - outlines：大纲树（部/幕两级入库，章为写作期预留），parent_id 自引用外键，多版本行并存；
 *   内容随节点入库（summary 梗概，key_plot_points 关键情节点存 JSON 文本，仅幕节点携带；
 *   登场安排在 chapter_characters 中按章有序存储）
 * - documents：章节正文元数据（一章一份，chapter_id 唯一外键挂 outlines 章节点；
 *   file_path 为正文文件相对路径——内容存文件系统 `<output>/<小说名>/<部名>/<章名>.md`，
 *   与 outlines.document_id 绑定回写列同事务维护），长文本不进库
 * - locations：小说世界的地理位置（名称 / 定位描述 / 坐标 / 图层 / 人口——
 *   x/y/layer/population 可空：自动入库只产生「名字+定位」，地图向字段留给未来编辑），
 *   parent_id 自引用外键（城市→大陆层级）
 * - foreshadows：伏笔（表面行为/隐藏真相/读者注意度 1-10/回收状态枚举），
 *   出现章节 ID、埋设幕节点 ID（act_node_id，章节规划按幕圈定回传的依据）与回收幕节点 ID
 *   （recover_act_node_id，兼容旧单幕，值为回收幕数组首项）均为可空裸列，
 *   recover_act_node_ids 存完整多幕回收计划（JSON 数组，默认 []），
 *   回收章节 IDs 与服务角色 IDs 同样存 JSON 文本
 * - style_references：参考文风（名字/文本内容/启用开关）——**内容直接进库**
 *   （TEXT 列，不落文件：文风是喂给 LLM 的素材而非人类阅读产物，体量小而恒定，
 *   每次生成正文都全量注入无懒加载空间），每本小说独立（novel_id 外键），
 *   enabled 控制生成正文时是否注入
 * - character_migrations：角色迁移（一行一个角色的一个字段变化）——固定基准后，人物变化
 *   经迁移表达；migrate_field 为受控字段路径，old_value 由服务端派生（只读），
 *   start/end_chapter_id 绑定区间（确认时须绑起始章、结束章可空 = 开放区间），
 *   trigger / transition_guidance 为创作计划文本，sequence 同角色内原子分配不复用，
 *   revision 每次编辑或状态变更递增，status 草案 / 已确认 / 已取消（草案与取消项不参与解析），
 *   outline_version 绑定全书大纲版本（未绑定草案可空）
 * - character_migration_versions：迁移记录的修订快照（每次编辑或状态变更前整行 JSON 归档，
 *   与角色卡历史表 character_versions 区分）
 * - plot_directions 保存逐版剧情，outline_plot_sources 记录每版大纲的生成依据
 */
/**
 * 10→11 数据迁移：documents 表正文改文件存储。
 * 存量行的 content 按「小说名-<创作ID前8位>/部名/章名.md」层级写入 output 根
 * （NOVEL_OUTPUT_DIR，与 outline-writer 同源默认 output/），回填 file_path 后
 * DROP content 列。路径段清理规则与 output/document-writer 一致（此处为 state
 * 层，不反向依赖 output/ 层，本地保留同款小函数）；目标文件已存在时以文档
 * ID 作后缀防覆盖。
 */
function migrateDocumentsToFile(db: Database): void {
  const outputRoot = process.env.NOVEL_OUTPUT_DIR ?? "output";
  const sanitize = (name: string | null | undefined, fallback: string): string => {
    const cleaned = (name ?? "")
      // 文件名安全清理须覆盖控制字符，豁免 no-control-regex 检查
      // eslint-disable-next-line no-control-regex
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[.\s]+$/, "");
    return cleaned.length > 0 ? cleaned.slice(0, 80) : fallback;
  };
  const rows = db
    .prepare(
      `SELECT d.id, d.novel_id, d.content,
              (SELECT name FROM novels WHERE id = d.novel_id) AS novel_name,
              c.name AS chapter_name,
              (SELECT name FROM outlines WHERE id = c.parent_id) AS act_name,
              (SELECT name FROM outlines WHERE id = (SELECT parent_id FROM outlines WHERE id = c.parent_id)) AS part_name
       FROM documents d JOIN outlines c ON c.id = d.chapter_id;`,
    )
    .all() as Array<{
    id: string;
    novel_id: string;
    content: string;
    novel_name: string | null;
    chapter_name: string;
    act_name: string | null;
    part_name: string | null;
  }>;
  const paths = new Map<string, string>();
  for (const row of rows) {
    // 各级名称缺失（异常数据）时以文档 ID 片段兜底，保证路径段非空；
    // 顶层段带小说创作 ID 前 8 位——同名小说不共享文件夹（与 document-writer 同款约定）
    const segments = [
      `${sanitize(row.novel_name, "未命名小说")}-${row.novel_id.slice(0, 8)}`,
      sanitize(row.part_name, `part-${row.id.slice(0, 8)}`),
      sanitize(row.chapter_name, `chapter-${row.id.slice(0, 8)}`),
    ];
    const base = join(outputRoot, ...segments);
    const target = existsSync(`${base}.md`)
      ? `${base}-${row.id.slice(0, 8)}.md`
      : `${base}.md`;
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, row.content);
    paths.set(row.id, relative(outputRoot, target));
  }
  db.exec("ALTER TABLE documents ADD COLUMN file_path TEXT NOT NULL DEFAULT '';");
  const update = db.prepare("UPDATE documents SET file_path = ? WHERE id = ?;");
  for (const [id, filePath] of paths) {
    update.run(filePath, id);
  }
  db.exec("ALTER TABLE documents DROP COLUMN content;");
}

export function openDatabase(path: string = DEFAULT_DB_PATH): Database {
  // 内存库没有目录可建（Windows 上 mkdir('.') 会抛 EEXIST）
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path, { create: true });
  // 跨进程并发（agent 会话写库 / 查询 CLI 打开库）时短锁冲突等待重试，
  // 而非默认 busy_timeout=0 立即抛 "database is locked"
  db.exec("PRAGMA busy_timeout = 5000;");
  // SQLite 外键约束默认关闭，必须按连接显式开启
  db.exec("PRAGMA foreign_keys = ON;");
  // journal_mode 幂等设置：已是 WAL 不再执行设置语句（该语句本身要取库级锁，
  // 无条件执行会让纯浏览路径与写进程冲突）
  const modeRow = db.query("PRAGMA journal_mode").get() as { journal_mode: string };
  if (modeRow.journal_mode.toLowerCase() !== "wal") {
    db.exec("PRAGMA journal_mode = WAL;");
  }

  const versionRow = db.query("PRAGMA user_version").get() as { user_version: number };
  if (versionRow.user_version !== SCHEMA_VERSION) {
    const version = versionRow.user_version;
    if (version > SCHEMA_VERSION) {
      db.close();
      throw new Error("数据库来自更高版本，请升级应用后打开");
    }
    if (version >= 4 && version < SCHEMA_VERSION) {
      // 已投产库（>=4）保数据增量迁移，逐级补列（每段以来源版本守卫，跨版本直升
      // 时各段按链式顺序同批执行，已是目标形态的段不重复跑——重复 ALTER 会报 duplicate column）
      if (version === 4) {
        // 4→5：novels 增列 pinned / favorite（书库管理），新列有 DEFAULT，旧数据无需回填
        db.exec("ALTER TABLE novels ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;");
        db.exec("ALTER TABLE novels ADD COLUMN favorite INTEGER NOT NULL DEFAULT 0;");
      }
      if (version <= 5) {
        // 5→6：outlines 增列内容（summary 梗概 / key_plot_points 情节点 JSON 文本），
        // 旧行留 NULL 不回填（决策见 DECISIONS：读取路径暂不动，旧书预览走 output 产物）
        db.exec("ALTER TABLE outlines ADD COLUMN summary TEXT;");
        db.exec("ALTER TABLE outlines ADD COLUMN key_plot_points TEXT;");
      }
      // 6→7：新增 locations 表，无 ALTER——由下方 CREATE TABLE IF NOT EXISTS 幂等落地
      // 7→8：新增 foreshadows 表，同上
      if (version <= 8) {
        // 8→9：characters 增列 version（编辑版本管理），新列有 DEFAULT，旧数据无需回填；
        // 历史快照表 character_versions 由下方 CREATE TABLE IF NOT EXISTS 幂等落地
        db.exec("ALTER TABLE characters ADD COLUMN version INTEGER NOT NULL DEFAULT 1;");
      }
      if (version === 10) {
        // 10→11：正文改文件存储——documents 去 content 列、增 file_path；
        // 存量行的 content 先按「小说名/部名/章名」层级落文件（保数据），见 migrateDocumentsToFile
        migrateDocumentsToFile(db);
      }
      if (version >= 8 && version <= 11) {
        // 11→12：foreshadows 增列 act_node_id（埋设幕节点，可空裸列——章节规划按幕圈定回传
        // 未绑章伏笔；SQLite 不支持 ALTER 补外键，一致性由写入方保证，先例 outlines.document_id）。
        // 守卫须覆盖 8~11：foreshadows 表自 v8 起已存在（不同于 10→11 时 documents 尚不存在），
        // 这些版本的库都持无此列的旧表形态，CREATE TABLE IF NOT EXISTS 对其不生效
        db.exec("ALTER TABLE foreshadows ADD COLUMN act_node_id TEXT;");
      }
      if (version >= 7 && version <= 12) {
        // 12→13：locations 放宽 x/y/layer 可空 + 新增 description（地点自动入库只产生
        // 「名字+定位」，坐标是地图向字段）。SQLite 无法 ALTER 放宽 NOT NULL，按官方
        // 重建流程迁移：FK 关闭 → 改名旧表 → 建新表 → 拷数据 → 删旧表 → FK 重开
        // （自引用外键下拷贝顺序无关化）。守卫覆盖 7~12：表自 v7 已存在，均持旧形态
        // （表异常缺失时跳过重建，由下方 CREATE TABLE IF NOT EXISTS 直建新形态）；
        // 随改名旧表 DROP 的旧索引由下方 CREATE INDEX IF NOT EXISTS 重建
        const hasLocations =
          db
            .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'locations'")
            .get() !== null;
        if (hasLocations) {
          db.exec("PRAGMA foreign_keys = OFF;");
          db.exec("ALTER TABLE locations RENAME TO locations_v12;");
          db.exec(`
            CREATE TABLE locations (
              id TEXT PRIMARY KEY,
              novel_id TEXT NOT NULL REFERENCES novels(id),
              parent_id TEXT REFERENCES locations(id),
              name TEXT NOT NULL,
              description TEXT,
              x REAL,
              y REAL,
              layer TEXT,
              population INTEGER CHECK (population IS NULL OR population >= 0),
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );
          `);
          db.exec(`
            INSERT INTO locations (id, novel_id, parent_id, name, description, x, y, layer, population, created_at, updated_at)
            SELECT id, novel_id, parent_id, name, NULL, x, y, layer, population, created_at, updated_at FROM locations_v12;
          `);
          db.exec("DROP TABLE locations_v12;");
          db.exec("PRAGMA foreign_keys = ON;");
        }
      }
      if (version >= 8 && version <= 13) {
        // 13→14：foreshadows 增列 recover_act_node_id（回收幕节点，可空裸列——大纲规划
        // 的真相揭晓幕，章节规划按幕圈定回传「待回收」伏笔）。守卫覆盖 8~13：表自 v8
        // 起已存在，这些版本都持无此列的旧表形态（同 11→12 先例）；表异常缺失时跳过
        // ALTER，由下方 CREATE TABLE IF NOT EXISTS 直建目标形态
        const hasForeshadows =
          db
            .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'foreshadows'")
            .get() !== null;
        if (hasForeshadows) {
          db.exec("ALTER TABLE foreshadows ADD COLUMN recover_act_node_id TEXT;");
        }
      }
      // 9→10：新增 documents 表，无 ALTER——由下方 CREATE TABLE IF NOT EXISTS 幂等落地
      // 14→15：新增 style_references 表，无 ALTER——同上
      if (version <= 15) {
        // 15→16：小说创作条件直接绑定 novels。历史行保留 NULL，三列原子补齐，
        // 补列与版本一起提交；取得写锁后复查版本，防止另一进程已经迁移。
        // 守卫所在分支覆盖所有受支持的 v4~15 旧库；段内显式写 16（非 SCHEMA_VERSION），
        // 让后续 16→17 段在链式直升时继续执行
        db.transaction(() => {
          const lockedVersion = db.query("PRAGMA user_version").get() as { user_version: number };
          if (lockedVersion.user_version >= 16) return;
          db.exec("ALTER TABLE novels ADD COLUMN genre TEXT;");
          db.exec("ALTER TABLE novels ADD COLUMN audience TEXT;");
          db.exec("ALTER TABLE novels ADD COLUMN core_conflict TEXT;");
          db.exec("PRAGMA user_version = 16;");
        }).immediate();
      }
      // 16→17：outlines 增列 character_ids（章节登场角色 ID 绑定，JSON 文本，仅章节点由
      // 章节规划确认后的编排层回填）。旧行留 NULL 不回填——NULL 即「未绑定」语义
      // （正文生成回退全库角色注入）。补列与版本一起提交；取得写锁后复查版本，
      // 防止另一进程已经迁移；表缺失（非完整形态库）或列已存在时只写版本标记，
      // 由下方 CREATE TABLE IF NOT EXISTS 直建目标形态。段内显式写 17（非 SCHEMA_VERSION），
      // 让后续 17→18 段在链式直升时继续执行
      db.transaction(() => {
        const lockedVersion = db.query("PRAGMA user_version").get() as { user_version: number };
        if (lockedVersion.user_version >= 17) return;
        const outlineCols = db.query("PRAGMA table_info(outlines)").all() as Array<{ name: string }>;
        if (outlineCols.length > 0 && !outlineCols.some((col) => col.name === "character_ids")) {
          db.exec("ALTER TABLE outlines ADD COLUMN character_ids TEXT;");
        }
        db.exec("PRAGMA user_version = 17;");
      }).immediate();
      // 17→18：characters 增列 updated_at（角色卡最近更新时间——客户端章卡据此判断已生成正文
      // 是否早于角色设定更新）。补列与版本同事务提交、锁内复查版本防并发；回填取「最新编辑
      // 快照时间，从未编辑（无快照）则取 created_at」，存量数据语义即「末次变更时刻」。
      // 表缺失（非完整形态库）或列已存在时只写版本标记，由下方 CREATE TABLE IF NOT EXISTS 直建。
      // 段内显式写 18（非 SCHEMA_VERSION），让后续 18→19 段在链式直升时继续执行
      db.transaction(() => {
        const lockedVersion = db.query("PRAGMA user_version").get() as { user_version: number };
        if (lockedVersion.user_version >= 18) return;
        const characterCols = db.query("PRAGMA table_info(characters)").all() as Array<{ name: string }>;
        if (characterCols.length > 0 && !characterCols.some((col) => col.name === "updated_at")) {
          db.exec("ALTER TABLE characters ADD COLUMN updated_at TEXT NOT NULL DEFAULT '';");
          const hasVersions =
            db
              .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'character_versions'")
              .get() !== null;
          db.exec(
            hasVersions
              ? `UPDATE characters SET updated_at = COALESCE(
                   (SELECT MAX(v.created_at) FROM character_versions v WHERE v.character_id = characters.id),
                   created_at
                 );`
              : "UPDATE characters SET updated_at = created_at;",
          );
        }
        db.exec("PRAGMA user_version = 18;");
      }).immediate();
      // 18→19：固定角色基准与角色迁移。新增 character_migrations 与
      // character_migration_versions 两表（幂等建表），并把 version>1 的角色主行内容
      // 恢复为第一版快照、沿历史版本逐字段差异导入 draft 迁移。建表 / 恢复 / 导入与
      // 版本推进同事务原子提交：任一步失败整体回滚（含「缺少第一版」的拒绝猜测）。
      // 重复打开不重复导入：版本已 19 直接返回，且导入前复查迁移表为空
      db.transaction(() => {
        const lockedVersion = db.query("PRAGMA user_version").get() as { user_version: number };
        if (lockedVersion.user_version >= 19) return;
        db.exec(CREATE_CHARACTER_MIGRATIONS_SQL);
        db.exec(CREATE_CHARACTER_MIGRATION_VERSIONS_SQL);
        db.exec(
          "CREATE INDEX IF NOT EXISTS idx_character_migrations_character_id ON character_migrations(character_id);",
        );
        db.exec(
          "CREATE INDEX IF NOT EXISTS idx_character_migrations_novel_id ON character_migrations(novel_id);",
        );
        db.exec(
          "CREATE INDEX IF NOT EXISTS idx_character_migration_versions_migration_id ON character_migration_versions(migration_id);",
        );
        const existing = db
          .query("SELECT COUNT(*) AS c FROM character_migrations;")
          .get() as { c: number };
        if (existing.c === 0) {
          migrateCharactersToMigrations(db);
        }
        db.exec("PRAGMA user_version = 19;");
      }).immediate();
      // 19→20：novels 增列写作偏好（章节篇幅 min/max 与文风合格线的**小说级覆盖**；
      // NULL=未设置——生成正文时按「小说级 > 系统设置 > 内置默认」解析生效值，
      // 历史 NULL 不回填即「跟随系统设置」语义）。补列与版本同事务提交、锁内复查
      // 版本防并发；表缺失（非完整形态库）或列已存在时只写版本标记，由下方
      // CREATE TABLE IF NOT EXISTS 直建目标形态。段内显式写 20（非 SCHEMA_VERSION）
      db.transaction(() => {
        const lockedVersion = db.query("PRAGMA user_version").get() as { user_version: number };
        if (lockedVersion.user_version >= 20) return;
        const novelCols = db.query("PRAGMA table_info(novels)").all() as Array<{ name: string }>;
        if (novelCols.length > 0 && !novelCols.some((col) => col.name === "chapter_length_min")) {
          db.exec("ALTER TABLE novels ADD COLUMN chapter_length_min INTEGER;");
          db.exec("ALTER TABLE novels ADD COLUMN chapter_length_max INTEGER;");
          db.exec("ALTER TABLE novels ADD COLUMN style_pass_score INTEGER;");
        }
        db.exec("PRAGMA user_version = 20;");
      }).immediate();
      // 20→21：novels 增列 narrative_pov（叙事视角——第五项创作条件，agent 创作流程
      // 「类型」之后收集；NULL=未采集（历史小说），大纲重生成与其他消费端按缺省省略）。
      // 补列与版本同 immediate 事务原子提交、锁内复查防并发；表缺失或列已存在时只写
      // 版本标记。段内显式写 21（非 SCHEMA_VERSION）
      db.transaction(() => {
        const lockedVersion = db.query("PRAGMA user_version").get() as { user_version: number };
        if (lockedVersion.user_version >= 21) return;
        const novelCols = db.query("PRAGMA table_info(novels)").all() as Array<{ name: string }>;
        if (novelCols.length > 0 && !novelCols.some((col) => col.name === "narrative_pov")) {
          db.exec("ALTER TABLE novels ADD COLUMN narrative_pov TEXT;");
        }
        db.exec("PRAGMA user_version = 21;");
      }).immediate();
      // 21→22：只新增缓存表（v26 起这三张表在同一次升级的末段被删除；
      // 此段保留仅为历史迁移链完整），DDL 与版本标记同事务、锁内复查防并发。
      db.transaction(() => {
        const lockedVersion = db.query("PRAGMA user_version").get() as { user_version: number };
        if (lockedVersion.user_version >= 22) return;
        db.exec(CREATE_WORKFLOW_CACHE_SQL);
        db.exec("PRAGMA user_version = 22;");
      }).immediate();
      // 22→23：多幕回收计划与用户编辑修订号（默认 0）；不修改原字段、时间与注意度。
      db.transaction(() => {
        const lockedVersion = db.query("PRAGMA user_version").get() as { user_version: number };
        if (lockedVersion.user_version >= 23) return;
        const columns = db.query("PRAGMA table_info(foreshadows)").all() as Array<{ name: string }>;
        if (columns.length > 0 && !columns.some((column) => column.name === "recover_act_node_ids")) {
          db.exec("ALTER TABLE foreshadows ADD COLUMN recover_act_node_ids TEXT NOT NULL DEFAULT '[]';");
          db.exec(`UPDATE foreshadows SET recover_act_node_ids =
            CASE WHEN recover_act_node_id IS NULL THEN '[]' ELSE json_array(recover_act_node_id) END;`);
        }
        if (columns.length > 0 && !columns.some((column) => column.name === "edit_revision")) {
          db.exec("ALTER TABLE foreshadows ADD COLUMN edit_revision INTEGER NOT NULL DEFAULT 0;");
        }
        db.exec("PRAGMA user_version = 23;");
      }).immediate();
      // 23→24：novels 增列 theme（大纲主题——大纲 JSON 产物退役，确认后随 name/description
      // 回填一并入库）。NULL=未采集（历史小说 / 大纲未给主题），消费端按缺省省略。
      // 补列与版本同 immediate 事务原子提交、锁内复查防并发；表缺失或列已存在时只写
      // 版本标记。段内显式写 24（非 SCHEMA_VERSION）
      db.transaction(() => {
        const lockedVersion = db.query("PRAGMA user_version").get() as { user_version: number };
        if (lockedVersion.user_version >= 24) return;
        const novelCols = db.query("PRAGMA table_info(novels)").all() as Array<{ name: string }>;
        if (novelCols.length > 0 && !novelCols.some((col) => col.name === "theme")) {
          db.exec("ALTER TABLE novels ADD COLUMN theme TEXT;");
        }
        db.exec("PRAGMA user_version = 24;");
      }).immediate();
      // 24→25：documents.file_path 存量绝对化——相对路径以 output 根（NOVEL_OUTPUT_DIR，
      // 与 migrateDocumentsToFile 同源默认 output/）resolve 成绝对路径回填，用户中途更换
      // 输出目录后旧正文仍指向真实位置；已是绝对路径的行（新写入 / 重复迁移）跳过。
      // documents 表或 file_path 列缺失（低版本直升链，表由下方 CREATE 幂等补建）时只写
      // 版本标记。读取侧对未迁移的相对行保留兼容解析（document-writer resolveArtifactPath）
      db.transaction(() => {
        const lockedVersion = db.query("PRAGMA user_version").get() as { user_version: number };
        if (lockedVersion.user_version >= 25) return;
        const docCols = db.query("PRAGMA table_info(documents)").all() as Array<{ name: string }>;
        if (docCols.some((col) => col.name === "file_path")) {
          const outputRoot = process.env.NOVEL_OUTPUT_DIR ?? "output";
          const rows = db.prepare("SELECT id, file_path FROM documents;").all() as Array<{
            id: string;
            file_path: string;
          }>;
          const update = db.prepare("UPDATE documents SET file_path = ? WHERE id = ?;");
          for (const row of rows) {
            if (isAbsolute(row.file_path)) continue;
            update.run(resolve(outputRoot, row.file_path), row.id);
          }
        }
        db.exec("PRAGMA user_version = 25;");
      }).immediate();
      // 25→26：分层运行实例。按 2026-11-26 已确认的升级策略，旧运行记录全部舍弃
      // （缓存中的问答、确认方案与未完成步骤随旧表删除），已提交的业务数据完整保留。
      // 建新表与删三张旧表在同一 immediate 事务内完成：失败则版本与三张旧表都保留。
      db.transaction(() => {
        const lockedVersion = db.query("PRAGMA user_version").get() as { user_version: number };
        if (lockedVersion.user_version >= 26) return;
        db.exec(CREATE_WORKFLOW_INSTANCES_SQL);
        db.exec("DROP TABLE IF EXISTS agent_message_traces;");
        db.exec("DROP TABLE IF EXISTS workflow_steps;");
        db.exec("DROP TABLE IF EXISTS workflow_runs;");
        db.exec("PRAGMA user_version = 26;");
      }).immediate();
      db.transaction(() => {
        const lockedVersion = db.query("PRAGMA user_version").get() as { user_version: number };
        if (lockedVersion.user_version >= 27) return;
        db.exec(CREATE_TOKEN_USAGE_SQL);
        db.exec("PRAGMA user_version = 27;");
      }).immediate();
      // 27→28：润色根改为「每次点击新根」，唯一索引需把润色排除在「同目标至多一个
      // 未完成根」之外，否则第二次润色会撞索引。旧索引先删后建，语义仅放宽不收紧。
      db.transaction(() => {
        const lockedVersion = db.query("PRAGMA user_version").get() as { user_version: number };
        if (lockedVersion.user_version >= 28) return;
        db.exec("DROP INDEX IF EXISTS idx_workflow_instances_root_target;");
        db.exec(CREATE_WORKFLOW_INSTANCES_SQL);
        db.exec("PRAGMA user_version = 28;");
      }).immediate();
      // 28→29：文风不再设合格线（审校只评分、不参与重写判定），novels 的
      // style_pass_score 成为死列——物理删除，避免留一份无人读的旧配置；
      // 同时 documents 增列 style_score，把审校得到的文风评分随正文入库
      // （NULL=未配置文风 / 依据不足 / 正文被手动改写过，章卡据此决定不展示）。
      // 列存在性均先查再动，锁内复查版本防并发；段内显式写 29（非 SCHEMA_VERSION）
      db.transaction(() => {
        const lockedVersion = db.query("PRAGMA user_version").get() as { user_version: number };
        if (lockedVersion.user_version >= 29) return;
        const novelCols = db.query("PRAGMA table_info(novels)").all() as Array<{ name: string }>;
        if (novelCols.some((col) => col.name === "style_pass_score")) {
          db.exec("ALTER TABLE novels DROP COLUMN style_pass_score;");
        }
        const documentCols = db.query("PRAGMA table_info(documents)").all() as Array<{ name: string }>;
        if (documentCols.length > 0 && !documentCols.some((col) => col.name === "style_score")) {
          db.exec("ALTER TABLE documents ADD COLUMN style_score INTEGER;");
        }
        db.exec("PRAGMA user_version = 29;");
      }).immediate();
      db.transaction(() => {
        const locked = db.query("PRAGMA user_version").get() as { user_version: number };
        if (locked.user_version >= 30) return;
        const columns = db.query("PRAGMA table_info(documents)").all() as { name: string }[];
        if (columns.length && !columns.some(column => column.name === "revision")) {
          db.exec(`
            CREATE TEMP TABLE document_statuses_backup (document_id TEXT, status TEXT);
          `);
          if (db.query("SELECT 1 FROM sqlite_master WHERE name = 'document_statuses' AND type = 'table'").get()) {
            db.exec(`
              INSERT INTO document_statuses_backup SELECT document_id, status FROM document_statuses;
              DROP TABLE document_statuses;
            `);
          }
          db.exec("DROP INDEX IF EXISTS idx_documents_novel_id; ALTER TABLE documents RENAME TO documents_legacy;");
          db.exec(DOCUMENTS_SQL);
          db.exec(`
            INSERT INTO documents (
              id, novel_id, chapter_id, file_path, word_count, style_score, created_at, updated_at,
              revision, is_current, source
            )
            SELECT id, novel_id, chapter_id, file_path, word_count, style_score, created_at, updated_at,
              1, 1, 'generated' FROM documents_legacy;
            INSERT INTO document_statuses SELECT document_id, status FROM document_statuses_backup;
            DROP TABLE document_statuses_backup;
            DROP TABLE documents_legacy;
          `);
        }
        db.exec(CHAPTER_REVIEW_SQL);
        db.exec("PRAGMA user_version = 30;");
      }).immediate();
      db.transaction(() => {
        if (Number(db.query("PRAGMA user_version").values()[0]?.[0]) >= 31) return;
        if (db.query("SELECT 1 FROM pragma_table_info('outlines') WHERE name='character_ids'").get()) {
          db.exec("ALTER TABLE outlines DROP COLUMN character_ids");
        }
        db.exec(CAST_SQL);
        db.exec("PRAGMA user_version = 31");
      }).immediate();
      db.transaction(() => {
        if (Number(db.query("PRAGMA user_version").values()[0]?.[0]) >= 32) return;
        db.exec(ALIASES_SQL);
        db.exec("PRAGMA user_version = 32");
      }).immediate();
      // 32→33：剧情走向正式记录。新表与版本标记同事务；历史小说不回填（未采集为
      // 无记录），删除小说按外键级联清理。表已存在时 CREATE IF NOT EXISTS 幂等。
      db.transaction(() => {
        if (Number(db.query("PRAGMA user_version").values()[0]?.[0]) >= 33) return;
        db.exec(CREATE_PLOT_DIRECTIONS_SQL);
        db.exec("PRAGMA user_version = 33");
      }).immediate();
      try { migratePlotVersions(db); } catch (error) { db.close(); throw error; }
    } else {
      db.exec("DROP TABLE IF EXISTS outline_plot_sources;");
      db.exec("DROP TABLE IF EXISTS plot_directions;");
      db.exec("DROP TABLE IF EXISTS outline_character_aliases;");
      db.exec("DROP TABLE IF EXISTS chapter_characters; DROP TABLE IF EXISTS planned_characters; DROP TABLE IF EXISTS planned_character_names;");
      // 开发期旧库（<4，无客户端投产数据）：重建兜底
      db.exec("DROP TABLE IF EXISTS workflow_instances;");
      db.exec("DROP TABLE IF EXISTS agent_message_traces;");
      db.exec("DROP TABLE IF EXISTS workflow_steps;");
      db.exec("DROP TABLE IF EXISTS workflow_runs;");
      db.exec("DROP TABLE IF EXISTS document_review_issues;");
      db.exec("DROP TABLE IF EXISTS chapter_review_issues;");
      db.exec("DROP TABLE IF EXISTS chapter_review_runs;");
      db.exec("DROP TABLE IF EXISTS chapter_revision_counters;");
      db.exec("DROP TABLE IF EXISTS document_edit_sessions;");
      db.exec("DROP TABLE IF EXISTS document_statuses;");
      db.exec("DROP TABLE IF EXISTS documents;");
      db.exec("DROP TABLE IF EXISTS outlines;");
      db.exec("DROP TABLE IF EXISTS locations;");
      db.exec("DROP TABLE IF EXISTS foreshadows;");
      db.exec("DROP TABLE IF EXISTS character_migration_versions;");
      db.exec("DROP TABLE IF EXISTS character_migrations;");
      db.exec("DROP TABLE IF EXISTS characters;");
      db.exec("DROP TABLE IF EXISTS worldviews;");
      db.exec("DROP TABLE IF EXISTS novels;");
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    }
  }

  db.exec(ALIASES_SQL);
  db.exec(CAST_SQL);
  db.exec(`
    CREATE TABLE IF NOT EXISTS novels (
      id TEXT PRIMARY KEY,
      name TEXT,
      author TEXT,
      description TEXT,
      genre TEXT,
      audience TEXT,
      core_conflict TEXT,
      narrative_pov TEXT,
      theme TEXT,
      chapter_length_min INTEGER,
      chapter_length_max INTEGER,
      pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
      favorite INTEGER NOT NULL DEFAULT 0 CHECK (favorite IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS characters (
      id TEXT PRIMARY KEY,
      novel_id TEXT NOT NULL REFERENCES novels(id),
      name TEXT NOT NULL,
      gender TEXT,
      appearance TEXT,
      desire TEXT NOT NULL,
      fear TEXT NOT NULL,
      narrative_role TEXT NOT NULL,
      background TEXT NOT NULL,
      personality TEXT,
      character_goal TEXT,
      creation_purpose TEXT NOT NULL,
      trajectory TEXT,
      ending_direction TEXT NOT NULL,
      relationships TEXT,
      version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_characters_novel_id ON characters(novel_id);",
  );
  db.exec(`
    CREATE TABLE IF NOT EXISTS character_versions (
      id TEXT PRIMARY KEY,
      character_id TEXT NOT NULL REFERENCES characters(id),
      novel_id TEXT NOT NULL REFERENCES novels(id),
      version INTEGER NOT NULL CHECK (version >= 1),
      character TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_character_versions_character_id ON character_versions(character_id);",
  );
  db.exec(`
    CREATE TABLE IF NOT EXISTS worldviews (
      id TEXT PRIMARY KEY,
      novel_id TEXT NOT NULL UNIQUE REFERENCES novels(id),
      geography TEXT NOT NULL,
      fantasy_attributes TEXT,
      real_world_mapping TEXT,
      taboos TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS outlines (
      id TEXT PRIMARY KEY,
      novel_id TEXT NOT NULL REFERENCES novels(id),
      parent_id TEXT REFERENCES outlines(id),
      type TEXT NOT NULL CHECK (type IN ('part', 'act', 'chapter')),
      name TEXT NOT NULL,
      summary TEXT,
      key_plot_points TEXT,
      sort INTEGER NOT NULL CHECK (sort >= 1),
      version INTEGER NOT NULL CHECK (version >= 1),
      is_current_version INTEGER NOT NULL CHECK (is_current_version IN (0, 1)),
      status TEXT NOT NULL CHECK (status IN ('deprecated', 'planned', 'writing', 'completed')),
      document_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_outlines_novel_id ON outlines(novel_id);",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_outlines_parent_id ON outlines(parent_id);",
  );
  // sort 唯一性仅约束「同小说 + 同父级 + 当前版本」：根节点 parent_id 为 NULL，
  // SQLite 唯一索引视 NULL 互异，故用 COALESCE 归一后再判重；历史版本行不受限
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_outlines_current_sort
    ON outlines(novel_id, COALESCE(parent_id, ''), sort)
    WHERE is_current_version = 1;
  `);
  db.exec(DOCUMENTS_SQL);
  db.exec(CHAPTER_REVIEW_SQL);
  db.exec(`
    CREATE TABLE IF NOT EXISTS locations (
      id TEXT PRIMARY KEY,
      novel_id TEXT NOT NULL REFERENCES novels(id),
      parent_id TEXT REFERENCES locations(id),
      name TEXT NOT NULL,
      description TEXT,
      x REAL,
      y REAL,
      layer TEXT,
      population INTEGER CHECK (population IS NULL OR population >= 0),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_locations_novel_id ON locations(novel_id);",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_locations_parent_id ON locations(parent_id);",
  );
  db.exec(`
    CREATE TABLE IF NOT EXISTS foreshadows (
      id TEXT PRIMARY KEY,
      novel_id TEXT NOT NULL REFERENCES novels(id),
      surface_action TEXT NOT NULL,
      hidden_truth TEXT NOT NULL,
      attention_level INTEGER NOT NULL CHECK (attention_level BETWEEN 1 AND 10),
      recovery_status TEXT NOT NULL DEFAULT 'unrecovered'
        CHECK (recovery_status IN ('unrecovered', 'partial', 'recovered')),
      planting_method TEXT,
      purpose TEXT,
      appear_chapter_id TEXT,
      act_node_id TEXT,
      recover_act_node_id TEXT,
      recover_act_node_ids TEXT NOT NULL DEFAULT '[]',
      edit_revision INTEGER NOT NULL DEFAULT 0,
      recover_chapter_ids TEXT,
      character_ids TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_foreshadows_novel_id ON foreshadows(novel_id);",
  );
  db.exec(`
    CREATE TABLE IF NOT EXISTS style_references (
      id TEXT PRIMARY KEY,
      novel_id TEXT NOT NULL REFERENCES novels(id),
      name TEXT NOT NULL,
      content TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_style_references_novel_id ON style_references(novel_id);",
  );
  db.exec(CREATE_CHARACTER_MIGRATIONS_SQL);
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_character_migrations_character_id ON character_migrations(character_id);",
  );
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_character_migrations_novel_id ON character_migrations(novel_id);",
  );
  db.exec(CREATE_CHARACTER_MIGRATION_VERSIONS_SQL);
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_character_migration_versions_migration_id ON character_migration_versions(migration_id);",
  );
  db.exec(CREATE_WORKFLOW_INSTANCES_SQL);
  db.exec(ROOT_INDEX_SQL);
  db.exec(CREATE_TOKEN_USAGE_SQL);
  db.exec(PLOT_TABLES_SQL);
  return db;
}

let defaultDb: Database | undefined;

/** 默认全局数据库连接（懒加载：避免模块导入即建库文件；各 store 共享） */
export function getDefaultDatabase(): Database {
  defaultDb ??= openDatabase();
  return defaultDb;
}
