import {
  CHARACTER_FIELD_SPECS,
  applyCharacterField,
  buildChapterOrder,
  type ChapterOrderNode,
  type Character,
  type CharacterFieldPath,
  type CharacterMigration,
  readCharacterField,
} from "@novel/shared";
import type { CharacterStore, StoredCharacter } from "../../../state/character-store";
import type { CharacterMigrationStore } from "../../../state/migration-store";
import type { DocumentStore } from "../../../state/document-store";
import type { OutlineStore, StoredOutlineNode } from "../../../state/outline-store";
import { readDocumentArtifact } from "../../../output/document-writer";
import { indexDraft } from "./chapter-patch";

/**
 * 章节上下文组装（纯函数、零 LLM）：为「生成本章正文」提供两件此前缺失的东西——
 *
 * ① **角色状态与迁移阶段**：角色卡是固定基准，人物变化由 character_migrations 计划表达。
 *    阶段是**相对于目标章节的计算结果**，不是随生成顺序更新的全局状态：
 *    - 早于起始章 → 未开始，沿用此前状态（不把后续诱因与目标变化当作已经发生）
 *    - 起始章 ≤ 本章 < 结束章（或结束章为空）→ 进行中，旧值 + 目标新值 + 诱因 + 过渡描述
 *    - 本章 = 结束章 → 本章计划完成变化（单章迁移也在本章呈现诱因与转变）
 *    - 本章 > 结束章 → 计划已结束，沿用新值（该标签不宣称正文已通过独立兑现验证）
 *    基准卡与**已结束**迁移组成该章角色参考；进行中 / 结束章的变化作为**独立计划块**传入，
 *    不让目标新值提前覆盖全部既有特征。诱因与过渡描述是**创作计划**，不得当作已发生的事实。
 *    作者规划类字段（创作目的 / 结局方向）明确标为创作指导，不能当作角色已知的信息。
 *    倒序生成或重生成旧章时按同一公式解析，天然不使用未来迁移的状态。
 *
 * ② **前后章衔接**：按**全书章序**（部 → 幕 → 章）解析，覆盖跨幕衔接；上一章正文可用时
 *    纳入受预算约束的结尾上下文（超预算 / 文件缺失回退概述），下一章只取概述。
 */

/** 上一章正文纳入 prompt 的字符预算（小上下文写作模型护栏）：超出整条降级为概述，不截断 */
export const PREVIOUS_CHAPTER_PROSE_BUDGET = 8000;

/** 审校邻章正文纳入单份请求的字符预算（阶段 1、2 与逐项验收反复注入，须更紧） */
export const REVIEW_NEIGHBOR_PROSE_BUDGET = 4000;

function sliceProse(text: string, start: number, length: number): string {
  return text.slice(start, start + length).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");
}

function excerptAroundMatches(text: string, grams: ReadonlySet<string>, length: number): string {
  const matches: number[] = [];
  for (let index = 0; index < text.length - 1; index += 1) {
    if (grams.has(text.slice(index, index + 2))) matches.push(index);
  }
  let first = 0;
  let bestCount = 0;
  let start = 0;
  for (const [last, offset] of matches.entries()) {
    while (first < last && offset + 2 - matches[first]! > length) first += 1;
    const count = last - first + 1;
    if (count <= bestCount) continue;
    bestCount = count;
    const spare = length - (offset + 2 - matches[first]!);
    start = Math.min(text.length - length, Math.max(0, matches[first]! - Math.floor(spare / 2)));
  }
  return sliceProse(text, start, length);
}

type ProseParagraph = Pick<ReturnType<typeof indexDraft>["paragraphs"][number], "id" | "text">;

function boundaryExcerpts(head: ProseParagraph, tail: ProseParagraph, budget: number): string {
  const headLabel = `（原文第 ${head.id} 段开头）`;
  const tailLabel = `（原文第 ${tail.id} 段结尾）`;
  const available = budget - headLabel.length - tailLabel.length - 1;
  if (available < 2) {
    return budget > headLabel.length ? headLabel + sliceProse(head.text, 0, budget - headLabel.length) : "";
  }
  const headLength = Math.min(head.text.length, Math.max(Math.floor(available / 2), available - tail.text.length));
  const tailLength = Math.min(tail.text.length, available - headLength);
  return [
    headLabel + sliceProse(head.text, 0, headLength),
    tailLabel + sliceProse(tail.text, tail.text.length - tailLength, tailLength),
  ].join("\n");
}

/**
 * 从长邻章正文里挑出与本章相关的片段（带出处，不做无出处的截断）。
 *
 * 长文整条注入会撑爆模型请求预算；直接截断又会丢掉判定所需证据。这里按「与本章内容的
 * 词汇重叠」挑出最相关的若干段，并在每段前标注原文段序，便于审校引用与核对；
 * 没有任何重叠时回退开头与结尾（上下文交接点通常在这两处）。
 */
export function selectRelevantProse(
  prose: string,
  query: string,
  budget = REVIEW_NEIGHBOR_PROSE_BUDGET,
  fromSnapshot = false,
): { text: string; truncated: boolean } {
  if (prose.length <= budget) return { text: prose, truncated: false };
  // 旧版本可能为超预算的首个片段写入了段号；这类快照只包含这个片段。
  const storedLabel = fromSnapshot ? /^（原文第 ([1-9][0-9]*) 段）/.exec(prose) : null;
  const paragraphs = storedLabel
    ? [{ id: Number(storedLabel[1]), text: prose.slice(storedLabel[0].length) }]
    : indexDraft(prose, 1).paragraphs;
  const head = paragraphs[0];
  const tail = paragraphs.at(-1);
  if (!head || !tail) return { text: "", truncated: true };
  // 用二元词（bigram）而不是单字：单字「的」「了」「人」几乎每段都有，会把无关段落全部命中
  const queryText = query.replace(/[^\p{Script=Han}\p{L}\p{N}]/gu, "");
  const grams = new Set<string>();
  for (let index = 0; index < queryText.length - 1; index += 1) grams.add(queryText.slice(index, index + 2));
  const queryGrams = [...grams];
  const scored = paragraphs.map(paragraph => ({
    paragraph,
    score: queryGrams.reduce((total, gram) => total + Number(paragraph.text.includes(gram)), 0),
  }));
  // 只保留达到显著重合的段落：某个常用词（如「市集」）可能出现在大量段落里，
  // 按绝对分数取前几名才能挑出真正相关的那几段；并列满分（同分）时保持原文顺序
  const maxScore = scored.reduce((best, item) => Math.max(best, item.score), 0);
  if (maxScore === 0) return { text: boundaryExcerpts(head, tail, budget), truncated: true };
  const ranked = scored.filter(item => item.score >= Math.ceil(maxScore / 2))
    .sort((a, b) => b.score - a.score || a.paragraph.id - b.paragraph.id).slice(0, 6);
  const picked: ProseParagraph[] = [];
  let remaining = budget;
  for (const { paragraph } of ranked) {
    const label = `（原文第 ${paragraph.id} 段）`;
    const line = label + paragraph.text;
    if (line.length <= remaining) {
      picked.push({ id: paragraph.id, text: line });
      remaining -= line.length + 1;
    } else if (picked.length === 0) {
      const excerptLabel = `（原文第 ${paragraph.id} 段节选）`;
      const length = budget - excerptLabel.length;
      return {
        text: length > 0 ? excerptLabel + excerptAroundMatches(paragraph.text, grams, length) : "",
        truncated: true,
      };
    }
  }
  return {
    text: picked.sort((a, b) => a.id - b.id).map(item => item.text).join("\n"),
    truncated: true,
  };
}

/** 迁移相对本章的阶段 */
export type MigrationPhase = "not-started" | "in-progress" | "ending" | "completed";

/**
 * 判定迁移相对目标章阶段的纯函数（不依赖存储）。
 * startOrder / endOrder 为全书章序（1 起）；endOrder 为 null 表示开放区间（未结束）。
 */
export function migrationPhaseAt(
  startOrder: number,
  endOrder: number | null,
  chapterOrder: number,
): MigrationPhase {
  if (chapterOrder < startOrder) return "not-started";
  if (endOrder === null) return "in-progress";
  if (chapterOrder < endOrder) return "in-progress";
  if (chapterOrder === endOrder) return "ending";
  return "completed";
}

/**
 * 按**全书大纲树**（根节点版本）给节点分组。
 * 不使用章节点自身 version——章节规划后建的章节点版本号不随所属树推进，树版本以根（部）为准；
 * 父级链断裂（中间层缺失）的节点不入任何组。
 */
function groupByTreeVersion(stored: readonly StoredOutlineNode[]): Map<number, ChapterOrderNode[]> {
  const byId = new Map(stored.map((node) => [node.id, node]));
  const rootVersion = (startId: string): number | undefined => {
    let current = byId.get(startId);
    const seen = new Set<string>();
    while (current && current.node.parentId !== null && !seen.has(current.id)) {
      seen.add(current.id);
      current = byId.get(current.node.parentId);
    }
    return current && current.node.parentId === null ? current.node.version : undefined;
  };
  const groups = new Map<number, ChapterOrderNode[]>();
  for (const node of stored) {
    const version = rootVersion(node.id);
    if (version === undefined) continue;
    const list = groups.get(version) ?? [];
    list.push({
      id: node.id,
      parentId: node.node.parentId,
      type: node.node.type,
      sort: node.node.sort,
    });
    groups.set(version, list);
  }
  return groups;
}

/** 全书大纲版本（章所在树的根节点 version）与本章在其内的章序 */
export interface ChapterTreePosition {
  version: number;
  order: number;
  /** 目标章所属全书大纲版本的完整章序（包含归档树，版本之间不比较） */
  chapterOrder: ReadonlyMap<string, number>;
}

/** 解析目标章所属全书大纲版本与章序；不可解析（父级链断裂 / 非章节点）返回 undefined */
export function resolveChapterTreePosition(
  outlineStore: OutlineStore,
  novelId: string,
  chapterNodeId: string,
): ChapterTreePosition | undefined {
  const groups = groupByTreeVersion(outlineStore.listOutlineNodes(novelId));
  for (const [version, nodes] of groups) {
    const chapterOrder = buildChapterOrder(nodes);
    const order = chapterOrder.get(chapterNodeId);
    if (order !== undefined) return { version, order, chapterOrder };
  }
  return undefined;
}

/** 角色卡摘要行（注入基准 / 已结束状态用；控制 prompt 体积） */
function characterDigestLine(character: Character): string {
  const parts = [
    `定位：${character.core.narrativeRole}`,
    character.basicInfo.appearance ? `外貌：${character.basicInfo.appearance}` : null,
    character.personality ? `性格：${character.personality}` : null,
    `渴望：${character.core.desire}`,
    `恐惧：${character.core.fear}`,
  ].filter((part): part is string => part !== null);
  return `${character.basicInfo.name}（${parts.join("；")}）`;
}

/** 创作指导字段：迁移作用于这些字段时须标明「作者规划，不是角色已知信息」 */
const AUTHORING_FIELDS: ReadonlySet<CharacterFieldPath> = new Set([
  "creationPurpose",
  "trajectory",
  "endingDirection",
]);

/** 补齐摘要省略的设定；作者指导始终独立展示，包括尚无迁移的基准值。 */
function characterSupplementLines(character: Character): string[] {
  const lines: string[] = [];
  for (const field of ["basicInfo.gender", "background", "characterGoal", "relationships"] as const) {
    const value = readCharacterField(character, field);
    if (value !== null) lines.push(`  ${CHARACTER_FIELD_SPECS[field].label}：${value}`);
  }
  lines.push(`【作者创作指导 · ${character.basicInfo.name}（不是角色已知信息，也不代表结局事件已经发生）】`);
  for (const field of AUTHORING_FIELDS) {
    const value = readCharacterField(character, field);
    if (value !== null) lines.push(`  ${CHARACTER_FIELD_SPECS[field].label}：${value}`);
  }
  return lines;
}

export interface CharacterStateContextOptions {
  novelId: string;
  chapterNodeId: string;
  characterStore: CharacterStore;
  migrationStore: CharacterMigrationStore;
  outlineStore: OutlineStore;
  cast: readonly { characterId: string; role: string }[];
}

export interface CharacterStateContext {
  /** 【登场角色状态】与【本章角色变化计划】两块的 prompt 行；无角色时为空数组 */
  lines: string[];
  /** 实际注入的角色数 */
  characterCount: number;
  /** 进行中 / 本章完成的迁移计划条数 */
  planCount: number;
  /** 已结束迁移（基准之上已生效的新值）条数 */
  completedCount: number;
}

/**
 * 组装【登场角色状态】与【本章角色变化计划】两块 prompt 行。
 * 名单顺序和本章作用由 chapter_characters 决定。
 */
export function buildCharacterStateContext(
  options: CharacterStateContextOptions,
): CharacterStateContext {
  const { novelId, chapterNodeId, characterStore, migrationStore, outlineStore } = options;
  if (!options.cast.length) throw new Error("本章缺少完整登场名单，无法生成正文");
  const cast = options.cast.map(({ characterId, role }) => {
    const row = characterStore.getCharacter(characterId);
    if (row?.novelId !== novelId || !role.trim()) throw new Error("登场角色资料不完整：" + characterId);
    return row;
  });

  const position = resolveChapterTreePosition(outlineStore, novelId, chapterNodeId);
  const orderByChapter = position?.chapterOrder ?? new Map<string, number>();

  const castIdSet = new Set(cast.map((stored) => stored.id));
  // 只取**同全书大纲版本**的已确认迁移（换版后旧迁移保留在旧版本、不混入新版）
  const migrations = migrationStore
    .listMigrations(novelId)
    .map((stored) => stored.migration)
    .filter(
      (migration) =>
        migration.status === "confirmed" &&
        castIdSet.has(migration.characterId) &&
        migration.startChapterId !== null &&
        orderByChapter.has(migration.startChapterId) &&
        (position === undefined || migration.outlineVersion === position.version),
    );

  const lines: string[] = ["【登场角色状态（角色基准卡 + 已结束迁移后的状态）】"];
  const planLines: string[] = [];
  const historyLines: string[] = [];
  let planCount = 0;
  let completedCount = 0;

  lines.push("本章作用仅为创作指导，不是已发生的事实或视角人物的已知信息。遵循叙事视角与揭晓时机，不得提前揭露伪装身份。");
  const aliases = position ? characterStore.outlineAliases(novelId, position.version) : [];
  for (const [index, stored] of cast.entries()) {
    const labels = aliases.filter(item => item.characterId === stored.id).map(item => item.alias);
    if (labels.length) lines.push(`作者确认的身份（按剧情揭晓）：${stored.character.basicInfo.name} 对应 ${labels.join("、")}`);
    const role = options.cast[index]?.role;
    if (role) lines.push(stored.character.basicInfo.name + " · 本章作用：" + role);
    let effective = stored.character;
    const notes: string[] = [];
    const plans: string[] = [];

    if (position) {
      for (const field of Object.keys(CHARACTER_FIELD_SPECS) as CharacterFieldPath[]) {
        const chain = migrations
          .filter((m) => m.characterId === stored.id && m.migrateField === field)
          .sort(
            (a, b) =>
              (orderByChapter.get(a.startChapterId ?? "") ?? 0) -
              (orderByChapter.get(b.startChapterId ?? "") ?? 0),
          );
        if (chain.length === 0) continue;

        const entries = chain
          .map((migration) => ({
            migration,
            start: orderByChapter.get(migration.startChapterId ?? "") ?? 0,
            end:
              migration.endChapterId === null
                ? null
                : (orderByChapter.get(migration.endChapterId) ?? null),
          }))
          .sort((a, b) => a.start - b.start);

        // 当前链上的前段历史也要保留：后段进行中时不能把前段的变化依据丢掉。
        const completed = entries.filter((entry) => entry.end !== null && entry.end < position.order);
        for (const entry of completed) {
          historyLines.push(describePlan(stored.character.basicInfo.name, entry.migration, "completed", entry.start, entry.end, field));
        }

        // 覆盖 / 起始于本章（进行中或本章完成）→ 参考沿用旧值，变化进计划块
        const current = entries.find(
          (entry) => entry.start <= position.order && (entry.end === null || entry.end >= position.order),
        );
        if (current) {
          effective = applyCharacterField(effective, field, current.migration.oldValue);
          plans.push(
            describePlan(
              stored.character.basicInfo.name,
              current.migration,
              migrationPhaseAt(current.start, current.end, position.order),
              current.start,
              current.end,
              field,
            ),
          );
          planCount += 1;
          continue;
        }

        // 完全结束于本章之前 → 参考沿用链上最后一条的新值（该标签不宣称已通过独立兑现验证）
        const last = completed[completed.length - 1];
        if (last) {
          effective = applyCharacterField(effective, field, last.migration.newValue);
          const label = CHARACTER_FIELD_SPECS[field].label;
          if (!AUTHORING_FIELDS.has(field)) {
            notes.push(
              `${label}${last.migration.newValue === null ? "已清空" : `「${last.migration.newValue}」`}为已结束迁移（第 ${last.start} 章起至第 ${last.end} 章）后的状态`,
            );
          }
          completedCount += 1;
        }
      }
    }

    lines.push(characterDigestLine(effective));
    lines.push(...characterSupplementLines(effective));
    for (const note of notes) lines.push(`  说明：${note}`);
    for (const plan of plans) planLines.push(plan);
  }

  if (historyLines.length > 0) {
    lines.push("", "【已结束角色迁移历史（计划区间已结束，不代表正文已兑现）】",
      "这些是作者已确认的变化安排，可作为人物沿革与本章状态的依据；诱因和过渡描述不证明前章已写出相应事件，不得凭空声称未提供的事件已经发生。作者指导字段只表示创作方案调整，不表示结局事件已经发生。",
      ...historyLines);
  }

  if (planLines.length > 0) {
    lines.push(
      "",
      "【本章角色变化计划（创作计划，不是已经发生的事实）】",
      "进行中的人物属性变化须呈现渐变过程（不用百分比机械插值，也不得提前呈现目标状态的全部特征）；标「本章完成」的人物属性在本章内完成该变化并呈现诱因与转变。作者指导字段仅约束创作方向，方案调整完成不代表结局事件已经发生。",
      "诱因与过渡描述是作者的写作依据，不得让角色凭空声称此前发生过未提供的事件，本章呈现须与现有概述相容。",
      ...planLines,
    );
  }

  return { lines, characterCount: cast.length, planCount, completedCount };
}

/** 单条迁移计划块（含阶段、区间、诱因与过渡描述；创作指导字段附声明） */
function describePlan(
  characterName: string,
  migration: CharacterMigration,
  phase: MigrationPhase,
  startOrder: number,
  endOrder: number | null,
  field: CharacterFieldPath,
): string {
  const spec = CHARACTER_FIELD_SPECS[field];
  const range =
    endOrder === null
      ? `第 ${startOrder} 章起（结束章未定）`
      : phase === "ending"
        ? `第 ${startOrder} 章起至第 ${endOrder} 章（本章完成）`
        : `第 ${startOrder} 章起至第 ${endOrder} 章`;
  const authoring = AUTHORING_FIELDS.has(field);
  const phaseLabel = phase === "completed"
    ? (authoring ? "指导方案调整区间已结束" : "计划区间已结束")
    : phase === "ending"
      ? (authoring ? "本章完成指导方案调整" : "本章完成变化")
      : (authoring ? "指导方案调整进行中" : "进行中");
  const head = `- ${characterName} · ${spec.label}（${phaseLabel}，${range}；序号 ${migration.sequence} · 修订 v${migration.revision}）：旧值「${migration.oldValue ?? "（未设定）"}」→ 目标「${migration.newValue ?? "（未设定）"}」`;
  const body = [
    migration.trigger ? `  诱因：${migration.trigger}` : null,
    migration.transitionGuidance ? `  过渡描述：${migration.transitionGuidance}` : null,
    authoring
      ? "  注意：该字段是作者的创作指导，不是角色本人已知的信息，不得让角色直接说出或意识到；方案调整不代表结局事件已经发生。"
      : null,
  ].filter((line): line is string => line !== null);
  return [head, ...body].join("\n");
}

export interface NeighborChapter {
  id: string;
  name: string;
  summary: string | null;
}

export interface NeighborChapterContext {
  /** 全书章序紧邻的上一章（可跨幕）；无前章为 null */
  previous: NeighborChapter | null;
  /** 上一章正文（预算内）；未生成 / 文件缺失 / 超预算为 null（回退概述） */
  previousProse: string | null;
  /** 全书章序紧邻的下一章（可跨幕，只取概述）；无后章为 null */
  next: NeighborChapter | null;
}

export interface NeighborChapterContextOptions {
  novelId: string;
  chapterNodeId: string;
  outlineStore: OutlineStore;
  documentStore: DocumentStore;
  outputDir: string;
}

/**
 * 按全书章序解析前后章（覆盖跨幕衔接）：上一章正文可用且不超预算时纳入，
 * 否则回退其概述；下一章只取概述（不注入正文，避免抢写其情节）。
 */
export function buildNeighborChapterContext(
  options: NeighborChapterContextOptions,
): NeighborChapterContext {
  const { novelId, chapterNodeId, outlineStore, documentStore, outputDir } = options;
  const position = resolveChapterTreePosition(outlineStore, novelId, chapterNodeId);
  if (!position) return { previous: null, previousProse: null, next: null };

  const currentNodes = outlineStore.listOutlineNodes(novelId, { currentOnly: true });
  // 全局章序须按完整树（部 → 幕 → 章）下探：只喂章节点会让父级幕缺失、章不可达
  const order = buildChapterOrder(
    currentNodes.map((node) => ({
      id: node.id,
      parentId: node.node.parentId,
      type: node.node.type,
      sort: node.node.sort,
    })),
  );
  const ordered = currentNodes
    .filter((node) => node.node.type === "chapter")
    .map((node) => ({ node, order: order.get(node.id) }))
    .filter(
      (entry): entry is { node: StoredOutlineNode; order: number } => entry.order !== undefined,
    )
    .sort((a, b) => a.order - b.order);

  const previousNode = ordered.find((entry) => entry.order === position.order - 1)?.node;
  const nextNode = ordered.find((entry) => entry.order === position.order + 1)?.node;

  let previousProse: string | null = null;
  if (previousNode) {
    const document = documentStore.getDocumentByChapter(previousNode.id);
    const prose = document ? readDocumentArtifact(document.filePath, outputDir) : null;
    if (prose !== null && prose.length <= PREVIOUS_CHAPTER_PROSE_BUDGET) {
      previousProse = prose;
    }
  }

  return {
    previous: previousNode
      ? { id: previousNode.id, name: previousNode.node.name, summary: previousNode.node.summary }
      : null,
    previousProse,
    next: nextNode
      ? { id: nextNode.id, name: nextNode.node.name, summary: nextNode.node.summary }
      : null,
  };
}

/** 供调用方复用：角色卡字段读取（类型再导出，避免调用方直接依赖 shared 内部） */
export type { StoredCharacter };
