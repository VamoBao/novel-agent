import { characterLabel } from "@novel/shared";
import { planningRevision } from "./planning-revision";
import { checkProposal, resolver } from "./identity";
import { WorkflowInstanceStore } from "../state/workflow-instance-store";
import { pendingForeshadowRecoveries, refineForeshadowRecoveries } from "./agents/chapter-agent/foreshadow-refinement";
import type { UiChannel } from "../ui/channel";
import { getDefaultNovelStore, type NovelStore } from "../state/novel-store";
import { getDefaultWorldviewStore, type WorldviewStore } from "../state/worldview-store";
import { getDefaultCharacterStore, type CharacterStore } from "../state/character-store";
import { getDefaultOutlineStore, type OutlineStore, type StoredOutlineNode } from "../state/outline-store";
import { getDefaultForeshadowStore, type ForeshadowStore } from "../state/foreshadow-store";
import { getDefaultLocationStore, type LocationStore } from "../state/location-store";
import type { Outline } from "@novel/shared";
import { planChapters, type ChapterPlanSubmission, type PlanChaptersInput } from "./agents/chapter-agent";
import { autoCreateCharacters } from "./agents/auto-character-agent";
import { plantChapterForeshadows } from "./foreshadow-intake";
import { bindChapterCasts } from "./agents/chapter-agent/chapter-cast-intake";
import { filterNewLocations, plantNewLocations } from "./location-intake";
import { SessionCancellation } from "../agents/cancellation";
import { runWorkflow, type WorkflowRunNotice } from "../agents/workflow-runner";
import type { WorkflowContext } from "../agents/workflow-context";

export interface PlanActChaptersOptions {
  /** 交互通道（终端 / 协议 / 测试替身），业务交互的唯一出口 */
  channel: UiChannel;
  /** 目标小说创作 ID */
  novelId: string;
  /** 目标幕的 outlines 表节点 ID */
  actNodeId: string;
  /** 小说信息 store；缺省用默认 SQLite store（data/novel.db） */
  novelStore?: NovelStore;
  /** 大纲树 store；缺省用默认 SQLite store（data/novel.db） */
  outlineStore?: OutlineStore;
  /** 世界观 store；缺省用默认 SQLite store（data/novel.db） */
  worldviewStore?: WorldviewStore;
  /** 角色库 store；缺省用默认 SQLite store（data/novel.db） */
  characterStore?: CharacterStore;
  /** 伏笔 store；缺省用默认 SQLite store（data/novel.db） */
  foreshadowStore?: ForeshadowStore;
  /** 地点 store；缺省用默认 SQLite store（data/novel.db） */
  locationStore?: LocationStore;
  /** 运行实例 store；缺省用默认连接（测试可替换） */
  instanceStore?: WorkflowInstanceStore;
  /** 恢复指定根运行 ID */
  resumeRunId?: string;
  /** 根实例就绪回调 */
  onRun?: WorkflowRunNotice;
  /** 外部取消信号 */
  cancellation?: SessionCancellation;
}

export interface PlanActChaptersResult {
  novelId: string;
  actNodeId: string;
  actName: string;
  chapterCount: number;
}

function repeatedNames(names: readonly string[]): string[] {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const name of names) {
    const key = name.trim();
    if (seen.has(key)) repeated.add(key);
    seen.add(key);
  }
  return [...repeated];
}

/** 当前大纲的幕名按全书检查，章名按所属幕 ID 分组。 */
export function duplicateOutlineNames(nodes: readonly StoredOutlineNode[]) {
  const acts = nodes.filter(({ node }) => node.type === "act");
  const chaptersByAct = new Map<string, string[]>();
  for (const { node } of nodes) {
    if (node.type !== "chapter" || node.parentId === null) continue;
    const names = chaptersByAct.get(node.parentId) ?? [];
    names.push(node.name);
    chaptersByAct.set(node.parentId, names);
  }
  return {
    acts: repeatedNames(acts.map(({ node }) => node.name)),
    chapters: acts.flatMap(({ id, node }) => {
      const names = repeatedNames(chaptersByAct.get(id) ?? []);
      return names.length ? [{ actName: node.name, names }] : [];
    }),
  };
}

function assertUniqueOutlineNames(nodes: readonly StoredOutlineNode[]): void {
  const { acts, chapters } = duplicateOutlineNames(nodes);
  const quote = (names: string[]) => names.map(name => `「${name}」`).join("、");
  const errors: string[] = [];
  if (acts.length) errors.push(`全书大纲中存在重名幕${quote(acts)}`);
  for (const { actName, names } of chapters) {
    errors.push(`幕「${actName}」中存在重名章${quote(names)}`);
  }
  if (errors.length) {
    throw new Error(`${errors.join("；")}。章节规划无法确定引用位置，请先修正名称或重新生成大纲。`);
  }
}

/** 全书当前树按部→幕→章展开，ID 仅供 Agent 校验跨幕绑定使用。 */
function fullOutlineContext(nodes: readonly StoredOutlineNode[]): NonNullable<PlanChaptersInput["fullOutline"]> {
  const ordered = (items: StoredOutlineNode[]) => items.sort((a, b) => a.node.sort - b.node.sort || a.id.localeCompare(b.id));
  return ordered(nodes.filter((node) => node.node.type === "part")).flatMap((part) =>
    ordered(nodes.filter((node) => node.node.type === "act" && node.node.parentId === part.id)).map((act) => ({
      id: act.id,
      partName: part.node.name,
      partSummary: part.node.summary ?? "",
      name: act.node.name,
      summary: act.node.summary ?? "",
      keyPlotPoints: act.node.keyPlotPoints ?? [],
      chapters: ordered(nodes.filter((node) => node.node.type === "chapter" && node.node.parentId === act.id))
        .map((chapter) => ({ id: chapter.id, name: chapter.node.name, summary: chapter.node.summary ?? "" })),
    })),
  );
}

/**
 * 单幕章节规划工作流（客户端幕节点「规划本幕章节」入口）。
 *
 * 分层恢复（v26）：`plan-chapters` 根实例八个阶段
 * context → plan → save_chapters → locations → auto_characters → bind_casts
 * → refine_recoveries → foreshadows。章节方案挂 `chapter-plan` 子实例，
 * 自动建角挂 `auto-characters` 子实例，每轮伏笔细化挂 `refine-recoveries` 子实例。
 * 确定性入库（建章、地点、登场绑定、伏笔）与阶段推进同事务。
 */
export async function planActChapters(options: PlanActChaptersOptions): Promise<PlanActChaptersResult> {
  const { channel, novelId, actNodeId } = options;
  const novelStore = options.novelStore ?? getDefaultNovelStore();
  const outlineStore = options.outlineStore ?? getDefaultOutlineStore();
  const worldviewStore = options.worldviewStore ?? getDefaultWorldviewStore();
  const characterStore = options.characterStore ?? getDefaultCharacterStore();
  const foreshadowStore = options.foreshadowStore ?? getDefaultForeshadowStore();
  const locationStore = options.locationStore ?? getDefaultLocationStore();
  const instanceStore = options.instanceStore ?? new WorkflowInstanceStore(novelStore.database);

  if (!novelStore.getNovel(novelId)) throw new Error(`小说不存在，无法规划章节：${novelId}`);

  const resumeRun = options.resumeRunId
    ? instanceStore.get(options.resumeRunId)
    : instanceStore.findPendingRoot("plan-chapters", novelId, actNodeId)
      ?? instanceStore.findLatestRoot("plan-chapters", novelId, actNodeId);
  if (options.resumeRunId && !resumeRun) throw new Error("需要恢复的工作流不存在");

  const run = await runWorkflow(
    {
      store: instanceStore,
      novelId,
      kind: "plan-chapters",
      targetId: actNodeId,
      channel,
      ...(resumeRun === undefined
        ? {}
        : { resumeRunId: resumeRun.id, resumeCompleted: true }),
      ...(options.onRun === undefined ? {} : { onRun: options.onRun }),
      ...(options.cancellation === undefined ? {} : { cancellation: options.cancellation }),
    },
    (context) => runPlan(context, {
      novelId, actNodeId, channel, novelStore, outlineStore, worldviewStore,
      characterStore, foreshadowStore, locationStore,
    }),
  );
  return run.result;
}

async function runPlan(
  context: WorkflowContext,
  options: {
    novelId: string;
    actNodeId: string;
    channel: UiChannel;
    novelStore: NovelStore;
    outlineStore: OutlineStore;
    worldviewStore: WorldviewStore;
    characterStore: CharacterStore;
    foreshadowStore: ForeshadowStore;
    locationStore: LocationStore;
  },
): Promise<PlanActChaptersResult> {
  const {
    novelId, actNodeId, channel, novelStore, outlineStore, worldviewStore,
    characterStore, foreshadowStore, locationStore,
  } = options;

  // 1. context：前置校验 + 组装规划上下文（含本幕未绑/待回收伏笔清单）
  const planning = await context.runStage("context", {}, () => {
    const novel = novelStore.getNovel(novelId);
    if (!novel) throw new Error(`小说不存在，无法规划章节：${novelId}`);

    const act = outlineStore.getOutlineNode(actNodeId);
    if (!act || act.novelId !== novelId) {
      throw new Error(`幕节点不存在或不属于该小说：${actNodeId}`);
    }
    if (act.node.type !== "act") {
      throw new Error(`所选节点不是幕（类型为 ${act.node.type}），无法规划章节：${act.node.name}`);
    }
    if (act.node.summary === null || act.node.keyPlotPoints === null) {
      throw new Error(`幕「${act.node.name}」缺少梗概或关键情节点（旧数据未入库内容），无法规划章节`);
    }
    if (!act.node.isCurrentVersion) throw new Error("大纲版本已变更，无法恢复旧幕的章节规划");

    const part = act.node.parentId ? outlineStore.getOutlineNode(act.node.parentId) : undefined;
    if (!part || part.node.type !== "part") {
      throw new Error(`幕「${act.node.name}」缺少所属部节点，无法组装规划上下文`);
    }

    // 同一幕重复规划会被唯一索引拒绝（重新规划/修订流为后续需求），前置给出可读错误
    const currentNodes = outlineStore.listOutlineNodes(novelId, { currentOnly: true });
    assertUniqueOutlineNames(currentNodes);
    const hasChapters = currentNodes.some((n) => n.node.parentId === act.id && n.node.type === "chapter");
    if (hasChapters) {
      throw new Error(`幕「${act.node.name}」已有章节规划，重新规划（修订流）为后续需求`);
    }

    // 自动创建新角色需要世界观依据；前置拒绝避免「确认入库后才发现无法自动创建」的中间态
    const storedWorldview = worldviewStore.getWorldview(novelId);
    if (!storedWorldview) {
      throw new Error("该小说世界观未确认（库中无记录），无法规划章节");
    }

    return {
      novelName: novel.name,
      novelDescription: novel.description,
      novelTheme: novel.theme,
      narrativePov: novel.narrativePov,
      actId: act.id,
      actName: act.node.name,
      actVersion: act.node.version,
      actSummary: act.node.summary,
      keyPlotPoints: act.node.keyPlotPoints,
      partName: part.node.name,
      partSummary: part.node.summary,
      worldview: storedWorldview.worldview,
    };
  });

  const assertCurrentAct = (): void => {
    const currentAct = outlineStore.getOutlineNode(planning.actId);
    if (planning.actId !== actNodeId || currentAct?.novelId !== novelId || currentAct.node.type !== "act" || !currentAct.node.isCurrentVersion || currentAct.node.version !== planning.actVersion) {
      throw new Error("大纲版本已变更，无法恢复旧幕的章节规划");
    }
  };
  assertCurrentAct();
  channel.stage("chapter");
  channel.notify(`📑 章节规划 Agent 启动（${planning.actName}）…`);

  // 2. plan：章节方案子实例。父级 plan 阶段本身不缓存结果——未确认时恢复要
  // 重新读取最新的全书幕章与两份待绑清单（已确认的方案由子实例交付，不重跑）
  const accepted = await context.runStage("plan", {}, () =>
    context.runChild({ callKey: "plan", kind: "chapter-plan" }, (child) =>
      child.runStage("propose", {}, () => {
        const unboundForeshadows = foreshadowStore.listUnboundByAct(novelId, planning.actId);
        const recoverableForeshadows = foreshadowStore.listUnrecoveredByAct(novelId, planning.actId);
        return planChapters({
          aliases: characterStore.outlineAliases(novelId, planning.actVersion),
          novelTitle: planning.novelName ?? "未命名小说",
          logline: planning.novelDescription ?? "",
          theme: planning.novelTheme ?? undefined,
          narrativePov: planning.narrativePov ?? undefined,
          partName: planning.partName,
          partSummary: planning.partSummary ?? "",
          actName: planning.actName,
          actSummary: planning.actSummary,
          keyPlotPoints: planning.keyPlotPoints,
          fullOutline: fullOutlineContext(outlineStore.listOutlineNodes(novelId, { currentOnly: true })),
        }, channel, { novelId, characterStore, locationStore, unboundForeshadows, recoverableForeshadows })
          .then((confirmed) => ({
            ...confirmed,
            foreshadowContext: { unboundForeshadows, recoverableForeshadows },
          }));
      })));
  if (!accepted.plan || !accepted.foreshadowContext) throw new Error("旧章节规划缺少确认数据，无法恢复");
  checkProposal(accepted, characterStore, novelId);
  const revision = planningRevision(accepted, characterStore, context.id);
  const submission = revision.current;
  const { unboundForeshadows, recoverableForeshadows } = submission.foreshadowContext;

  // 3. save_chapters：幕下批量建章——版本核对、建章与「记录章节 ID」同一事务，
  // 任一步失败整批回滚；恢复时要么重建成批，要么直接沿用已记录的章节
  const chapterNodes = context.runStageTx("save_chapters", {}, () => {
    assertCurrentAct();
    checkProposal(submission, characterStore, novelId);
    const nodes = outlineStore.saveChapters(novelId, planning.actId, submission.plan.chapters);
    // 缓存 ID 与章名供收尾引用；绑定阶段用最新读库结果（见 bind_casts）
    return nodes.map((n) => ({ id: n.id, name: n.node.name }));
  });
  channel.notify(`📑 章节已入库：${planning.actName} 规划 ${chapterNodes.length} 章`);

  // 4. locations：新增地点确定性入库（置于角色自动入库之前）。
  // 一组确定性写与阶段推进同事务：中途失败整组回滚，恢复后重新入库不产生半批
  const checkChapters = () => {
    assertCurrentAct();
    if (chapterNodes.length !== submission.plan.chapters.length) throw new Error("章节检查点不完整");
    chapterNodes.forEach(({ id, name }, i) => {
      const row = outlineStore.getOutlineNode(id);
      if (row?.novelId !== novelId || row.node.parentId !== actNodeId || row.node.type !== "chapter" ||
          !row.node.isCurrentVersion || row.node.version !== planning.actVersion || row.node.sort !== i + 1 || row.node.name !== name || name !== submission.plan.chapters[i]?.name) {
        throw new Error("章节检查点已失效：" + name);
      }
    });
  };
  checkChapters();
  context.runStageTx("locations", {}, () => {
    checkChapters();
    const existingLocations = locationStore.listLocations(novelId).map((l) => l.location);
    const pendingLocations = filterNewLocations(submission.newLocations, existingLocations);
    if (pendingLocations.length > 0) {
      channel.notify(`\n✨ 本幕规划引入了 ${pendingLocations.length} 个新地点，正在入库…`);
      plantNewLocations({ novelId, newLocations: pendingLocations, channel, locationStore });
      channel.notify(
        `✨ 本次规划新增 ${pendingLocations.length} 个地点已自动入库：${pendingLocations.map((l) => l.name).join("、")}`,
      );
    }
    return pendingLocations.length;
  });

  // 5. auto_characters：只补齐确认声明中尚无映射的卡
  await context.runStage("auto_characters", {}, () =>
    context.runChild({ callKey: "auto-characters", kind: "auto-characters" }, async (child) =>
      child.runStage("fill_cards", {}, async () => {
        const existingCharacters = characterStore.listCharacters(novelId).map((c) => c.character);
        if (submission.newCharacters.length > 0) {
          // 部/幕节点组装伪 Outline（结构匹配 Outline，供自动创建 Agent 作登场情节上下文）
          const outlineContext: Outline = {
            title: planning.novelName ?? "未命名小说",
            logline: planning.novelDescription ?? "",
            parts: [{
              name: planning.partName,
              summary: planning.partSummary ?? "",
              acts: [{
                name: planning.actName,
                summary: planning.actSummary,
                keyPlotPoints: planning.keyPlotPoints,
              }],
            }],
          };
          const created = await autoCreateCharacters({
            novelId,
            worldview: planning.worldview,
            outline: outlineContext,
            source: "章节规划",
            get newCharacters() { return submission.newCharacters; },
            previewRename: (tempId, name) => revision.preview({
              novelId, novelStore, outlineStore, nodes: chapterNodes,
            }, tempId, name),
            rootId: context.id, guard: checkChapters,
            existingCharacters,
            channel,
            characterStore,
            get extraContext() {
              const chapters = submission.plan.chapters.map((chapter, i) => {
                const cast = chapter.characters.map(person =>
                  characterLabel(submission, person.characterRef) + " · " + person.role);
                return `第${i + 1}章 ${chapter.name}：${chapter.summary}（登场：${cast.join("、")}）`;
              });
              return "本次规划的章节列表：\n" + chapters.join("\n");
            },
          });
          return created.length;
        }
        return 0;
      })));

  assertCurrentAct();

  // 6. bind_casts：各章登场引用与作用单事务写入（绑定前全部角色已入库）。
  // 回填与阶段推进同事务
  const castResult = context.runStageTx("bind_casts", {}, () => {
    channel.notify(`🎭 正在绑定各章登场角色（${submission.plan.chapters.length} 章）…`);
    // 章节点从库按 ID 取回完整行（保存阶段只缓存了 ID 与章名）
    checkChapters();
    return bindChapterCasts({
      novelId, actNodeId, chapters: submission.plan.chapters, chapterNodes,
      resolve: resolver(characterStore, novelId, context.id),
      outlineStore,
    });
  });
  channel.notify(
    `✨ 各章登场角色已绑定：${castResult.boundChapters} 章共 ${castResult.totalBindings} 人次`,
  );

  // 7. refine_recoveries：后续幕已有章时，按轮细化原本留空的回收章。
  // 整个循环是根的一个阶段（阶段结果 = 最终细化清单），**不得**在循环里用同名阶段
  // 取每轮结果——那样首轮提交后后续轮次会命中缓存直接返回，循环无法收敛。
  // 每轮一个 round-<n> 子实例：恢复时已完成轮次直接交回结果（模型调用为零），
  // 未完成轮次继续询问；阶段未提交就中断则整体重进，子实例保证不重复确认。
  // 已提交的阶段结果只在「没有新出现的待细化条目」时复用——已提交之后另一后续幕
  // 才规划出章节时必须 restart 重进本阶段补新一轮，不能整段跳过。
  const outlineForRefine = () =>
    fullOutlineContext(outlineStore.listOutlineNodes(novelId, { currentOnly: true }));
  const cachedRefine = context.stageResult<ChapterPlanSubmission["newForeshadows"]>("refine_recoveries");
  const restartRefine = cachedRefine !== undefined
    && pendingForeshadowRecoveries(cachedRefine, outlineForRefine()).length > 0;
  const refinedForeshadows = await context.runStage("refine_recoveries", {}, async () => {
    // 起点取「已提交的细化结果」（restart 重进时保留已完成轮次的成果），没有则取原确认产物
    let refined = cachedRefine ?? submission.newForeshadows;
    const refineRound = context.store.listChildren(context.id)
      .filter((child) => child.parentStage === "refine_recoveries" && child.kind === "refine-recoveries")
      .length;
    for (let round = refineRound; ; round += 1) {
      const fullOutline = fullOutlineContext(outlineStore.listOutlineNodes(novelId, { currentOnly: true }));
      const pendingBefore = pendingForeshadowRecoveries(refined, fullOutline).length;
      if (pendingBefore === 0) break;
      // 原确认产物保留不动；每轮细化一个子实例，恢复不重复询问已完成轮次
      refined = await context.runChild(
        { callKey: `round-${round}`, kind: "refine-recoveries" },
        (child) => child.runStage("choose_chapters", {}, () => refineForeshadowRecoveries(
          {
            novelTitle: planning.novelName ?? "未命名小说",
            logline: planning.novelDescription ?? "",
            partName: planning.partName,
            partSummary: planning.partSummary ?? "",
            actName: planning.actName,
            actSummary: planning.actSummary,
            keyPlotPoints: planning.keyPlotPoints,
            fullOutline,
          },
          { ...submission, newForeshadows: refined },
          channel,
        )),
      );
      assertCurrentAct();
      // 护栏：每轮必须真正减少待细化条目，否则说明细化结果未覆盖目标（例如章节清单失真），
      // 继续循环只会无限重复——直接报可读错误交用户处理，不静默卡死
      const pendingAfter = pendingForeshadowRecoveries(refined, fullOutline).length;
      if (pendingAfter >= pendingBefore) {
        throw new Error(
          `伏笔回收细化第 ${round + 1} 轮未减少待细化条目（${pendingBefore} → ${pendingAfter}），已停止以免无限循环`,
        );
      }
    }
    return refined;
  }, undefined, { restart: restartRefine });

  // 8. foreshadows：新伏笔带登场章与幕入库、既有未绑伏笔按指令绑定
  // 伏笔入库（整组确定性写）与阶段推进同事务：任一条抛错整组回滚，
  // 恢复后重新执行一次，不会产生半批写入
  checkChapters();
  if (refinedForeshadows.length !== submission.newForeshadows.length || refinedForeshadows.some((f, i) =>
    JSON.stringify(f.characterRefs) !== JSON.stringify(submission.newForeshadows[i]?.characterRefs))) {
    throw new Error("伏笔细化检查点与已确认的角色引用不一致，无法恢复");
  }
  await context.runStage("foreshadows", {},
    () => {
      const { newForeshadows, foreshadowBindings, foreshadowRecoverBindings } = submission;
      if (refinedForeshadows.length > 0 || foreshadowBindings.length > 0 || foreshadowRecoverBindings.length > 0) {
        channel.notify(
          `\n✨ 本幕伏笔处理中：新增 ${refinedForeshadows.length} 处、绑定 ${foreshadowBindings.length} 处、回收绑定 ${foreshadowRecoverBindings.length} 处…`,
        );
      }
      void newForeshadows;
      return { pending: refinedForeshadows.length + foreshadowBindings.length + foreshadowRecoverBindings.length };
    },
    () => {
      const { newForeshadows, foreshadowBindings, foreshadowRecoverBindings } = submission;
      if (refinedForeshadows.length === 0 && foreshadowBindings.length === 0 && foreshadowRecoverBindings.length === 0) {
        return;
      }
      // 全书当前版本章节点（含本次规划）——回收/登场顺序校验的全局章序依据
      checkChapters();
      const allOutlineNodes = outlineStore.listOutlineNodes(novelId, { currentOnly: true });
      const allChapterNodes = allOutlineNodes
        .map((n) => ({ id: n.id, parentId: n.node.parentId, type: n.node.type, sort: n.node.sort }));
      const { created, skipped, bound, recoverBound } = plantChapterForeshadows({
        novelId,
        actNodeId: planning.actId,
        newForeshadows: refinedForeshadows,
        bindings: foreshadowBindings,
        recoverBindings: foreshadowRecoverBindings,
        recoverable: recoverableForeshadows,
        resolve: resolver(characterStore, novelId, context.id),
        chapterNodes,
        allChapterNodes,
        allOutlineNodes,
        unbound: unboundForeshadows,
        channel,
        foreshadowStore,
      });
      channel.notify(
        `✨ 本次规划伏笔入库 ${created} 处、绑定 ${bound} 处、回收绑定 ${recoverBound} 处${skipped > 0 ? `（${skipped} 处未匹配跳过）` : ""}`,
      );
      void newForeshadows;
    });

  return {
    novelId,
    actNodeId: planning.actId,
    actName: planning.actName,
    chapterCount: chapterNodes.length,
  };
}
