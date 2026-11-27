import { generateObject } from "ai";
import { model } from "../providers/agent-model";
import type { UiChannel } from "../ui/channel";
import { audienceSuggestionSchema, coreConflictSchema, type Character } from "@novel/shared";
import type { NovelParams, NovelState, NovelStateStore } from "../state/types";
import { generateNovelId } from "../state/id";
import { memoryNovelStateStore } from "../state/memory-store";
import { getDefaultCharacterStore, type CharacterStore } from "../state/character-store";
import { getDefaultWorldviewStore, type WorldviewStore } from "../state/worldview-store";
import { getDefaultNovelStore, type NovelStore } from "../state/novel-store";
import { getDefaultOutlineStore, type OutlineStore } from "../state/outline-store";
import { getDefaultForeshadowStore, type ForeshadowStore } from "../state/foreshadow-store";
import { getDefaultLocationStore, type LocationStore } from "../state/location-store";
import { WorkflowInstanceStore } from "../state/workflow-instance-store";
import { collectWorldview } from "./agents/worldview-agent";
import { runAgentActivity } from "../agents/activity";
import { currentAbortSignal } from "../agents/cancellation";
import { createCharacter } from "./agents/character-agent";
import { createOutline } from "./agents/outline-agent";
import { autoCreateCharacters, filterNewCharacters } from "./agents/auto-character-agent";
import { plantOutlineForeshadows } from "./foreshadow-intake";
import { filterNewLocations, plantNewLocations } from "./location-intake";
import { SessionCancellation } from "../agents/cancellation";
import { runWorkflow } from "../agents/workflow-runner";
import type { WorkflowContext } from "../agents/workflow-context";
import type { WorkflowRunNotice } from "../agents/workflow-runner";

/** 常见热门类型（用户也可自定义输入） */
const GENRES = [
  "科幻",
  "悬疑推理",
  "爱情",
  "都市",
  "玄幻",
  "仙侠",
  "武侠",
  "历史",
  "奇幻",
  "恐怖惊悚",
  "青春校园",
  "无限流",
] as const;

/** 常见叙事视角（用户也可自定义输入）：大纲结构、章节规划与正文叙述全程遵循 */
const NARRATIVE_POVS = [
  "第一人称",
  "第三人称限知",
  "第三人称全知",
  "多视角轮换",
] as const;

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
 * 分层恢复（v26）：整个流程是一个 `create` 根实例，八个阶段
 * name / type / pov / audience / worldview / character / conflict / outline。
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
      outlineStore, foreshadowStore, locationStore, existing,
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
  existing: NovelState | undefined;
}

/** 八个阶段的推进主体；每段都能从自身入口重跑。 */
async function runCreate(context: WorkflowContext, options: CreateStageOptions): Promise<NovelState> {
  const {
    id, channel, stateStore, characterStore, worldviewStore, novelStore,
    outlineStore, foreshadowStore, locationStore, existing,
  } = options;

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

  // 2. 类型
  channel.stage("type");
  const genre = await context.runStage("type", {},
    () => channel.askSelect("【1/6】选择小说类型", GENRES, { allowCustom: true }),
    (value) => { novelStore.updateNovel(id, { genre: value }); });

  // 3. 叙事视角（选完即存；大纲 / 章节规划 / 正文全程遵循）
  channel.stage("pov");
  const narrativePov = await context.runStage("pov", {},
    () => channel.askSelect(
      "【2/6】选择叙事视角（正文的叙述人称与信息范围）",
      NARRATIVE_POVS,
      { allowCustom: true },
    ),
    (value) => { novelStore.updateNovel(id, { narrativePov: value }); });

  // 4. 受众（LLM 根据类型推断候选，用户多选 + 可补充）
  channel.stage("audience");
  channel.notify("\n【3/6】目标受众");
  const audience = await context.runStage("audience", {}, async () => {
    channel.notify("正在根据类型推断典型受众群体…");
    const suggestion = await runAgentActivity(
      { channel, name: "受众分析", input: `小说类型：${genre}` },
      async () => (await generateObject({
        model,
        schema: audienceSuggestionSchema,
        // 取消信号透传：宿主停止时打断这次单轮调用，而不是等它跑完
        abortSignal: currentAbortSignal(),
        prompt: `小说类型：${genre}。请列出该类型小说常见且典型的目标受众群体（5-8 个），每个附一句话阅读偏好说明。`,
      })).object,
    );
    const choices = suggestion.options.map((o) => `${o.label}——${o.description}`);
    const chosen = await channel.askMultiSelect("请选择目标受众（可多选）", choices);
    const supplement = await channel.askText("补充说明（可直接回车跳过）> ", { optional: true });
    const labels = chosen.map(
      (display) => suggestion.options[choices.indexOf(display)]?.label ?? display,
    );
    return [...labels, ...(supplement.length > 0 ? [supplement] : [])];
  }, (value) => { novelStore.updateNovel(id, { audience: value }); });

  // 5. 世界观（独立 ReAct 子实例）
  channel.stage("worldview");
  channel.notify("\n【4/6】世界观设定");
  // 初始描述、多轮收集与入库都在 worldview 子实例内：描述作为 description 阶段产物提交，
  // 恢复时复用已提交的描述（不重复重问），收集完成后由 persist 阶段与入库同事务收尾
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
  channel.present({ kind: "worldview", worldview });
  channel.notify("🌍 世界观已入库");
  context.saveCheckpoint({ novelName: novelName ?? null, genre, narrativePov, audience });

  // 6. 角色设定（每位角色一个子实例，逐字段确认，至少一名主角）
  channel.stage("character");
  channel.notify("\n【5/6】角色设定");
  // 先进入 character 阶段：角色子节点按「父当前阶段」定位调用位置，
  // 阶段指针不推进会让所有角色挂到上一阶段下（恢复时找不到）。
  // 该阶段产物是角色名单，恢复时直接复用，不再逐个询问。
  const characters = await context.runStage("character",
    {},
    () => runCharacterStage(context, { id, channel, characterStore }));

  // 7. 核心冲突（自由文本 → schema 归一化）
  channel.stage("conflict");
  channel.notify("\n【6/6】核心冲突");
  const conflict = await context.runStage("conflict", {}, async () => {
    const description = await channel.askText(
      "请描述核心冲突（由来 / 对角色的影响 / 理想的解决结果，写个大概即可）> ",
    );
    channel.notify("正在整理核心冲突…");
    return runAgentActivity(
      { channel, name: "核心冲突整理", input: description },
      async () => (await generateObject({
        model,
        abortSignal: currentAbortSignal(),
        schema: coreConflictSchema,
        prompt: `小说类型：${genre}。用户对核心冲突的描述：\n${description}\n\n请整理为结构化核心冲突，三项均需基于用户描述提炼，可合理细化但不得虚构冲突主轴。`,
      })).object,
    );
  }, (value) => { novelStore.updateNovel(id, { coreConflict: value }); });
  channel.present({ kind: "conflict", conflict });

  // 8. 大纲：根在 outline 阶段内挂大纲子实例（阶段指针与实际执行位置一致，
  // 恢复列表展示的阶段即真实位置）
  channel.stage("outline");
  const params: NovelParams = { genre, narrativePov, audience, worldview, characters, coreConflict: conflict };
  await stateStore.update(id, { status: "gathering", params });

  return context.runStage("outline", {}, () =>
    finishOutlineStage(context, {
      id, channel, stateStore, characterStore, worldviewStore, novelStore,
      outlineStore, foreshadowStore, locationStore, params, novelName,
    }));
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
  // 已确认但入库未提交的槽位（子实例 pending、build_card 产物已在）：并入名单补走 persist，
  // 不再重问该角色的描述与逐字段确认
  const resumableSlot = children.find((child) => {
    if (child.status !== "pending") return false;
    const stages = (child.result ?? {}) as Record<string, unknown>;
    return stages.build_card !== undefined && stages.persist === undefined;
  });

  /** 补走已确认角色的入库（不重新询问卡内容）。 */
  const ensurePersisted = async (
    callKey: string,
    description: string | null,
  ): Promise<Character> => {
    const record = await context.runChild(
      { callKey, kind: "character" },
      async (child) => {
        // 整卡确认结果先作为 build_card 阶段产物提交（对话草稿不重来）；
        // 入库单独走 persist 阶段并与阶段结果同事务——库内已有同名卡时不再重复写入。
        // description 为 null 表示复用已提交的 build_card 产物（恢复补写路径）。
        const character = await child.runStage("build_card", {}, () =>
          createCharacter(description ?? "", characters, channel));
        return child.runStageTx("persist", {}, () => {
          const existing = characterStore.listCharacters(id)
            .find((row) => row.character.basicInfo.name.trim() === character.basicInfo.name.trim());
          const saved = existing ?? characterStore.addCharacter(id, character);
          return { character, id: saved.id };
        });
      },
    );
    characters.push(record.character);
    channel.notify(
      `\n✅ 角色已确认并入库：${record.character.basicInfo.name}（${record.character.core.narrativeRole}）`,
    );
    return record.character;
  };

  // 恢复时先补写「已确认但入库未提交」的槽位（不重问描述与逐字段确认）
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

/** 大纲阶段：数量 → 大纲子实例（提案、建树、地点、角色、伏笔）→ 收尾 state。 */
async function finishOutlineStage(
  context: WorkflowContext,
  options: Omit<CreateStageOptions, "existing"> & {
    params: NovelParams;
    novelName: string | undefined;
  },
): Promise<NovelState> {
  const {
    id, channel, stateStore, characterStore, novelStore,
    outlineStore, foreshadowStore, locationStore, params, novelName,
  } = options;
  const worldview = params.worldview;

  channel.notify("\n🛠 大纲 Agent 启动…");
  const submission = await context.runChild(
    { callKey: "outline", kind: "outline" },
    async (child) => {
      const outlineSize = await child.runStage("size", {},
        async (): Promise<{ actCount: number; partCount: number }> => {
          const actCount = await channel.askInt("请输入整本剧情拆分的幕数", {
            min: 3, max: 20, default: 5,
          });
          const partCount = await channel.askInt(`这 ${actCount} 幕拆分为几部`, {
            min: 1, max: actCount, default: 1,
          });
          return { actCount, partCount };
        });

      const proposal = await child.runStage("propose", {}, () => createOutline(
        params,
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
      channel.present({ kind: "outline", detail: "full", outline: proposal.outline });

      // 首次建树、novels 回填与「记录节点 ID」同一事务：先核对当前树为空，再一次提交——
      // 任一步失败整棵树回滚，恢复不会撞上「已有大纲」
      const treeNodes = child.runStageTx("save_tree", {}, () => {
        if (outlineStore.listOutlineNodes(id, { currentOnly: true }).length > 0) {
          throw new Error("大纲版本已变更，无法将新建任务写入已有大纲");
        }
        const nodes = outlineStore.saveOutlineTree(id, proposal.outline.parts);
        // 回填 novels：未命名时以大纲标题命名，description = logline，theme 一并入库
        novelStore.updateNovel(id, {
          ...(novelName ? {} : { name: proposal.outline.title }),
          description: proposal.outline.logline,
          theme: proposal.outline.theme ?? null,
        });
        return nodes.map((n) => ({ id: n.id, type: n.node.type, name: n.node.name }));
      });
      channel.notify(
        `🗂 大纲树已入库（含梗概与关键情节点）：${treeNodes.filter((n) => n.type === "part").length} 部 / ${treeNodes.filter((n) => n.type === "act").length} 幕`,
      );

      const assertCurrentTree = (): void => {
        if (treeNodes.some((n) => !outlineStore.getOutlineNode(n.id)?.node.isCurrentVersion)) {
          throw new Error("大纲版本已变更，无法继续旧版本的新建任务");
        }
      };
      assertCurrentTree();

      // 大纲新增地点确定性入库（置于角色自动入库之前）。
      // 一组确定性写与阶段推进同事务：中途失败整组回滚，恢复后重新入库不产生半批
      child.runStageTx("locations", {}, () => {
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
        const pendingNew = filterNewCharacters(proposal.newCharacters, existingCharacters);
        if (pendingNew.length > 0) {
          channel.notify(`\n✨ 大纲引入了 ${pendingNew.length} 个新角色，正在自动填充角色卡并入库…`);
          await autoCreateCharacters({
            novelId: id,
            worldview,
            outline: proposal.outline,
            newCharacters: pendingNew,
            existingCharacters,
            channel,
            characterStore,
          });
          channel.notify(
            `✨ 本次大纲新增 ${pendingNew.length} 个角色已自动入库：${pendingNew.map((c) => c.name).join("、")}`,
          );
        }
        return pendingNew.length;
      });

      assertCurrentTree();
      // 整组伏笔入库与阶段推进同事务：中途失败整组回滚，恢复后不重复入库
      child.runStageTx("foreshadows", {}, () => {
        if (proposal.newForeshadows.length > 0) {
          channel.notify(`\n✨ 大纲安排了 ${proposal.newForeshadows.length} 处伏笔，正在入库…`);
          const actNodes = treeNodes
            .filter((n) => n.type === "act")
            .map((n) => ({ id: n.id, name: n.name }));
          const { created, skipped } = plantOutlineForeshadows({
            novelId: id,
            newForeshadows: proposal.newForeshadows,
            characters: characterStore.listCharacters(id),
            actNodes,
            channel,
            foreshadowStore,
          });
          channel.notify(
            `✨ 本次大纲伏笔已入库 ${created} 处${skipped > 0 ? `（${skipped} 处因幕名/角色名未匹配跳过）` : ""}`,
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
