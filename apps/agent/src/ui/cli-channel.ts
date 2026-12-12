import {
  characterLabel,
  characterUses,
  PLOT_DIRECTION_CONSTRAINT_KIND_LABELS,
  PLOT_DIRECTION_MODE_LABELS,
  plotDirectionModeFromLabel,
  plotDirectionSchema,
  type Directory,
  type PlotDirectionAnswer,
  type PlotDirectionAsk,
  type PlotDirectionConstraintKind,
  type PlotDirectionDraft,
  type PlotDirectionMode,
  type PlotDirection,
} from "@novel/shared";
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

  async askPlotDirection(ask: PlotDirectionAsk): Promise<PlotDirectionAnswer> {
    return askPlotDirectionCli(ask);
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
    case "plot-direction":
      return formatPlotDirectionResult(view.direction);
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

/** 剧情走向提交后的只读成果 */
function formatPlotDirectionResult(direction: PlotDirection): string {
  return [
    "✅ 剧情走向已确认（只读）",
    `  起始：${direction.opening}`,
    `  整体走向：${direction.trajectory}`,
    `  结局：${direction.ending}`,
    "  关键帧：",
    ...direction.keyFrames.map((frame, index) => `    ${index + 1}) ${frame}`),
    ...(direction.constraints.length > 0
      ? direction.constraints.map(
          (item, index) =>
            `  约束 ${index + 1}：${PLOT_DIRECTION_CONSTRAINT_KIND_LABELS[item.kind]}——${item.text}`,
        )
      : ["  约束限制：未设置"]),
  ].join("\n");
}

/** 剧情走向：逐字段录入、按项增删改序，再选择暂存 / AI 操作 / 提交 */
async function askPlotDirectionCli(ask: PlotDirectionAsk): Promise<PlotDirectionAnswer> {
  const form = structuredClone(ask.form);
  let description = ask.description;
  const confirmDiscard = async (action: string) =>
    (description === ask.description && JSON.stringify(form) === JSON.stringify(ask.form))
    || confirmLine(`${action}会丢弃未暂存的修改，是否继续？`, false);
  if (ask.notice) console.log(`\n${ask.notice}`);
  for (;;) {
    console.log(`\n${formatPlotDirectionDraft(ask.mode, form, description)}`);
    const options: { label: string; action: string }[] = [
      { label: "编辑起始", action: "opening" },
      { label: "编辑整体走向", action: "trajectory" },
      { label: "编辑结局", action: "ending" },
      { label: "管理关键帧", action: "keyFrames" },
      { label: "管理约束限制", action: "constraints" },
    ];
    if (ask.mode === "generate") options.push({ label: "编辑剧情描述", action: "description" });
    if (ask.actions.includes("generate")) options.push({ label: "生成剧情走向", action: "generate" });
    if (ask.actions.includes("polish")) options.push({ label: "AI 润色", action: "polish" });
    if (ask.actions.includes("restore")) options.push({ label: "恢复上次 AI 操作前的内容", action: "restore" });
    if (ask.actions.includes("retry")) options.push({ label: "重试上次请求", action: "retry" });
    if (ask.actions.includes("switchMode")) options.push({ label: "切换填写方式", action: "switchMode" });
    if (ask.actions.includes("saveDraft")) options.push({ label: "暂存（保存当前填写）", action: "saveDraft" });
    if (ask.actions.includes("submit")) options.push({ label: "确认提交（提交后只能查看）", action: "submit" });

    const picked = await selectLine("请选择操作", options.map((option) => option.label));
    const action = options.find((option) => option.label === picked)?.action;
    switch (action) {
      case "opening":
        form.opening = await askOptional("起始（故事开头的状态或事件，回车清空）> ");
        break;
      case "trajectory":
        form.trajectory = await askOptional("整体走向（全书主线、推进顺序与因果，回车清空）> ");
        break;
      case "ending":
        form.ending = await askOptional("结局（收尾状态，可明确写开放式结局；回车清空）> ");
        break;
      case "keyFrames":
        await manageKeyFrames(form);
        break;
      case "constraints":
        await manageConstraints(form);
        break;
      case "description":
        description = await askOptional("剧情描述（回车清空）> ");
        break;
      case "generate": {
        if (!description.trim()) description = await askRequired("请描述你想写的剧情走向（开局、结局、事件顺序与禁令）> ");
        if (JSON.stringify(form) !== JSON.stringify(ask.form)
          && !await confirmLine("生成结果将替换当前表单，可恢复生成前的内容。是否继续？", false)) break;
        return { action: "generate", description, form };
      }
      case "polish":
        if (!plotDirectionErrors(form, "润色")) break;
        return { action: "polish", form, description };
      case "submit":
        if (!plotDirectionErrors(form, "提交")) break;
        return { action: "submit", form };
      case "restore":
        if (!await confirmDiscard("恢复原稿")) break;
        return { action: "restore" };
      case "retry":
        if (!await confirmDiscard("重试上次请求")) break;
        return { action: "retry" };
      case "switchMode": {
        const mode = await selectPlotDirectionMode();
        if (mode === ask.mode || !await confirmDiscard("切换填写方式")) break;
        return { action: "switchMode", mode };
      }
      case "saveDraft":
        return { action: "saveDraft", form, description };
      default:
        break;
    }
  }
}

async function selectPlotDirectionMode(): Promise<PlotDirectionMode> {
  const picked = await selectLine("选择填写方式", [
    PLOT_DIRECTION_MODE_LABELS.manual,
    PLOT_DIRECTION_MODE_LABELS.generate,
  ]);
  return plotDirectionModeFromLabel(picked) ?? "manual";
}

async function manageKeyFrames(form: PlotDirectionDraft): Promise<void> {
  for (;;) {
    console.log(`\n关键帧（按当前顺序）：${form.keyFrames.length === 0 ? "未设置" : ""}`);
    form.keyFrames.forEach((frame, index) => console.log(`  ${index + 1}. ${frame || "（空）"}`));
    const options = ["添加关键帧"];
    if (form.keyFrames.length > 0) {
      options.push("编辑关键帧", "删除关键帧", "上移关键帧", "下移关键帧");
    }
    options.push("返回");
    const picked = await selectLine("关键帧操作", options);
    if (picked === "返回") return;
    if (picked === "添加关键帧") {
      form.keyFrames.push(await askRequired("新的关键帧（重大转折、揭露或事件）> "));
      continue;
    }
    const index = await intLine("选择第几帧", {
      min: 1,
      max: form.keyFrames.length,
      default: 1,
    }) - 1;
    if (picked === "编辑关键帧") {
      form.keyFrames[index] = await askOptional("关键帧内容（回车清空）> ");
    } else if (picked === "删除关键帧") {
      form.keyFrames.splice(index, 1);
      if (form.keyFrames.length === 0) console.log("⚠ 已删除最后一帧，提交前需要补齐至少一个关键帧。");
    } else if (picked === "上移关键帧" && index > 0) {
      [form.keyFrames[index - 1], form.keyFrames[index]] = [form.keyFrames[index]!, form.keyFrames[index - 1]!];
    } else if (picked === "下移关键帧" && index < form.keyFrames.length - 1) {
      [form.keyFrames[index], form.keyFrames[index + 1]] = [form.keyFrames[index + 1]!, form.keyFrames[index]!];
    }
  }
}

async function manageConstraints(form: PlotDirectionDraft): Promise<void> {
  for (;;) {
    console.log(`\n约束限制：${form.constraints.length === 0 ? "未设置" : ""}`);
    form.constraints.forEach((item, index) => {
      console.log(`  ${index + 1}. [${PLOT_DIRECTION_CONSTRAINT_KIND_LABELS[item.kind]}] ${item.text || "（空）"}`);
    });
    const options = ["添加约束"];
    if (form.constraints.length > 0) options.push("编辑约束", "删除约束");
    if (form.constraints.length > 1) options.push("上移约束", "下移约束");
    options.push("返回");
    const picked = await selectLine("约束操作", options);
    if (picked === "返回") return;
    if (picked === "添加约束") {
      const kind = await selectConstraintKind();
      const text = await askRequired("约束内容 > ");
      form.constraints.push({ kind, text });
      continue;
    }
    const index = await intLine("选择第几条约束", {
      min: 1,
      max: form.constraints.length,
      default: 1,
    }) - 1;
    if (picked === "删除约束") {
      form.constraints.splice(index, 1);
      continue;
    }
    if (picked === "上移约束" || picked === "下移约束") {
      const target = index + (picked === "上移约束" ? -1 : 1);
      if (target >= 0 && target < form.constraints.length) {
        [form.constraints[index], form.constraints[target]] = [form.constraints[target]!, form.constraints[index]!];
      }
      continue;
    }
    const current = form.constraints[index]!;
    const kind = await selectConstraintKind();
    const text = await askOptional(`约束内容（回车保留当前「${current.text}」）> `);
    form.constraints[index] = { kind, text: text.length > 0 ? text : current.text };
  }
}

async function selectConstraintKind(): Promise<PlotDirectionConstraintKind> {
  const labels = [
    PLOT_DIRECTION_CONSTRAINT_KIND_LABELS.must,
    PLOT_DIRECTION_CONSTRAINT_KIND_LABELS.must_not,
  ];
  const picked = await selectLine("选择约束方向", [labels[0]!, labels[1]!]);
  return picked === labels[1] ? "must_not" : "must";
}

/** 校验完整表单并打印逐项错误；返回是否可继续 */
function plotDirectionErrors(form: PlotDirectionDraft, action: string): boolean {
  const parsed = plotDirectionSchema.safeParse(form);
  if (parsed.success) return true;
  for (const issue of parsed.error.issues) {
    const path = issue.path
      .map((segment, index) =>
        typeof segment === "number" ? `第 ${segment + 1} 项` : index === 0 ? String(segment) : String(segment),
      )
      .join(" ");
    console.log(`⚠ ${action}前请修正：${path || "表单"}——${issue.message}`);
  }
  return false;
}

function formatPlotDirectionDraft(
  mode: PlotDirectionMode,
  form: PlotDirectionDraft,
  description: string,
): string {
  const lines = [
    `📖 剧情走向（${PLOT_DIRECTION_MODE_LABELS[mode]}）`,
    "  提交后只能查看，生成和重新生成大纲都会使用这份剧情走向。",
    `  起始：${form.opening || "（未填写）"}`,
    `  整体走向：${form.trajectory || "（未填写）"}`,
    `  结局：${form.ending || "（未填写）"}`,
    "  关键帧：",
    ...(form.keyFrames.length > 0
      ? form.keyFrames.map((frame, index) => `    ${index + 1}) ${frame || "（空）"}`)
      : ["    （未设置，至少需要一个关键帧）"]),
    ...(form.constraints.length > 0
      ? form.constraints.map(
          (item, index) =>
            `  约束 ${index + 1}：${PLOT_DIRECTION_CONSTRAINT_KIND_LABELS[item.kind]}——${item.text || "（空）"}`,
        )
      : ["  约束限制：未设置"]),
  ];
  if (mode === "generate") lines.push(`  描述：${description || "（未填写，生成前需描述）"}`);
  return lines.join("\n");
}
