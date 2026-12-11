import { characterLabel, characterUses, type Directory } from "@novel/shared";
import {
  askConfirm as confirmLine,
  askInt as intLine,
  askLine,
  askMultiSelect as multiSelectLine,
  askOptional,
  askRequired,
  askSelect as selectLine,
  closePrompt,
} from "../cli/prompt";
import type {
  ChapterNewForeshadow,
  ChapterPlanView,
  Character,
  CoreConflict,
  ForeshadowBinding,
  NewCharacterOutline,
  NewLocation,
  Outline,
  OutlineNewForeshadow,
  Stage,
  View,
  WorldviewView,
} from "@novel/shared";
import type { UiChannel } from "./channel";

/**
 * 终端交互通道：包装 cli/prompt 原语，视图渲染为文本。
 * 确认门视图与提问拼成同一条提示原子出现（并发确认时摘要与提问不会错位）。
 */
export class CliChannel implements UiChannel {
  async askLine(prompt: string): Promise<string | null> {
    return askLine(prompt);
  }

  async askText(prompt: string, opts?: { optional?: boolean }): Promise<string> {
    return opts?.optional ? askOptional(prompt) : askRequired(prompt);
  }

  async askSelect(
    prompt: string,
    options: readonly string[],
    opts?: { allowCustom?: boolean },
  ): Promise<string> {
    return selectLine(prompt, options, opts);
  }

  async askMultiSelect(prompt: string, options: readonly string[]): Promise<string[]> {
    return multiSelectLine(prompt, options);
  }

  async askConfirm(prompt: string, opts?: { default?: boolean; view?: View }): Promise<boolean> {
    const viewText = opts?.view ? `\n${renderView(opts.view)}\n` : "";
    return confirmLine(`${viewText}${prompt}`, opts?.default ?? true);
  }

  async askInt(prompt: string, opts: { min: number; max: number; default: number }): Promise<number> {
    return intLine(prompt, opts);
  }

  notify(text: string): void {
    console.log(text);
  }

  stage(_stage: Stage): void {
    // CLI 的阶段标记已由 notify 文本承载（【1/5】…），无需重复输出
  }

  present(view: View): void {
    console.log(`\n${renderView(view)}`);
  }

  close(): void {
    closePrompt();
  }
}

/** 视图 → 终端文本（确认门拼入提问、present 独立展示共用；导出供单测） */
export function renderView(view: View): string {
  switch (view.kind) {
    case "field-summary":
      return `📋 【${view.label}】${view.summary}`;
    case "character-card":
      return formatCharacterCard(view.character);
    case "outline":
      return view.detail === "confirm"
        ? formatOutlineForConfirm(view.outline, view.directory, view.newCharacters, view.newForeshadows, view.newLocations)
        : formatOutlineFull(view.outline);
    case "chapter-plan":
      return formatChapterPlan(view, view.newCharacters, view.newForeshadows, view.foreshadowBindings, view.newLocations, view.foreshadowRecoverBindings);
    case "worldview":
      return formatWorldview(view);
    case "conflict":
      return formatConflict(view.conflict);
    case "novel-basics":
      return [
        `小说类型：${view.genre}`,
        `叙事视角：${view.narrativePov}`,
        `目标受众：${view.audience.join("、") || "未选择"}`,
        `补充说明：${view.supplement || "无"}`,
      ].join("\n");
  }
}

/** 格式化完整角色卡（拼入 submit 最终确认提示，随提问原子出现） */
function formatCharacterCard(c: Character): string {
  const lines = [
    `📝 角色卡汇总：`,
    `  👤 ${c.basicInfo.name}（${c.core.narrativeRole}${c.basicInfo.gender ? `，${c.basicInfo.gender}` : ""}）`,
  ];
  if (c.basicInfo.appearance) lines.push(`     外貌：${c.basicInfo.appearance}`);
  lines.push(`     渴望：${c.core.desire}`);
  lines.push(`     恐惧：${c.core.fear}`);
  lines.push(`     背景：${c.background}`);
  if (c.personality) lines.push(`     性格：${c.personality}`);
  if (c.characterGoal) lines.push(`     角色目的：${c.characterGoal}`);
  lines.push(`     创作目的：${c.creationPurpose}`);
  if (c.trajectory) lines.push(`     轨迹：${c.trajectory}`);
  lines.push(`     结局方向：${c.endingDirection}`);
  if (c.relationships) lines.push(`     关系：${c.relationships}`);
  return lines.join("\n");
}

/** 确认视图：剧情梗概、主题、两级部/幕名称与概述 + 新增角色/伏笔/地点清单（详细情节点在保存后完整展示） */
function formatOutlineForConfirm(
  o: Outline,
  directory?: Directory,
  newCharacters?: NewCharacterOutline[],
  newForeshadows?: OutlineNewForeshadow[],
  newLocations?: NewLocation[],
): string {
  const view = { directory, newCharacters, newForeshadows };
  const lines = [`📖 大纲草稿：《${o.title}》`, `  剧情梗概：${o.logline}`];
  if (o.theme) lines.push(`  主题：${o.theme}`);
  for (const part of o.parts) {
    lines.push(`  ▶ ${part.name}：${part.summary}`);
    for (const act of part.acts) {
      lines.push(`    ▶ ${act.name}：${act.summary}`);
    }
  }
  if (newCharacters && newCharacters.length > 0) {
    lines.push(`  ✨ 本次大纲新增角色（确认后自动入库）：`);
    for (const c of newCharacters) {
      lines.push(`    · ${c.name}——${c.description}${characterUses(view, c.tempId)}`);
    }
  }
  if (newForeshadows && newForeshadows.length > 0) {
    lines.push(`  ✨ 本次大纲伏笔（确认后自动入库）：`);
    for (const f of newForeshadows) {
      lines.push(`    · [${f.actName}] ${f.surfaceAction} ⇢ ${f.hiddenTruth}（注意度 ${f.attentionLevel}，服务：${f.characterRefs.map(r => characterLabel(view, r)).join("、")}，回收幕：${f.recoverActNames.join("、")}）`);
    }
  }
  if (newLocations && newLocations.length > 0) {
    lines.push(`  ✨ 本次大纲新增地点（确认后自动入库）：`);
    for (const l of newLocations) {
      lines.push(`    · ${l.name}——${l.description}`);
    }
  }
  return lines.join("\n");
}

/** 全量大纲：含每幕关键情节点 */
function formatOutlineFull(o: Outline): string {
  const lines = [`✅ 大纲已生成：`, `  《${o.title}》——${o.logline}`];
  if (o.theme) lines.push(`  主题：${o.theme}`);
  o.parts.forEach((part) => {
    lines.push(`  ▶ ${part.name}：${part.summary}`);
    part.acts.forEach((act) => {
      lines.push(`    ▶ ${act.name}：${act.summary}`);
      act.keyPlotPoints.forEach((p, i) => lines.push(`      ${i + 1}) ${p}`));
    });
  });
  return lines.join("\n");
}

/** 章节规划确认视图：本幕梗概、关键情节点与推荐章节列表 + 新增角色/伏笔/地点清单与伏笔绑定（拼入 save_chapters 最终确认提示） */
function formatChapterPlan(
  view: ChapterPlanView,
  newCharacters?: NewCharacterOutline[],
  newForeshadows?: ChapterNewForeshadow[],
  foreshadowBindings?: ForeshadowBinding[],
  newLocations?: NewLocation[],
  foreshadowRecoverBindings?: ForeshadowBinding[],
): string {
  const lines = [
    `📑 章节规划草稿（${view.actName}）`,
    `  本幕梗概：${view.actSummary}`,
    `  关键情节点：`,
    ...view.keyPlotPoints.map((p, i) => `    ${i + 1}) ${p}`),
    `  拟分 ${view.plan.chapters.length} 章：`,
    ...view.plan.chapters.map(
      (c, i) =>
        `    第${i + 1}章 ${c.name}：${c.summary}（登场：${c.characters.map((x) => characterLabel(view, x.characterRef) + " · " + x.role).join("、")}）`,
    ),
  ];
  if (newCharacters && newCharacters.length > 0) {
    lines.push(`  ✨ 本次规划新增角色（确认后自动入库）：`);
    for (const c of newCharacters) {
      lines.push(`    · ${c.name}——${c.description}${characterUses(view, c.tempId)}`);
    }
  }
  if (newForeshadows && newForeshadows.length > 0) {
    lines.push(`  ✨ 本次规划新增伏笔（确认后自动入库）：`);
    for (const f of newForeshadows) {
      lines.push(`    · [${f.chapterName}] ${f.surfaceAction} ⇢ ${f.hiddenTruth}（注意度 ${f.attentionLevel}，服务：${f.characterRefs.map(r => characterLabel(view, r)).join("、")}）`);
      for (const recovery of f.recoveryPlan) {
        lines.push(`      回收幕：${recovery.actName}：${recovery.chapterNames.length > 0 ? recovery.chapterNames.join("、") : "待细化（尚未规划回收章）"}`);
      }
    }
  }
  if (foreshadowBindings && foreshadowBindings.length > 0) {
    lines.push(`  🔗 伏笔绑定（确认后生效）：`);
    for (const b of foreshadowBindings) {
      lines.push(`    ${b.index}) → ${b.chapterName}`);
    }
  }
  if (foreshadowRecoverBindings && foreshadowRecoverBindings.length > 0) {
    lines.push(`  ♻ 伏笔回收绑定（确认后生效）：`);
    for (const b of foreshadowRecoverBindings) {
      lines.push(`    ${b.index}) → ${b.chapterName}`);
    }
  }
  if (newLocations && newLocations.length > 0) {
    lines.push(`  ✨ 本次规划新增地点（确认后自动入库）：`);
    for (const l of newLocations) {
      lines.push(`    · ${l.name}——${l.description}`);
    }
  }
  return lines.join("\n");
}

const WORLDVIEW_FIELD_LABELS = {
  geography: "地理位置",
  fantasyAttributes: "架空属性",
  realWorldMapping: "现实映射",
  taboos: "禁忌",
} as const;

/** 世界观确认视图：编号禁忌、未设定项、修订轮的本轮改动与未采纳项 */
function formatWorldview(view: WorldviewView): string {
  const wv = view.worldview;
  const hasChanges = (view.changes?.length ?? 0) > 0;
  const hasIgnored = (view.ignored?.length ?? 0) > 0;
  // 只标忽略、没有改动的修订轮同样是修订轮：标题必须区别于首轮
  const title = hasChanges
    ? "📝 世界观 · 已按你的反馈修改："
    : hasIgnored
      ? "📝 世界观 · 已核对你的反馈："
      : "📝 世界观设定：";
  const lines = [title];
  if (hasChanges) {
    lines.push("  本轮改动：");
    for (const change of view.changes ?? []) {
      const source = change.sources?.length ? `反馈第 ${change.sources.join("、")} 句 → ` : "";
      const label = WORLDVIEW_FIELD_LABELS[change.field];
      switch (change.op) {
        case "set":
          lines.push(`    · ${source}${label}：${change.before ?? "未设定"} → ${change.after}`);
          break;
        case "clear":
          lines.push(`    · ${source}${label}：${change.before ?? "未设定"} → 已清除`);
          break;
        case "update":
          lines.push(`    · ${source}${label}：「${change.before}」→「${change.after}」`);
          break;
        case "remove":
          lines.push(`    · ${source}${label}：已删除「${change.before}」`);
          break;
        case "add":
          lines.push(`    · ${source}${label}：新增「${change.after}」`);
          break;
      }
    }
  }
  lines.push(
    `  地理位置：${wv.background.geography}`,
    `  架空属性：${wv.background.fantasyAttributes ?? "未设定"}`,
    `  现实映射：${wv.background.realWorldMapping ?? "未设定"}`,
    "  禁忌：",
    ...wv.taboos.map((taboo, index) => `    ${index + 1}. ${taboo}`),
  );
  if (view.unaddressed?.length) {
    lines.push("  仍未处理的反馈：");
    for (const item of view.unaddressed) {
      lines.push(`    · 第 ${item.index} 句「${item.text}」`);
    }
  }
  if (view.ignored?.length) {
    lines.push("  未采纳的反馈：");
    for (const item of view.ignored) {
      lines.push(`    · 第 ${item.index} 句「${item.text}」——${item.reason}`);
    }
  }
  return lines.join("\n");
}

function formatConflict(c: CoreConflict): string {
  return [
    "核心冲突",
    `  由来：${c.origin}`,
    `  影响：${c.impact}`,
    `  理想解决：${c.idealResolution}`,
  ].join("\n");
}
