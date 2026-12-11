import type { Database } from "bun:sqlite";
import { characterSchema, type Character } from "@novel/shared";
import { DEFAULT_DB_PATH, getDefaultDatabase, openDatabase } from "./db";
import { generateUuidV7 } from "./id";

/** 只有同名冲突可以通过改名重试，其他写入异常由工作流正常恢复。 */
export class DuplicateCharacterNameError extends Error {
  constructor(name: string) {
    super(`本书已有角色「${name}」，请为新角色另取姓名。`);
    this.name = "DuplicateCharacterNameError";
  }
}

export interface OutlineAlias { alias: string; characterId: string }

/** 数据库中的角色记录：角色卡 + 库表元信息（id 为 UUIDv7；version 为当前版本号；
 *  updatedAt 为最近更新时间——编辑提交刷新，客户端据此判断已生成正文是否早于角色设定更新） */
export interface StoredCharacter {
  id: string;
  novelId: string;
  createdAt: string;
  updatedAt: string;
  version: number;
  character: Character;
}

/** characters 表行结构（列名与 characterSchema 平铺字段对应） */
interface CharacterRow {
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
  updated_at: string;
}

const CARD_COLUMNS = `
  id, novel_id, name, gender, appearance, desire, fear, narrative_role,
  background, personality, character_goal, creation_purpose,
  trajectory, ending_direction, relationships, version, created_at, updated_at
`;

const INSERT_SQL = `
  INSERT INTO characters (
    id, novel_id, name, gender, appearance, desire, fear, narrative_role,
    background, personality, character_goal, creation_purpose,
    trajectory, ending_direction, relationships, version, created_at, updated_at
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?);
`;

const SELECT_SQL = `
  SELECT ${CARD_COLUMNS} FROM characters WHERE novel_id = ? ORDER BY created_at ASC, id ASC;
`;

const SELECT_BY_ID_SQL = `
  SELECT ${CARD_COLUMNS} FROM characters WHERE id = ?;
`;

function rowToCharacter(row: CharacterRow): Character {
  // 列值经 schema 还原为角色卡结构，读侧同样过 zod 校验（库内数据完整性兜底）
  return characterSchema.parse({
    basicInfo: {
      name: row.name,
      gender: row.gender ?? undefined,
      appearance: row.appearance ?? undefined,
    },
    core: {
      desire: row.desire,
      fear: row.fear,
      narrativeRole: row.narrative_role,
    },
    background: row.background,
    personality: row.personality ?? undefined,
    characterGoal: row.character_goal ?? undefined,
    creationPurpose: row.creation_purpose,
    trajectory: row.trajectory ?? undefined,
    endingDirection: row.ending_direction,
    relationships: row.relationships ?? undefined,
  });
}

/**
 * 角色持久化：按创作 ID 绑定存储角色卡。
 * 角色首次入库的第一版即**固定基准**——基准卡只增不改（旧 update-character 版本化
 * 编辑路径已退役），人物后续变化一律经 `character_migrations` 迁移计划表达
 * （见 migration-store）。`character_versions` 保留历史编辑快照供 18→19 升级导入
 * 与追溯，运行期不再写入。
 */
export class CharacterStore {
  /** 共享数据库连接构造（与其他 store 同库不同表） */
  constructor(private readonly db: Database) {}

  /** 随大纲树同事务写入，称谓只对作者确认的这一版生效。 */
  saveOutlineAliases(novelId: string, version: number, aliases: readonly OutlineAlias[]) {
    const insert = this.db.query(`INSERT INTO outline_character_aliases(novel_id,version,alias,character_id)
      SELECT novel_id, ?, ?, id FROM characters WHERE novel_id=? AND id=?`);
    for (const { alias, characterId } of aliases) {
      if (!insert.run(version, alias, novelId, characterId).changes) throw new Error("归并目标不属于本书：" + alias);
    }
  }

  outlineAliases(novelId: string, version: number) {
    return this.db.query<OutlineAlias & { name: string }, [string, number]>(`
      SELECT a.alias, a.character_id AS characterId, c.name FROM outline_character_aliases a
      JOIN characters c ON c.id=a.character_id AND c.novel_id=a.novel_id
      WHERE a.novel_id=? AND a.version=? ORDER BY a.alias`).all(novelId, version);
  }

  approvedName(rootId: string, tempId: string) {
    const row = this.db.query("SELECT name FROM planned_character_names WHERE root_id=? AND temp_id=?").get(rootId, tempId) as { name: string } | null;
    return row?.name;
  }

  approveName(novelId: string, rootId: string, tempId: string, name: string, guard: () => void, apply?: () => void) {
    this.db.transaction(() => {
      guard();
      if (this.planned(novelId, rootId, tempId) || this.hasCharacterName(novelId, name)) throw new DuplicateCharacterNameError(name);
      const result = this.db.query(`INSERT INTO planned_character_names(root_id,temp_id,name)
        SELECT id,?,? FROM workflow_instances WHERE id=? AND novel_id=? AND parent_id IS NULL
        ON CONFLICT(root_id,temp_id) DO UPDATE SET name=excluded.name`).run(tempId, name, rootId, novelId);
      if (!result.changes) throw new Error("角色改名的根实例无效");
      apply?.();
    }).immediate();
  }

  planned(novelId: string, rootId: string, tempId: string): StoredCharacter | null {
    const row = this.db.query("SELECT character_id FROM planned_characters WHERE root_id=? AND temp_id=?").get(rootId, tempId) as { character_id: string } | null;
    if (!row) return null;
    const stored = this.getCharacter(row.character_id);
    if (stored?.novelId !== novelId) throw new Error("角色映射不属于本书：" + tempId);
    return stored;
  }

  commitPlanned(novelId: string, rootId: string, tempId: string, card: Character | string, guard: () => void) {
    return this.db.transaction(() => {
      guard();
      const prior = this.planned(novelId, rootId, tempId);
      if (prior) return prior;
      if (!this.db.query("SELECT 1 FROM workflow_instances WHERE id=? AND novel_id=? AND parent_id IS NULL").get(rootId, novelId)) {
        throw new Error("角色映射的根实例无效");
      }
      const stored = typeof card === "string" ? this.getCharacter(card) : this.addCharacter(novelId, card);
      if (stored?.novelId !== novelId) throw new Error("角色不属于本书");
      this.db.query("INSERT INTO planned_characters(root_id,temp_id,character_id) VALUES (?,?,?)").run(rootId, tempId, stored.id);
      return stored;
    }).immediate();
  }

  static open(path: string = DEFAULT_DB_PATH): CharacterStore {
    return new CharacterStore(openDatabase(path));
  }

  /** 与登场名单和伏笔绑定使用相同的 JS trim 规则，包含全角空格。 */
  hasCharacterName(novelId: string, name: string): boolean {
    const key = name.trim();
    const names = this.db.query<{ name: string }, [string]>("SELECT name FROM characters WHERE novel_id = ?");
    return names.all(novelId).some(row => row.name.trim() === key);
  }

  /** 查重与插入共用写事务，手动新增、交互建卡和自动建卡遵守同一规则。 */
  addCharacter(novelId: string, character: Character): StoredCharacter {
    const validated = characterSchema.parse(character);
    const name = validated.basicInfo.name.trim();
    if (!name) throw new Error("角色姓名不能为空");
    validated.basicInfo.name = name;
    return this.db.transaction(() => {
      if (this.hasCharacterName(novelId, name)) throw new DuplicateCharacterNameError(name);
      return this.insertCharacter(novelId, validated);
    }).immediate();
  }

  private insertCharacter(novelId: string, validated: Character): StoredCharacter {
    const id = generateUuidV7();
    const now = new Date().toISOString();
    this.db
      .prepare(INSERT_SQL)
      .run(
        id,
        novelId,
        validated.basicInfo.name,
        validated.basicInfo.gender ?? null,
        validated.basicInfo.appearance ?? null,
        validated.core.desire,
        validated.core.fear,
        validated.core.narrativeRole,
        validated.background,
        validated.personality ?? null,
        validated.characterGoal ?? null,
        validated.creationPurpose,
        validated.trajectory ?? null,
        validated.endingDirection,
        validated.relationships ?? null,
        now,
        now,
      );
    return {
      id,
      novelId,
      createdAt: now,
      updatedAt: now,
      version: 1,
      character: validated,
    };
  }

  /** 取单个角色（按主键）；不存在返回 null */
  getCharacter(characterId: string): StoredCharacter | null {
    const row = this.db.prepare(SELECT_BY_ID_SQL).get(characterId) as CharacterRow | null;
    return row
      ? {
          id: row.id,
          novelId: row.novel_id,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          version: row.version,
          character: rowToCharacter(row),
        }
      : null;
  }

  /** 取某本小说的全部角色（按入库顺序） */
  listCharacters(novelId: string): StoredCharacter[] {
    const rows = this.db.prepare(SELECT_SQL).all(novelId) as CharacterRow[];
    return rows.map((row) => ({
      id: row.id,
      novelId: row.novel_id,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      version: row.version,
      character: rowToCharacter(row),
    }));
  }

  close(): void {
    this.db.close();
  }
}

let defaultStore: CharacterStore | undefined;

/** 默认全局 store（懒加载，与其他 store 共享默认数据库连接） */
export function getDefaultCharacterStore(): CharacterStore {
  defaultStore ??= new CharacterStore(getDefaultDatabase());
  return defaultStore;
}
