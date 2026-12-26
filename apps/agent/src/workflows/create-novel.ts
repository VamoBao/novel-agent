import { planningRevision } from "./planning-revision";
import { checkProposal, resolver } from "./identity";
import { generateObject } from "ai";
import { model } from "../providers/agent-model";
import type { UiChannel } from "../ui/channel";
import {
  NARRATIVE_POVS, NOVEL_GENRES, audienceSuggestionSchema, coreConflictSchema, samePlot, viewSchema,
  type AudienceSuggestion, type Character, type PlotDirection, type Stage, type View,
} from "@novel/shared";
import type { NovelParams, NovelState, NovelStateStore } from "../state/types";
import { generateNovelId } from "../state/id";
import { memoryNovelStateStore } from "../state/memory-store";
import { DuplicateCharacterNameError, getDefaultCharacterStore, type CharacterStore } from "../state/character-store";
import { getDefaultWorldviewStore, type WorldviewStore } from "../state/worldview-store";
import { getDefaultNovelStore, type NovelStore } from "../state/novel-store";
import { getDefaultOutlineStore, type OutlineStore } from "../state/outline-store";
import { getDefaultForeshadowStore, type ForeshadowStore } from "../state/foreshadow-store";
import { getDefaultLocationStore, type LocationStore } from "../state/location-store";
import { PlotDirectionStore } from "../state/plot-direction-store";
import { WorkflowInstanceStore } from "../state/workflow-instance-store";
import { collectWorldview } from "./agents/worldview-agent";
import { runAgentActivity } from "../agents/activity";
import { currentAbortSignal } from "../agents/cancellation";
import { confirmReplacementName, createCharacter } from "./agents/character-agent";
import { LOOP_CALL_KEY } from "./agents/loop-runner";
import { createOutline, type OutlineSubmission } from "./agents/outline-agent";
import { runPlotDirectionChild, type PlotDirectionDelivery } from "./agents/plot-direction-agent";
import { autoCreateCharacters } from "./agents/auto-character-agent";
import { plantOutlineForeshadows } from "./foreshadow-intake";
import { filterNewLocations, plantNewLocations } from "./location-intake";
import { SessionCancellation } from "../agents/cancellation";
import { runWorkflow } from "../agents/workflow-runner";
import type { WorkflowContext } from "../agents/workflow-context";
import type { WorkflowRunNotice } from "../agents/workflow-runner";

export interface CreateNovelOptions {
  /** 交互通道（终端 / 协议 / 测试替身），业务交互的唯一出口 */
  channel: UiChannel;
  /** 已有创作 ID（历史调用兼容；恢复时以运行行为准） */
  id?: string;
  store?: NovelStateStore;
  /** 角色持久化 store；缺省用默认 SQLite store（data/novel.db） */
  characterStore?: CharacterStore;
  /** 世界观持久化 store；缺省用默认 SQLite store（data/novel.db） */
  worldviewStore?: WorldviewStore;
  /** 小说信息持久化 store；缺省用默认 SQLite store（data/novel.db） */
  novelStore?: NovelStore;
  /** 大纲树持久化 store；缺省用默认 SQLite store（data/novel.db） */
  outlineStore?: OutlineStore;
  /** 伏笔持久化 store；缺省用默认 SQLite store（data/novel.db） */
  foreshadowStore?: ForeshadowStore;
  /** 地点持久化 store；缺省用默认 SQLite store（data/novel.db） */
  locationStore?: LocationStore;
  /** 剧情走向持久化 store；缺省用默认 SQLite store（data/novel.db） */
  plotDirectionStore?: PlotDirectionStore;
  /** 运行实例 store；缺省用默认连接（测试可替换） */
  instanceStore?: WorkflowInstanceStore;
  /** 恢复指定根运行 ID（客户端恢复卡片 / headless resume） */
  resumeRunId?: string;
  /** 根实例就绪回调（客户端记录恢复标识） */
  onRun?: WorkflowRunNotice;
  /** 外部取消信号（宿主 stop / SIGTERM） */
  cancellation?: SessionCancellation;
}

/**
 * 小说创作主工作流：生成 ID → 收集创作参数 → 生成大纲 → 收尾入库。
 *
 * 分层恢复（v26）：整个流程是一个 `create` 根实例，创作条件确认前仅保存会话草稿。
 * 世界观、逐位角色、大纲各作为子实例挂到对应阶段——子节点完成即交付结果，
 * 父级恢复时直接消费，不重新执行。确定性入库走 runStageTx：
 * 副作用与阶段推进同事务，中途失败整块回滚。
 */
export async function createNovel(options: CreateNovelOptions): Promise<NovelState> {
  const channel = options.channel;
  const stateStore = options.store ?? memoryNovelStateStore;
  const characterStore = options.characterStore ?? getDefaultCharacterStore();
  const worldviewStore = options.worldviewStore ?? getDefaultWorldviewStore();
  const novelStore = options.novelStore ?? getDefaultNovelStore();
  const outlineStore = options.outlineStore ?? getDefaultOutlineStore();
  const foreshadowStore = options.foreshadowStore ?? getDefaultForeshadowStore();
  const locationStore = options.locationStore ?? getDefaultLocationStore();
  const plotDirectionStore = options.plotDirectionStore ?? new PlotDirectionStore(novelStore.database);
  const instanceStore = options.instanceStore ?? new WorkflowInstanceStore(novelStore.database);

  // 恢复时小说 ID 由运行行给出；新发起时生成。
  // options.id 给出时沿用该小说的未完成/已完成根：同一创作 ID 不重复建档。
  const resumeRun = options.resumeRunId
    ? instanceStore.get(options.resumeRunId)
    : options.id
      ? instanceStore.findPendingRoot("create", options.id, null)
        ?? instanceStore.findLatestRoot("create", options.id, null)
      : undefined;
  if (options.resumeRunId && !resumeRun) throw new Error("需要恢复的工作流不存在");
  if (resumeRun && options.id && resumeRun.novelId !== options.id) {
    throw new Error("恢复记录与小说不匹配");
  }
  const id = resumeRun?.novelId ?? options.id ?? generateNovelId();
  // 复用已有根（同创作 ID 重入）：只按 runId 恢复，不新建第二行
  const resumeRunId = options.resumeRunId ?? resumeRun?.id;

  channel.notify("📖 novel-agent —— 小说创作向导");
  channel.notify(`本次创作 ID：${id}`);
  channel.notify("（该 ID 是后续 state 存档的唯一标识，请妥善保存）\n");

  // novels 行是运行实例的外键目标，必须在第一条提问前建立
  if (!novelStore.getNovel(id)) novelStore.createNovel({ id });

  const existing = await stateStore.get(id);

  const run = await runWorkflow(
    {
      store: instanceStore,
      novelId: id,
      kind: "create",
      channel,
      ...(resumeRunId === undefined
        ? {}
        : { resumeRunId, resumeCompleted: true }),
      ...(options.onRun === undefined ? {} : { onRun: options.onRun }),
      ...(options.cancellation === undefined ? {} : { cancellation: options.cancellation }),
    },
    (context) => runCreate(context, {
      id, channel, stateStore, characterStore, worldviewStore, novelStore,
      outlineStore, foreshadowStore, locationStore, plotDirectionStore, existing,
      resuming: resumeRunId !== undefined,
    }),
  );
  return run.result;
}

interface CreateStageOptions {
  id: string;
  channel: UiChannel;
  stateStore: NovelStateStore;
  characterStore: CharacterStore;
  worldviewStore: WorldviewStore;
  novelStore: NovelStore;
  outlineStore: OutlineStore;
  foreshadowStore: ForeshadowStore;
  locationStore: LocationStore;
  plotDirectionStore: PlotDirectionStore;
  existing: NovelState | undefined;
  resuming: boolean;
}

/** 只读本次运行的已提交结果，子实例尚未交付时也能读到已提交的入库阶段。 */
function savedCreationViews(context: WorkflowContext, options: CreateStageOptions): Map<Stage, View[]> {
  const views = new Map<Stage, View[]>();
  const add = (stage: Stage, candidate: unknown): void => {
    const parsed = viewSchema.safeParse(candidate);
    if (parsed.success) views.set(stage, [...(views.get(stage) ?? []), parsed.data]);
  };
  const draft = context.stageResult<NovelBasicsDraft | string[]>("audience");
  if (draft && !Array.isArray(draft) && context.stageResult("confirm_basics") === true) {
    const { genre, narrativePov, audience, supplement } = draft;
    add("type", { kind: "novel-basics", genre, narrativePov, audience, supplement });
  } else if (Array.isArray(draft)) {
    const novel = options.novelStore.getNovel(options.id);
    if (novel?.genre && novel.narrativePov) {
      add("type", { kind: "novel-basics", genre: novel.genre, narrativePov: novel.narrativePov, audience: novel.audience ?? [], supplement: "" });
    } else if (novel?.genre) {
      add("type", { kind: "field-summary", label: "小说类型", summary: novel.genre });
      if (novel.audience?.length) {
        add("type", { kind: "field-summary", label: "目标受众", summary: novel.audience.join("、") });
      }
    }
  }

  const children = context.store.listChildren(context.id)
    .map(child => ({ ...child, result: child.result as Record<string, unknown> | undefined }));
  const worldview = context.stageResult("worldview") ?? children.find(child => child.kind === "worldview")?.result?.persist;
  add("worldview", { kind: "worldview", worldview });

  const characters = context.stageResult<Character[]>("character");
  if (characters) {
    for (const character of characters) add("character", { kind: "character-card", character });
  } else {
    const slots = children.filter(child => child.kind === "character" && child.parentStage === "character")
      .sort((a, b) => (a.callKey ?? "").localeCompare(b.callKey ?? "", undefined, { numeric: true }));
    for (const slot of slots) {
      const saved = (slot.result?.persist ?? slot.result?.delivery) as { character: Character } | Character | undefined;
      if (saved) add("character", { kind: "character-card", character: "character" in saved ? saved.character : saved });
    }
  }

  add("conflict", { kind: "conflict", conflict: context.stageResult("conflict") });
  const plot = children.find(child => child.kind === "plot-direction");
  const delivery = context.stageResult<PlotDirectionDelivery>("plot_direction");
  if (plot?.result?.persist || (delivery && !delivery.skipped)) {
    add("plot-direction", { kind: "plot-direction", direction: options.plotDirectionStore.get(options.id, 1)?.direction });
  }
  const outline = children.find(child => child.kind === "outline");
  const tree = outline?.result?.save_tree as { id: string }[] | undefined;
  const proposal = outline?.result?.propose as OutlineSubmission | undefined;
  if (proposal && tree?.length && tree.every(({ id }) => {
    const row = options.outlineStore.getOutlineNode(id);
    return row?.novelId === options.id && row.node.isCurrentVersion;
  })) {
    add("outline", { kind: "outline", detail: "full", outline: planningRevision(proposal, options.characterStore, context.id).current.outline });
  }
  return views;
}

/** 主流程推进；每段都能从自身入口重跑。 */
async function runCreate(context: WorkflowContext, options: CreateStageOptions): Promise<NovelState> {
  const {
    id, channel, stateStore, characterStore, worldviewStore, novelStore,
    outlineStore, foreshadowStore, locationStore, plotDirectionStore, existing,
  } = options;
  const savedViews = options.resuming ? savedCreationViews(context, options) : undefined;
  const stage = (name: Stage) => channel.stage(name, savedViews?.get(name));

  // 内存 state 进程重启后必然缺失：进入任何阶段前先按运行行重建
  // （status 由后续阶段推进；命名结果以 novels 行为准）
  if (!await stateStore.get(id)) {
    const createdAt = existing?.createdAt ?? new Date().toISOString();
    await stateStore.create({ id, status: "initializing", createdAt, updatedAt: createdAt });
  }

  // 1. 小说命名（可选，必须先于任何外键写入）
  const named = await context.runStage("name", {}, async () => {
    if (!novelStore.getNovel(id)?.name) {
      channel.notify("\n📝 小说命名（可选）");
      const input = await channel.askText(
        "请输入小说名称（未想好直接回车跳过，后续将以大纲标题命名）> ",
        { optional: true },
      );
      return { novelName: input.length > 0 ? input : null };
    }
    // 已命名：沿用已提交结果，不重复提问
    return { novelName: novelStore.getNovel(id)?.name ?? null };
  }, (value) => {
    if (value.novelName) novelStore.updateNovel(id, { name: value.novelName });
  });
  channel.notify("✅ 新小说已初始化\n");
  const novelName = named.novelName ?? undefined;

  // 类型、视角与受众连续收集，统一确认后写入 novels。
  stage("type");
  await collectNovelBasics(context, { id, channel, novelStore });

  // 5. 世界观（独立 ReAct 子实例）
  stage("worldview");
  channel.notify("\n【2/5】世界观设定");
  // 初始描述、多轮收集、确认与入库都在 worldview 子实例内：描述作为 description 阶段产物提交，
  // 恢复时复用已提交的描述（不重复重问）；submit_worldview 携带视图请作者确认，拒绝时经
  // revise_worldview 按反馈逐字段修订；确认成功后由 persist 阶段与入库同事务收尾
  const worldview = await context.runStage("worldview", {}, () =>
    context.runChild(
      { callKey: "worldview", kind: "worldview" },
      async (child) => {
        const initialDescription = await child.runStage("description", {}, () =>
          channel.askText("请描述你的世界观构想（一段文字即可，不清楚的地方 AI 会追问）> "));
        channel.notify("\n🌍 世界观 Agent 启动，将与你多轮确认世界观…");
        const collected = await child.runStage("collect", {}, () =>
          collectWorldview(initialDescription, channel));
        return child.runStageTx("persist", {}, () => {
          worldviewStore.saveWorldview(id, collected);
          return collected;
        });
      },
    ));
  channel.notify("🌍 世界观已入库");

  // 6. 角色设定（每位角色一个子实例，逐字段确认，至少一名主角）
  stage("character");
  channel.notify("\n【3/5】角色设定");
  // 先进入 character 阶段：角色子节点按「父当前阶段」定位调用位置，
  // 阶段指针不推进会让所有角色挂到上一阶段下（恢复时找不到）。
  // 该阶段产物是角色名单，恢复时直接复用，不再逐个询问。
  await context.runStage("character",
    {},
    () => runCharacterStage(context, { id, channel, characterStore }));

  // 7. 核心冲突（自由文本 → schema 归一化）
  stage("conflict");
  channel.notify("\n【4/5】核心冲突");
  await context.runStage("conflict", {}, async () => {
    let prompt = "请描述核心冲突（由来 / 对角色的影响 / 理想的解决结果，写个大概即可）> ";
    const genre = novelStore.getNovel(id)?.genre ?? "未设置";
    for (;;) {
      const description = await channel.askText(prompt);
      const conflict = await runAgentActivity(
        { channel, name: "核心冲突整理", input: description },
        async () => (await generateObject({
          model,
          abortSignal: currentAbortSignal(),
          schema: coreConflictSchema,
          prompt: `小说类型：${genre}。用户对核心冲突的描述：\n${description}\n\n请整理为结构化核心冲突，三项均需基于用户描述提炼，可合理细化但不得虚构冲突主轴。`,
        })).object,
      );
      if (await channel.askConfirm("确认核心冲突？", { view: { kind: "conflict", conflict } })) return conflict;
      prompt = "请重新描述核心冲突，包含你想保留和修改的内容 > ";
    }
  }, (value) => { novelStore.updateNovel(id, { coreConflict: value }); });

  // 8. 剧情走向（核心冲突之后、大纲之前；独立可恢复子实例）。
  // 旧会话分流：已有大纲子实例或大纲阶段结果的根沿原路径继续，不强制补录；
  // 其余未完成根按新规则进入剧情步骤（不能只看根当前 stage，缓存重放会移动指针）。
  stage("plot-direction");
  const plotDirection = await ensurePlotDirection(context, {
    id, channel, novelStore, worldviewStore, plotDirectionStore,
  });
  const hasPlotDirection = plotDirection !== undefined;

  // 9. 大纲：根在 outline 阶段内挂大纲子实例（阶段指针与实际执行位置一致，
  // 恢复列表展示的阶段即真实位置）
  stage("outline");
  // 恢复时可能已在书库编辑过小说信息，以库内现值为准。
  const saved = novelStore.getNovel(id);
  if (!saved) throw new Error(`小说不存在：${id}`);
  const { genre, narrativePov, audience, coreConflict } = saved;
  // 包含确认期间从书库手动新增的角色，与大纲工具 list_characters 同源。
  const characters = characterStore.listCharacters(id).map(row => row.character);
  const params: NovelParams = {
    genre, narrativePov, audience, coreConflict, worldview, characters,
    ...(hasPlotDirection ? { plotDirection } : {}),
  };
  await stateStore.update(id, { status: "gathering", params });

  return context.runStage("outline", {}, () =>
    finishOutlineStage(context, {
      id, channel, stateStore, characterStore, worldviewStore, novelStore,
      outlineStore, foreshadowStore, locationStore, params, novelName, plotDirectionStore,
      hasSavedOutlinePreview: savedViews?.has("outline") ?? false,
    }));
}

type NovelBasicsDraft = Omit<Extract<View, { kind: "novel-basics" }>, "kind"> & {
  audienceOptions: AudienceSuggestion["options"];
};
async function collectNovelBasics(
  context: WorkflowContext,
  { id, channel, novelStore }: Pick<CreateStageOptions, "id" | "channel" | "novelStore">,
): Promise<void> {
  const selectGenre = () => channel.askSelect("选择小说类型", NOVEL_GENRES, { allowCustom: true });
  const selectPov = () => channel.askSelect("选择叙事视角（正文的叙述人称与信息范围）", NARRATIVE_POVS, { allowCustom: true });
  const inputSupplement = () => channel.askText("补充说明（留空表示无）> ", { optional: true });
  const collectAudience = async (genre: string) => {
    const { options: audienceOptions } = await runAgentActivity(
      { channel, name: "受众分析", input: `小说类型：${genre}` },
      async () => (await generateObject({
        model, schema: audienceSuggestionSchema, abortSignal: currentAbortSignal(),
        prompt: `小说类型：${genre}。请列出该类型小说常见且典型的目标受众群体（5-8 个），每个附一句话阅读偏好说明。`,
      })).object,
    );
    return { audienceOptions, audience: await selectAudience(channel, audienceOptions) };
  };

  channel.notify("\n【1/4】创作条件");
  const genre = await context.runStage("type", {}, selectGenre);
  const narrativePov = await context.runStage("pov", {}, selectPov);
  let draft = await context.runStage<NovelBasicsDraft | string[]>("audience", {}, async () => ({
    genre, narrativePov, ...await collectAudience(genre), supplement: await inputSupplement(),
  }));
  // 旧版数组代表三项已逐项入库，恢复时继续后续阶段。
  if (Array.isArray(draft)) return;

  for (;;) {
    const { genre, narrativePov, audience, supplement } = draft;
    const basics = { genre, narrativePov, audience: supplement ? [...audience, supplement] : audience };
    const accepted = await context.runStage(
      "confirm_basics", {},
      () => channel.askConfirm("确认小说的创作条件？", {
        view: { kind: "novel-basics", genre, narrativePov, audience, supplement },
      }),
      (accepted) => { if (accepted) novelStore.updateNovel(id, basics); },
      { restart: context.stageResult("confirm_basics") === false },
    );
    if (accepted) return;
    const field = await channel.askSelect("要修改哪一项？", ["小说类型", "叙事视角", "目标受众", "补充说明", "返回确认"]);
    const previous: NovelBasicsDraft = draft;
    draft = await context.runStage("audience", {}, async () => {
      switch (field) {
        case "小说类型": {
          const genre = await selectGenre();
          return genre === previous.genre ? previous : { ...previous, genre, ...await collectAudience(genre) };
        }
        case "叙事视角":
          return { ...previous, narrativePov: await selectPov() };
        case "目标受众":
          return { ...previous, audience: await selectAudience(channel, previous.audienceOptions) };
        case "补充说明":
          return { ...previous, supplement: await inputSupplement() };
        default:
          return previous;
      }
    }, undefined, { restart: true });
  }
}

async function selectAudience(channel: UiChannel, options: AudienceSuggestion["options"]): Promise<string[]> {
  const choices = new Map(options.map(({ label, description }) => [`${label}——${description}`, label]));
  const selected = await channel.askMultiSelect("请选择目标受众（可多选）", [...choices.keys()]);
  return [...new Set(selected.map((choice) => choices.get(choice) ?? choice))];
}

/** 角色阶段：逐位角色一个子实例；恢复时按已完成子节点重建名单。 */
async function runCharacterStage(
  context: WorkflowContext,
  options: { id: string; channel: UiChannel; characterStore: CharacterStore },
): Promise<Character[]> {
  const { id, channel, characterStore } = options;
  // 已完成角色取自已提交的子节点（交付值在 delivery 键；恢复不重复询问已确认的卡）。
  // 交付值是 { character, id }：入库与阶段结果同事务，完成即代表角色已在库中。
  const children = context.store
    .listChildren(context.id)
    .filter((child) => child.parentStage === "character" && child.kind === "character")
    .sort((a, b) => (a.callKey ?? "").localeCompare(b.callKey ?? ""));
  const deliveryOf = (child: (typeof children)[number]): { character: Character; id: string } | undefined => {
    const delivery = (child.result as { delivery?: { character?: Character; id?: string } | Character }).delivery;
    if (delivery === undefined) return undefined;
    return "character" in delivery
      ? (delivery as { character: Character; id: string })
      : { character: delivery as Character, id: "" };
  };
  const characters: Character[] = children
    .filter((child) => child.status === "complete")
    .map((child) => deliveryOf(child)!.character);
  // 整卡已接纳、build_card 已提交或 persist 已提交但尚未交付，均按原槽位续跑。
  const resumableSlot = children.find((child) => {
    if (child.status !== "pending") return false;
    const stages = (child.result ?? {}) as Record<string, unknown>;
    if (stages.build_card !== undefined) return true;
    const loop = context.store.findChild(child.id, "build_card", LOOP_CALL_KEY);
    return (loop?.result as { __accepted?: Character } | undefined)?.__accepted !== undefined;
  });

  /** 补走已确认角色的入库（不重新询问卡内容）。 */
  const ensurePersisted = async (
    callKey: string,
    description: string | null,
  ): Promise<Character> => {
    const record = await context.runChild(
      { callKey, kind: "character" },
      async (child) => {
        const isTaken = (name: string) => characterStore.hasCharacterName(id, name);
        let character = await child.runStage("build_card", {}, () =>
          createCharacter(description ?? "", characters, channel, isTaken));
        for (;;) {
          try {
            // 仅由本槽位的事务结果保证幂等。新卡不能借用同名旧卡的 ID。
            return child.runStageTx("persist", {}, () => {
              const saved = characterStore.addCharacter(id, character);
              return { character: saved.character, id: saved.id };
            });
          } catch (error) {
            if (!(error instanceof DuplicateCharacterNameError)) throw error;
            // 确认后姓名被占用。离开写事务再提问，保留其余已确认字段。
            character = await child.runStage("build_card", {}, () =>
              confirmReplacementName(character, isTaken, channel), undefined, { restart: true });
          }
        }
      },
    );
    characters.push(record.character);
    channel.notify(
      `\n✅ 角色已确认并入库：${record.character.basicInfo.name}（${record.character.core.narrativeRole}）`,
    );
    return record.character;
  };

  // 先交付已确认的槽位，再询问下一位角色。
  if (resumableSlot) {
    await ensurePersisted(resumableSlot.callKey ?? "c0", null);
  }

  for (;;) {
    const hasProtagonist = characters.some((c) => c.core.narrativeRole.includes("主角"));
    const index = characters.length;
    let description: string | null;
    if (characters.length === 0) {
      description = await channel.askText(
        "请描述首个角色（建议从主角开始，自由文本；缺少的必填属性 AI 会逐项追问确认）> ",
      );
    } else if (!hasProtagonist) {
      channel.notify("⚠️ 尚无叙事定位为「主角」的角色，须继续添加。");
      description = await channel.askText("请描述下一个角色（自由文本）> ");
    } else {
      const line = await channel.askText(
        "请描述下一个角色（主角/配角/反派均可，直接回车结束角色创建）> ",
        { optional: true },
      );
      description = line.length === 0 ? null : line;
    }
    if (description === null) break;

    channel.notify("\n🧙 角色 Agent 启动（逐字段确认角色卡）…");
    await ensurePersisted(`c${index}`, description);
  }
  return characters;
}

/**
 * 剧情走向阶段：新根进入独立子实例；旧根（已有大纲子实例或大纲结果且从未
 * 创建剧情子实例）沿原路径继续，不强制补录。阶段结果与正式记录必须一致：
 * 明确跳过时使用空来源。已确认的交付凭据必须对应正式记录。
 */
async function ensurePlotDirection(
  context: WorkflowContext,
  options: {
    id: string;
    channel: UiChannel;
    novelStore: NovelStore;
    worldviewStore: WorldviewStore;
    plotDirectionStore: PlotDirectionStore;
  },
): Promise<PlotDirection | undefined> {
  let delivery = context.stageResult<PlotDirectionDelivery>("plot_direction");
  if (!delivery) {
    const children = context.store.listChildren(context.id);
    const hasPlotChild = children.some((child) => child.kind === "plot-direction");
    const legacy = !hasPlotChild
      && (children.some((child) => child.kind === "outline")
        || context.stageResult("outline") !== undefined);
    if (legacy) return options.plotDirectionStore.get(options.id)?.direction;

    options.channel.notify("\n【5/5】剧情走向");
    delivery = await context.runStage("plot_direction", {}, () =>
      context.runChild(
        { callKey: "plot-direction", kind: "plot-direction" },
        (child) => runPlotDirectionChild(child, {
          channel: options.channel,
          novelId: options.id,
          novelStore: options.novelStore,
          worldviewStore: options.worldviewStore,
          plotDirectionStore: options.plotDirectionStore,
        }),
      ));
  }
  if (delivery.skipped === true) {
    options.channel.notify("剧情走向已跳过");
    return undefined;
  }
  const stored = options.plotDirectionStore.get(options.id);
  if (!stored) {
    throw new Error("数据不一致：已有剧情走向阶段交付凭据，但缺少正式记录");
  }
  return stored.direction;
}

/** 大纲阶段：数量 → 大纲子实例（提案、建树、地点、角色、伏笔）→ 收尾 state。 */
async function finishOutlineStage(
  context: WorkflowContext,
  options: Omit<CreateStageOptions, "existing" | "resuming"> & {
    params: NovelParams;
    novelName: string | undefined;
    hasSavedOutlinePreview: boolean;
  },
): Promise<NovelState> {
  const {
    id, channel, stateStore, characterStore, novelStore,
    outlineStore, foreshadowStore, locationStore, params, novelName,
  } = options;
  const worldview = params.worldview;
  const plots = options.plotDirectionStore;

  channel.notify("\n🛠 大纲 Agent 启动…");
  const submission = await context.runChild(
    { callKey: "outline", kind: "outline" },
    async (child) => {
      const outlineSize = await child.runStage("size", {},
        async () => {
          const actCount = await channel.askInt("请输入整本剧情拆分的幕数", {
            min: 3, max: 20, default: 5,
          });
          const partCount = await channel.askInt(`这 ${actCount} 幕拆分为几部`, {
            min: 1, max: actCount, default: 1,
          });
          const plot = params.plotDirection ? plots.get(id) : null;
          if (params.plotDirection && !plot) throw new Error("剧情走向正式记录缺失");
          return { actCount, partCount, plot };
        });

      // 旧 size 没有快照。v33 已交付剧情时首次大纲只能使用首版。
      const snapshot = outlineSize.plot === undefined ? plots.get(id, 1) : outlineSize.plot;
      const plot = snapshot && plots.get(id, snapshot.version);
      if (snapshot && (!plot || !samePlot(plot.direction, snapshot.direction))) {
        throw new Error("首次大纲引用的剧情版本缺失或已损坏");
      }
      const promptParams = { ...params };
      if (plot) {
        promptParams.plotDirection = plot.direction;
        channel.notify(`本次大纲采用剧情走向第 ${plot.version} 版。`);
      } else delete promptParams.plotDirection;
      const accepted = await child.runStage("propose", {}, () => createOutline(
        promptParams,
        {
          novelTitle: novelName,
          actCount: outlineSize.actCount,
          partCount: outlineSize.partCount,
          novelId: id,
          characterStore,
          locationStore,
        },
        channel,
      ));
      checkProposal(accepted, characterStore, id);
      const revision = planningRevision(accepted, characterStore, context.id);
      const proposal = revision.current;
      if (!options.hasSavedOutlinePreview) channel.present({ kind: "outline", detail: "full", outline: proposal.outline });

      // 首次建树、novels 回填与「记录节点 ID」同一事务：先核对当前树为空，再一次提交——
      // 任一步失败整棵树回滚，恢复不会撞上「已有大纲」
      const treeNodes = child.runStageTx("save_tree", {}, () => {
        if (outlineStore.listOutlineNodes(id, { currentOnly: true }).length > 0) {
          throw new Error("大纲版本已变更，无法将新建任务写入已有大纲");
        }
        const nodes = outlineStore.saveOutlineTree(id, proposal.outline.parts);
        plots.bind(id, nodes[0]!.node.version, plot
          ? { origin: "generated", plotVersion: plot.version }
          : { origin: "none", plotVersion: null });
        // 回填 novels：未命名时以大纲标题命名，description = logline，theme 一并入库
        characterStore.saveOutlineAliases(id, nodes[0]!.node.version, proposal.aliases ?? []);
        novelStore.updateNovel(id, {
          ...(novelName ? {} : { name: proposal.outline.title }),
          description: proposal.outline.logline,
          theme: proposal.outline.theme ?? null,
        });
        return nodes.map((n) => ({ id: n.id, type: n.node.type, name: n.node.name }));
      });
      const source = plots.source(id, 1);
      if (source.origin === "generated" && source.plotVersion !== plot?.version) {
        throw new Error("首次大纲与剧情版本记录不一致");
      }
      channel.notify(
        `🗂 大纲树已入库（含梗概与关键情节点）：${treeNodes.filter((n) => n.type === "part").length} 部 / ${treeNodes.filter((n) => n.type === "act").length} 幕`,
      );

      const assertCurrentTree = (): void => {
        if (!treeNodes.length || treeNodes.some((n) => {
          const row = outlineStore.getOutlineNode(n.id);
          return row?.novelId !== id || row.node.type !== n.type || !row.node.isCurrentVersion;
        })) {
          throw new Error("大纲版本已变更，无法继续旧版本的新建任务");
        }
      };
      assertCurrentTree();

      // 大纲新增地点确定性入库（置于角色自动入库之前）。
      // 一组确定性写与阶段推进同事务：中途失败整组回滚，恢复后重新入库不产生半批
      child.runStageTx("locations", {}, () => {
        assertCurrentTree();
        const existingLocations = locationStore.listLocations(id).map((l) => l.location);
        const pendingLocations = filterNewLocations(proposal.newLocations, existingLocations);
        if (pendingLocations.length > 0) {
          channel.notify(`\n✨ 大纲引入了 ${pendingLocations.length} 个新地点，正在入库…`);
          plantNewLocations({ novelId: id, newLocations: pendingLocations, channel, locationStore });
          channel.notify(
            `✨ 本次大纲新增 ${pendingLocations.length} 个地点已自动入库：${pendingLocations.map((l) => l.name).join("、")}`,
          );
        }
        return pendingLocations.length;
      });

      await child.runStage("auto_characters", {}, async () => {
        const existingCharacters = characterStore.listCharacters(id).map((c) => c.character);
        if (proposal.newCharacters.length > 0) {
          const created = await autoCreateCharacters({
            novelId: id,
            worldview,
            source: "大纲",
            get outline() { return proposal.outline; },
            get newCharacters() { return proposal.newCharacters; },
            previewRename: (tempId, name) => revision.preview({
              novelId: id, novelStore, outlineStore, nodes: treeNodes,
            }, tempId, name),
            rootId: context.id, guard: assertCurrentTree,
            existingCharacters: existingCharacters,
            channel,
            characterStore,
          });
          return created.length;
        }
        return 0;
      });

      assertCurrentTree();
      // 整组伏笔入库与阶段推进同事务：中途失败整组回滚，恢复后不重复入库
      child.runStageTx("foreshadows", {}, () => {
        assertCurrentTree();
        if (proposal.newForeshadows.length > 0) {
          channel.notify(`\n✨ 大纲安排了 ${proposal.newForeshadows.length} 处伏笔，正在入库…`);
          const actNodes = treeNodes
            .filter((n) => n.type === "act")
            .map((n) => ({ id: n.id, name: n.name }));
          const { created, skipped } = plantOutlineForeshadows({
            novelId: id,
            newForeshadows: proposal.newForeshadows,
            resolve: resolver(characterStore, id, context.id),
            actNodes,
            channel,
            foreshadowStore,
          });
          channel.notify(
            `✨ 本次大纲伏笔已入库 ${created} 处${skipped > 0 ? `（${skipped} 处因幕名未匹配跳过）` : ""}`,
          );
        }
        return proposal.newForeshadows.length;
      });

      return { outline: proposal.outline };
    },
  );

  const finalState = await stateStore.update(id, { status: "outlined", outline: submission.outline });
  const finalName = novelName ?? submission.outline.title;
  channel.notify(`\n✅ 小说《${finalName}》初始化完成！创作 ID：${id}`);
  channel.notify("📑 章节规划不自动进行——请在书库中打开小说，从幕节点「规划本幕章节」逐幕发起");
  return finalState;
}
