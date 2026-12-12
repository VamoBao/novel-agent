import type { RegenExpectation } from "@novel/shared";
import { outlineTask, usesCurrentPlot } from "../state/plot-task";
import { planningRevision } from "./planning-revision";
import { checkProposal, resolver } from "./identity";
import type { UiChannel } from "../ui/channel";
import { getDefaultNovelStore, type NovelStore } from "../state/novel-store";
import { getDefaultWorldviewStore, type WorldviewStore } from "../state/worldview-store";
import { getDefaultCharacterStore, type CharacterStore } from "../state/character-store";
import { getDefaultOutlineStore, type OutlineStore } from "../state/outline-store";
import { getDefaultForeshadowStore, type ForeshadowStore } from "../state/foreshadow-store";
import { getDefaultLocationStore, type LocationStore } from "../state/location-store";
import { PlotDirectionStore } from "../state/plot-direction-store";
import { WorkflowInstanceStore } from "../state/workflow-instance-store";
import { createOutline } from "./agents/outline-agent";
import { autoCreateCharacters } from "./agents/auto-character-agent";
import { plantOutlineForeshadows } from "./foreshadow-intake";
import { filterNewLocations, plantNewLocations } from "./location-intake";
import { SessionCancellation } from "../agents/cancellation";
import { runWorkflow, type WorkflowRunNotice } from "../agents/workflow-runner";
import type { WorkflowContext } from "../agents/workflow-context";

export interface RegenOutlineOptions {
  /** 交互通道（终端 / 协议 / 测试替身），业务交互的唯一出口 */
  channel: UiChannel;
  /** 目标小说创作 ID */
  novelId: string;
  novelStore?: NovelStore;
  worldviewStore?: WorldviewStore;
  characterStore?: CharacterStore;
  outlineStore?: OutlineStore;
  /** 伏笔持久化 store；缺省用默认 SQLite store（data/novel.db） */
  foreshadowStore?: ForeshadowStore;
  /** 地点持久化 store；缺省用默认 SQLite store（data/novel.db） */
  locationStore?: LocationStore;
  /** 剧情走向持久化 store；缺省用默认 SQLite store（data/novel.db） */
  plotDirectionStore?: PlotDirectionStore;
  /** 运行实例 store；缺省用默认连接（测试可替换） */
  instanceStore?: WorkflowInstanceStore;
  /** 恢复指定根运行 ID */
  resumeRunId?: string;
  expected?: RegenExpectation;
  /** 根实例就绪回调 */
  onRun?: WorkflowRunNotice;
  /** 外部取消信号 */
  cancellation?: SessionCancellation;
}

export interface RegenOutlineResult {
  novelId: string;
  /** 新大纲树的版本号（旧版本 max+1） */
  actNodeId?: undefined;
  version: number;
  partCount: number;
  actCount: number;
}

/**
 * 大纲重新生成工作流（客户端「大纲」刷新入口）。
 *
 * 分层恢复（v26）：`regen-outline` 根实例两个阶段 load_context → outline。
 * 保持旧调用位置，在 load_context 下挂 `outline` 子实例，save_tree 同事务核对剧情版本、原部集合
 * 后换版：旧树与旧章整体归档、新树 max+1 成为当前版本。一次恢复只升一版。
 */
export async function regenerateOutline(options: RegenOutlineOptions): Promise<RegenOutlineResult> {
  const { channel, novelId } = options;
  const novelStore = options.novelStore ?? getDefaultNovelStore();
  const worldviewStore = options.worldviewStore ?? getDefaultWorldviewStore();
  const characterStore = options.characterStore ?? getDefaultCharacterStore();
  const outlineStore = options.outlineStore ?? getDefaultOutlineStore();
  const foreshadowStore = options.foreshadowStore ?? getDefaultForeshadowStore();
  const locationStore = options.locationStore ?? getDefaultLocationStore();
  const plotDirectionStore = options.plotDirectionStore ?? new PlotDirectionStore(novelStore.database);
  const instanceStore = options.instanceStore ?? new WorkflowInstanceStore(novelStore.database);

  if (!novelStore.getNovel(novelId)) throw new Error(`小说不存在，无法重新生成大纲：${novelId}`);

  const expected = options.expected;
  const checkExpected = () => {
    if (expected && (expected.plotVersion !== (plotDirectionStore.get(novelId)?.version ?? null)
      || expected.outlineVersion !== plotDirectionStore.outlineVersion(novelId))) {
      throw new Error("剧情走向或大纲版本已变更，请返回书库重新确认");
    }
  };
  const run = await runWorkflow(
    {
      store: instanceStore,
      novelId,
      kind: "regen-outline",
      beforeClaim() {
        checkExpected();
        const pending = instanceStore.findPendingRoot("regen-outline", novelId, null);
        if (expected?.replaceRunId && (options.resumeRunId || pending?.id !== expected.replaceRunId)) {
          throw new Error("重生成任务已变化，请刷新后重新确认");
        }
        if (!pending || (options.resumeRunId && options.resumeRunId !== pending.id)) return;
        const task = outlineTask(instanceStore, pending, plotDirectionStore.get(novelId));
        if (task.action === "replace") {
          if (expected?.replaceRunId !== task.id) throw new Error("剧情走向已更新，请返回书库确认替换旧提案");
          instanceStore.supersedeRegen(pending.id);
        } else if (expected?.replaceRunId) {
          throw new Error("任务已变化，无法替换，请返回书库");
        }
      },
      channel,
      ...(options.resumeRunId === undefined
        ? {}
        : { resumeRunId: options.resumeRunId, resumeCompleted: true }),
      ...(options.onRun === undefined ? {} : { onRun: options.onRun }),
      ...(options.cancellation === undefined ? {} : { cancellation: options.cancellation }),
    },
    (context) => runRegen(context, {
      novelId, channel, novelStore, worldviewStore, characterStore, checkExpected,
      outlineStore, foreshadowStore, locationStore, plotDirectionStore,
    }),
  );
  return run.result;
}

async function runRegen(
  context: WorkflowContext,
  options: {
    novelId: string;
    checkExpected: () => void;
    channel: UiChannel;
    novelStore: NovelStore;
    worldviewStore: WorldviewStore;
    characterStore: CharacterStore;
    outlineStore: OutlineStore;
    foreshadowStore: ForeshadowStore;
    locationStore: LocationStore;
    plotDirectionStore: PlotDirectionStore;
  },
): Promise<RegenOutlineResult> {
  const {
    novelId, channel, novelStore, worldviewStore, characterStore,
    outlineStore, foreshadowStore, locationStore, plotDirectionStore,
  } = options;

  // 1. 载入上下文（校验前置条件 + 记录原部 ID 集合作为换版依据 + 剧情走向快照）
  const loaded = context.runStageTx("load_context", {}, () => {
    options.checkExpected();
    const novel = novelStore.getNovel(novelId);
    if (!novel) throw new Error(`小说不存在，无法重新生成大纲：${novelId}`);
    const storedWorldview = worldviewStore.getWorldview(novelId);
    if (!storedWorldview) {
      throw new Error("该小说世界观未确认（库中无记录），无法重新生成大纲");
    }
    const characters = characterStore.listCharacters(novelId);
    if (characters.length === 0) {
      throw new Error("该小说没有已入库的角色，无法重新生成大纲");
    }
    const initialPartIds = outlineStore.listOutlineNodes(novelId, { currentOnly: true })
      .filter((n) => n.node.type === "part").map((n) => n.id).sort();
    // 剧情走向正式记录随本次上下文快照保存；历史未采集为 null（旧提示词零改动）
    const plot = plotDirectionStore.get(novelId);
    return { novel, storedWorldview, characters, initialPartIds,
      plotDirection: plot?.direction ?? null, plotVersion: plot?.version ?? null,
      outlineVersion: plotDirectionStore.outlineVersion(novelId) };
  });
  const { novel, storedWorldview, characters, initialPartIds, plotDirection } = loaded;

  const plotVersion = plotDirection ? loaded.plotVersion ?? 1 : null;
  const checkPlot = () => {
    if (!usesCurrentPlot(loaded, plotDirectionStore.get(novelId))) {
      throw new Error("剧情走向已更新，未替换大纲。请返回书库按最新剧情重新生成");
    }
  };
  channel.stage("outline");
  if (plotVersion !== null) channel.notify(`本次大纲采用剧情走向第 ${plotVersion} 版。`);
  channel.notify(`🛠 大纲重新生成 Agent 启动（《${novel.name ?? "未命名小说"}》）…`);

  // 2. 大纲子实例：数量表单 + 提案 + 换版建树 + 地点/角色/伏笔收尾
  return context.runChild(
    { callKey: "outline", kind: "outline" },
    async (child) => {
      const size = await child.runStage("size", {},
        async (): Promise<{ actCount: number; partCount: number }> => {
          const actCount = await channel.askInt("请输入整本剧情拆分的幕数", {
            min: 3, max: 20, default: 5,
          });
          const partCount = await channel.askInt(`这 ${actCount} 幕拆分为几部`, {
            min: 1, max: actCount, default: 1,
          });
          return { actCount, partCount };
        });

      if (!child.stageResult("save_tree")) checkPlot();
      const accepted = await child.runStage("propose", {}, () => createOutline(
        // 创作条件逐项入库；历史小说未采集的字段省略，沿用 Agent 的缺省策略。
        {
          worldview: storedWorldview.worldview,
          characters: characters.map((c) => c.character),
          ...(novel.genre !== null ? { genre: novel.genre } : {}),
          ...(novel.narrativePov !== null ? { narrativePov: novel.narrativePov } : {}),
          ...(novel.audience !== null ? { audience: novel.audience } : {}),
          ...(novel.coreConflict !== null ? { coreConflict: novel.coreConflict } : {}),
          ...(plotDirection ? { plotDirection } : {}),
        },
        {
          novelTitle: novel.name ?? undefined,
          actCount: size.actCount,
          partCount: size.partCount,
          novelId,
          characterStore,
          locationStore,
        },
        channel,
      ));
      checkProposal(accepted, characterStore, novelId);
      const revision = planningRevision(accepted, characterStore, context.id);
      const proposal = revision.current;
      const outline = proposal.outline;

      // 换版、novels 回填与「记录新版 ID」同一事务：核对原部集合后一次提交——
      // 任一步失败整体回滚，恢复只升一版
      const treeNodes = child.runStageTx("save_tree", {}, () => {
        checkPlot();
        const currentPartIds = outlineStore.listOutlineNodes(novelId, { currentOnly: true })
          .filter((n) => n.node.type === "part").map((n) => n.id).sort();
        if (JSON.stringify(currentPartIds) !== JSON.stringify(initialPartIds)) {
          throw new Error("大纲版本已变更，无法将旧任务保存到新版大纲");
        }
        const nodes = outlineStore.saveOutlineTreeNewVersion(novelId, outline.parts);
        plotDirectionStore.bind(novelId, nodes[0]!.node.version, plotVersion === null
          ? { origin: "none", plotVersion: null }
          : { origin: "generated", plotVersion });
        // 大纲只入库不落 JSON 产物；theme 随 logline 一并回填 novels 行
        characterStore.saveOutlineAliases(novelId, nodes[0]!.node.version, proposal.aliases ?? []);
        novelStore.updateNovel(novelId, {
          description: outline.logline,
          theme: outline.theme ?? null,
        });
        return {
          nodes: nodes.map((n) => ({ id: n.id, type: n.node.type, name: n.node.name })),
          version: nodes[0]?.node.version ?? 1,
          partTotal: nodes.filter((n) => n.node.type === "part").length,
          actTotal: nodes.filter((n) => n.node.type === "act").length,
        };
      });
      const source = plotDirectionStore.source(novelId, treeNodes.version);
      if (source.origin === "generated" && source.plotVersion !== plotVersion) {
        throw new Error("已入库大纲的剧情版本与任务快照不一致");
      }
      channel.notify(
        `🗂 新版大纲已入库（第 ${treeNodes.version} 版：${treeNodes.partTotal} 部 / ${treeNodes.actTotal} 幕）；旧大纲与已生成章节已归档为历史版本`,
      );

      const assertCurrentTree = (): void => {
        if (!treeNodes.nodes.length || treeNodes.nodes.some((n) => {
          const row = outlineStore.getOutlineNode(n.id);
          return row?.novelId !== novelId || row.node.version !== treeNodes.version || row.node.type !== n.type || !row.node.isCurrentVersion;
        })) {
          throw new Error("大纲版本已变更，无法继续旧版本任务");
        }
      };
      assertCurrentTree();

      // 新版地点确定性入库（置于角色自动入库之前；地点只增不改，兜底 diff 对全库地名）。
      // 一组确定性写与阶段推进同事务：中途失败整组回滚，恢复后重新入库不产生半批
      child.runStageTx("locations", {}, () => {
        assertCurrentTree();
        const existingLocations = locationStore.listLocations(novelId).map((l) => l.location);
        const pendingLocations = filterNewLocations(proposal.newLocations, existingLocations);
        if (pendingLocations.length > 0) {
          channel.notify(`\n✨ 新版大纲引入了 ${pendingLocations.length} 个新地点，正在入库…`);
          plantNewLocations({ novelId, newLocations: pendingLocations, channel, locationStore });
          channel.notify(
            `✨ 本次大纲新增 ${pendingLocations.length} 个地点已自动入库：${pendingLocations.map((l) => l.name).join("、")}`,
          );
        }
        return pendingLocations.length;
      });

      // 新版新增角色自动入库（已映射的声明跳过）
      await child.runStage("auto_characters", {}, async () => {
        const freshCharacters = characterStore.listCharacters(novelId).map((c) => c.character);
        if (proposal.newCharacters.length > 0) {
          const created = await autoCreateCharacters({
            novelId,
            worldview: storedWorldview.worldview,
            source: "新版大纲",
            get outline() { return proposal.outline; },
            get newCharacters() { return proposal.newCharacters; },
            previewRename: (tempId, name) => revision.preview({
              novelId, novelStore, outlineStore, nodes: treeNodes.nodes,
            }, tempId, name),
            rootId: context.id, guard: assertCurrentTree,
            existingCharacters: freshCharacters,
            channel,
            characterStore,
          });
          return created.length;
        }
        return 0;
      });
      assertCurrentTree();

      // 新版伏笔挂接新版幕节点（按已确认映射解析服务角色）。
      // 整组入库与阶段推进同事务：中途失败整组回滚，恢复后不重复入库
      child.runStageTx("foreshadows", {}, () => {
        assertCurrentTree();
        if (proposal.newForeshadows.length > 0) {
          channel.notify(`\n✨ 新版大纲安排了 ${proposal.newForeshadows.length} 处伏笔，正在入库…`);
          const actNodes = treeNodes.nodes
            .filter((n) => n.type === "act")
            .map((n) => ({ id: n.id, name: n.name }));
          const { created, skipped } = plantOutlineForeshadows({
            novelId,
            newForeshadows: proposal.newForeshadows,
            resolve: resolver(characterStore, novelId, context.id),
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

      return {
        novelId,
        version: treeNodes.version,
        partCount: treeNodes.partTotal,
        actCount: treeNodes.actTotal,
      };
    },
  );
}
