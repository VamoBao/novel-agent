import { modelMessageSchema } from "ai";
import { afterAll, describe, expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// store / channel 不依赖 'ai'，可静态导入；被测模块（间接引 ai）须在 mock 注册后动态导入
import { openDatabase } from "../state/db";
import { NovelStore } from "../state/novel-store";
import { OutlineStore } from "../state/outline-store";
import { WorldviewStore } from "../state/worldview-store";
import { CharacterStore } from "../state/character-store";
import { ForeshadowStore } from "../state/foreshadow-store";
import { LocationStore } from "../state/location-store";
import { FakeChannel } from "../ui/fake-channel";
import { UserAbortedError } from "../ui/aborted";

/**
 * planActChapters 单幕章节规划集成测试：mock 掉 'ai' 模块（章节 Agent 的
 * generateText 按脚本执行 save_chapters），交互经 FakeChannel 脚本化应答，
 * 持久化落在临时目录 SQLite 上——校验路径（小说/幕/内容/重复规划）不依赖 LLM。
 */

type ScriptedCall = { tool: string; args: unknown };
type ScriptedTurn = ScriptedCall[];
let textScript: ScriptedTurn[][] = [];
// runReactAgent 把 prompt 原文包在首条 user 消息（messages[0].content）传入，
// 逐次记录各 Agent 会话的 prompt 供断言（章节 Agent 为每个用例的首个调用）
let agentPrompts: string[] = [];
let toolResults: unknown[] = [];

type MockTool = { execute: (input: never, options: unknown) => Promise<unknown> };

const sdkModelMessageSchema = modelMessageSchema;

mock.module("ai", () => ({
  modelMessageSchema: sdkModelMessageSchema,
  tool: (spec: unknown) => spec,
  generateText: async ({
    tools,
    messages,
  }: {
    tools: Record<string, MockTool>;
    messages: { content: string }[];
  }) => {
    agentPrompts.push(messages[0]?.content ?? "");
    const turns = textScript.shift() ?? [];
    let callIndex = 0;
    for (const turn of turns) {
      for (const call of turn) {
        const t = tools[call.tool];
        if (!t) throw new Error(`脚本调用了未注册的工具：${call.tool}`);
        let args = call.args;
        if (call.tool === "save_chapters" || call.tool === "save_outline") {
          const catalog = await tools.list_characters!.execute({} as never, {}) as { characters: { id: string; name: string }[] };
          const id = catalog.characters.find(c => c.name === "林恒")?.id;
          if (id) args = JSON.parse(JSON.stringify(args).replaceAll("LIN_ID", id));
        }
        toolResults.push(await t.execute(args as never, { toolCallId: `call_${callIndex++}`, messages: [] }));
      }
    }
    return { text: "", steps: turns.map(() => ({})), finishReason: "tool-calls", response: { messages: [] } };
  },
  generateObject: async () => ({ object: undefined }),
  hasToolCall: () => () => false,
  stepCountIs: () => () => false,
}));

const { planActChapters } = await import("./plan-act-chapters");

const NOVEL_ID = "11111111-2222-4333-8444-555566667777";

const partsFixture = [
  {
    name: "第一部·风起",
    summary: "少年失去依托，踏上夺脉之路",
    acts: [
      { name: "第1幕", summary: "第1幕梗概", keyPlotPoints: ["第1幕情节点"] },
      { name: "第2幕", summary: "第2幕梗概", keyPlotPoints: ["情节点A", "情节点B"] },
    ],
  },
];

/** 章节规划 fixture：每章登场清单含库内角色（林恒）与新角色（萧无咎——确认后派生自动建卡） */
const chapterPlanFixture = {
  newCharacters: [{ tempId: "N1", name: "萧无咎", description: "血宗宗主·本章首次登场的主要反派" }],
  chapters: [
    { name: "第一章·雨夜", summary: "雨夜夺脉的剧情概述", characters: [{ characterRef: { kind: "existing", characterId: "LIN_ID" }, role: "本章主视角" }] },
    {
      name: "第二章·来客",
      summary: "神秘来客的剧情概述",
      characters: [
        { characterRef: { kind: "existing", characterId: "LIN_ID" }, role: "遭伏击的组织者" },
        { characterRef: { kind: "new", tempId: "N1" }, role: "血宗宗主·本章首次登场的主要反派" },
      ],
    },
    { name: "第三章·破晓", summary: "黎明反击的剧情概述", characters: [{ characterRef: { kind: "existing", characterId: "LIN_ID" }, role: "反击领袖" }] },
  ],
  newForeshadows: [],
  foreshadowBindings: [],
  foreshadowRecoverBindings: [],
  newLocations: [],
};

/** 登场清单仅含库内角色的变体：派生新角色为空 → 跳过自动创建（零 LLM 调用） */
const noNewCastFixture = {
  ...chapterPlanFixture,
  newCharacters: [],
  chapters: chapterPlanFixture.chapters.map((c) => ({
    ...c,
    characters: [{ characterRef: { kind: "existing", characterId: "LIN_ID" }, role: "本章主视角" }],
  })),
};

const worldviewFixture = {
  background: { geography: "九州大陆" },
  taboos: ["不可出现现代科技"],
};

const autoCard = {
  tempId: "N1",
  basicInfo: { name: "萧无咎", gender: "男" },
  core: { desire: "掌控九州灵脉", fear: "宗门基业毁于己手", narrativeRole: "反派" },
  background: "血宗宗主，靠垄断灵脉崛起",
  creationPurpose: "作为主要反派逼出主角的成长",
  endingDirection: "被主角击败，宗门垄断瓦解",
};

interface Seeded {
  novelStore: NovelStore;
  outlineStore: OutlineStore;
  worldviewStore: WorldviewStore;
  characterStore: CharacterStore;
  foreshadowStore: ForeshadowStore;
  locationStore: LocationStore;
  partNodeId: string;
  actNodes: { id: string; name: string }[];
}

/** 每个用例独立临时库：小说行 + 角色种子（林恒，伏笔外键校验用）+（可选）世界观 + 一部两幕的大纲树（返回 seed 后的 store 与节点 ID） */
let tempDir: string;
const originalCwd = process.cwd();
let closeDb: () => void = () => {};

async function seed(withWorldview = true): Promise<Seeded> {
  tempDir = await mkdtemp(join(tmpdir(), "novel-plan-act-"));
  process.chdir(tempDir);
  const db = openDatabase(join(tempDir, "test.db"));
  closeDb = () => db.close();
  const novelStore = new NovelStore(db);
  const outlineStore = new OutlineStore(db);
  const worldviewStore = new WorldviewStore(db);
  const characterStore = new CharacterStore(db);
  const foreshadowStore = new ForeshadowStore(db);
  const locationStore = new LocationStore(db);
  novelStore.createNovel({ id: NOVEL_ID, name: "灵脉遗孤", description: "散修少年夺回被宗门垄断的灵脉" });
  // 角色种子：满足伏笔服务角色外键校验（novels 行已建，外键顺序安全）
  characterStore.addCharacter(NOVEL_ID, {
    basicInfo: { name: "林恒" },
    core: { desire: "夺脉", fear: "失败", narrativeRole: "主角" },
    background: "散修",
    creationPurpose: "主线",
    endingDirection: "归隐",
  });
  if (withWorldview) {
    worldviewStore.saveWorldview(NOVEL_ID, worldviewFixture);
  }
  const tree = outlineStore.saveOutlineTree(NOVEL_ID, partsFixture);
  return {
    novelStore,
    outlineStore,
    worldviewStore,
    characterStore,
    foreshadowStore,
    locationStore,
    partNodeId: tree.find((n) => n.node.type === "part")!.id,
    actNodes: tree.filter((n) => n.node.type === "act").map((n) => ({ id: n.id, name: n.node.name })),
  };
}

afterAll(async () => {
  process.chdir(originalCwd);
  closeDb();
  // Windows 上 Bun 的 SQLite 句柄要到 GC 才释放：先回收再删临时目录，否则 EBUSY
  Bun.gc(true);
  if (tempDir) await rm(tempDir, { recursive: true, force: true });
});

describe("planActChapters（FakeChannel + mock LLM 集成）", () => {
  test("指定幕规划成功：上下文取自库，确认视图与通知齐备，章节挂幕入库", async () => {
    const world = await seed();
    // 叙事视角与主题（创作条件）：随规划上下文进章节 Agent prompt（theme 自 novels 行读取，不再读 JSON 产物）
    world.novelStore.updateNovel(NOVEL_ID, { narrativePov: "第三人称限知", theme: "反抗垄断" });
    const secondAct = world.actNodes[1]!;
    agentPrompts = [];
    // 第一幕预置章节：回收伏笔的登场章（全局章序在第二幕章之前）
    const firstAct = world.actNodes[0]!;
    const seededChapters = world.outlineStore.saveChapters(NOVEL_ID, firstAct.id, [
      { name: "序章·北境", summary: "北境序章" },
    ]);
    // 种一条挂第 2 幕的未绑伏笔：规划应经 foreshadowBindings 把它 patch 到登场章
    const seededFs = world.foreshadowStore.addForeshadow(
      NOVEL_ID,
      {
        surfaceAction: "宗主赐下断脉散",
        hiddenTruth: "药中掺了追踪灵脉的蛊种",
        attentionLevel: 6,
        recoveryStatus: "unrecovered",
      },
      secondAct.id,
    );
    // 种一条库内已有地点：清单中同名项应被兜底 diff 剔除
    world.locationStore.addLocation(NOVEL_ID, { name: "北境大陆", description: "既有地点" });
    // 种一条待回收伏笔（登场=序章·北境，回收幕=第 2 幕且回收章未绑）：规划应经 foreshadowRecoverBindings 绑到第三章
    const recoverFs = world.foreshadowStore.addForeshadow(
      NOVEL_ID,
      {
        surfaceAction: "断脉散中的蛊种",
        hiddenTruth: "蛊种成熟时宗主将借体夺舍",
        attentionLevel: 6,
        recoveryStatus: "unrecovered",
        appearChapterId: seededChapters[0]!.id,
      },
      firstAct.id,
      secondAct.id,
    );
    // 双轮脚本：轮 1 章节 Agent save_chapters（逐章登场清单含新角色 + 新伏笔 + 既有伏笔绑定指令 + 新增地点）
    // → 轮 2 自动创建 Agent save_character 入库（新角色由登场清单对角色库派生）
    textScript = [
      [[{
        tool: "save_chapters",
        args: {
          ...chapterPlanFixture,
          newForeshadows: [{ surfaceAction: "来客留下半块玉佩", hiddenTruth: "玉佩是主角身世信物", attentionLevel: 5, characterRefs: [{ kind: "existing", characterId: "LIN_ID" }], chapterName: "第二章·来客", recoveryPlan: [{ actName: "第2幕", chapterNames: ["第三章·破晓"] }] }],
          foreshadowBindings: [{ index: 1, chapterName: "第一章·雨夜" }],
          foreshadowRecoverBindings: [{ index: 1, chapterName: "第三章·破晓" }],
          newLocations: [
            { name: "青云城", description: "第2章主战场·东部边境要塞" },
            { name: "北境大陆", description: "误标已有地点（应被兜底 diff 剔除）" },
          ],
        },
      }]],
      [[{ tool: "save_character", args: autoCard }]],
    ];
    const channel = new FakeChannel([true]);

    const result = await planActChapters({
      channel,
      novelId: NOVEL_ID,
      actNodeId: secondAct.id,
      novelStore: world.novelStore,
      outlineStore: world.outlineStore,
      worldviewStore: world.worldviewStore,
      characterStore: world.characterStore,
      foreshadowStore: world.foreshadowStore,
      locationStore: world.locationStore,
    });

    expect(result).toEqual({ novelId: NOVEL_ID, actNodeId: secondAct.id, actName: "第2幕", chapterCount: 3 });
    expect(channel.stages).toEqual(["chapter"]);
    expect(channel.notifies).toContain("📑 章节规划 Agent 启动（第2幕）…");
    expect(channel.notifies).toContain("📑 章节已入库：第2幕 规划 3 章");
    // 确认视图：逐章登场清单随规划展示，新角色由登场清单对角色库派生（确认门所见 = 入库所得）
    expect(channel.views.at(-1)).toMatchObject({
      kind: "chapter-plan",
      actName: "第2幕",
      newCharacters: [{ tempId: "N1", name: "萧无咎", description: "血宗宗主·本章首次登场的主要反派" }],
    });

    const chapters = world.outlineStore
      .listOutlineNodes(NOVEL_ID)
      .filter((n) => n.node.type === "chapter" && n.node.parentId === secondAct.id);
    expect(chapters.map((c) => [c.node.parentId, c.node.name, c.node.sort])).toEqual([
      [secondAct.id, "第一章·雨夜", 1],
      [secondAct.id, "第二章·来客", 2],
      [secondAct.id, "第三章·破晓", 3],
    ]);

    // 新增角色随规划确认自动入库：进度 / 逐卡 / 汇总三段通知 + 真实落库行（林恒为 seed 角色种子）
    expect(channel.notifies.some((n) => n.includes("本幕规划引入了 1 个新角色"))).toBe(true);
    expect(channel.notifies.some((n) => n.includes("新角色已自动入库：萧无咎"))).toBe(true);
    expect(channel.notifies.some((n) => n.includes("本次章节规划新增 1 个角色已自动入库"))).toBe(true);
    expect(
      world.characterStore.listCharacters(NOVEL_ID).map((c) => c.character.basicInfo.name),
    ).toEqual(["林恒", "萧无咎"]);

    // 各章登场角色绑定回填：库内（林恒）+ 本轮新入库（萧无咎）的名字→ID 落到章节点；
    // 自动创建 Agent 的 extraContext 章节行带登场名单
    expect(agentPrompts[1]).toContain("（登场：林恒（已有） · 遭伏击的组织者、萧无咎（拟新增）");
    const linHengId = world.characterStore
      .listCharacters(NOVEL_ID)
      .find((c) => c.character.basicInfo.name === "林恒")!.id;
    const xiaoId = world.characterStore
      .listCharacters(NOVEL_ID)
      .find((c) => c.character.basicInfo.name === "萧无咎")!.id;
    expect(
      chapters.map((c) => c.node.characterIds),
    ).toEqual([[linHengId], [linHengId, xiaoId], [linHengId]]);
    expect(channel.notifies.some((n) => n.includes("🎭 正在绑定各章登场角色（3 章）"))).toBe(true);
    expect(channel.notifies.some((n) => n.includes("✨ 各章登场角色已绑定：3 章共 4 人次"))).toBe(true);

    // 新增地点确定性入库：库内同名「北境大陆」被兜底 diff 剔除，仅「青云城」追加；先于角色自动创建
    const locRows = world.locationStore.listLocations(NOVEL_ID);
    expect(locRows.map((l) => l.location.name)).toEqual(["北境大陆", "青云城"]);
    expect(locRows[1]?.location.description).toBe("第2章主战场·东部边境要塞");
    expect(channel.notifies.some((n) => n.includes("✨ 地点已入库：青云城"))).toBe(true);
    expect(channel.notifies.some((n) => n.includes("本次规划新增 1 个地点已自动入库"))).toBe(true);
    expect(channel.notifies.findIndex((n) => n.includes("✨ 地点已入库：青云城"))).toBeLessThan(
      channel.notifies.findIndex((n) => n.includes("新角色已自动入库：萧无咎")),
    );

    // 未绑伏笔回传清单进 prompt：章节 Agent（首个 LLM 调用）的 prompt 含序号清单块
    expect(agentPrompts[0]).toContain("本幕未绑登场章的伏笔");
    expect(agentPrompts[0]).toContain("1. 宗主赐下断脉散——药中掺了追踪灵脉的蛊种");
    // 叙事视角与主题行进 prompt（创作条件与规划一致）
    expect(agentPrompts[0]).toContain("叙事视角：第三人称限知");
    expect(agentPrompts[0]).toContain("主题：反抗垄断");
    // 待回收伏笔清单进 prompt（带登场章信息）
    expect(agentPrompts[0]).toContain("本幕待回收伏笔");
    expect(agentPrompts[0]).toContain("1. 断脉散中的蛊种——蛊种成熟时宗主将借体夺舍");

    // 伏笔：新伏笔带登场章与幕入库；既有未绑伏笔绑定第一章
    const fs = world.foreshadowStore.listForeshadows(NOVEL_ID);
    const created = fs.find((f) => f.foreshadow.surfaceAction === "来客留下半块玉佩");
    const chapterIds = world.outlineStore.listOutlineNodes(NOVEL_ID).filter((n) => n.node.type === "chapter");
    expect(created?.foreshadow.appearChapterId).toBe(chapterIds.find((n) => n.node.name === "第二章·来客")?.id);
    expect(created?.actNodeId).toBe(secondAct.id);
    expect(created?.foreshadow.characterIds).toEqual([linHengId]);
    expect(world.foreshadowStore.getForeshadow(seededFs.id)?.foreshadow.appearChapterId).toBe(chapterIds.find((n) => n.node.name === "第一章·雨夜")?.id);
    expect(channel.notifies.some((n) => n.includes("本次规划伏笔入库 1 处、绑定 1 处、回收绑定 1 处"))).toBe(true);
    // 回收绑定：待回收伏笔绑到第三章（全局章序晚于序章·北境）
    const thirdChapter = world.outlineStore
      .listOutlineNodes(NOVEL_ID)
      .find((n) => n.node.type === "chapter" && n.node.name === "第三章·破晓");
    expect(thirdChapter).toBeDefined();
    expect(world.foreshadowStore.getForeshadow(recoverFs.id)?.foreshadow.recoverChapterIds).toEqual([thirdChapter!.id]);
    expect(channel.notifies.some((n) => n.includes("♻ 伏笔已绑定回收章：断脉散中的蛊种"))).toBe(true);
  });

  test("小说不存在：抛可读错误，不启动 Agent", async () => {
    const world = await seed();
    const channel = new FakeChannel([]);
    await expect(
      planActChapters({
        channel,
        novelId: "00000000-0000-4000-8000-000000000000",
        actNodeId: world.actNodes[0]!.id,
        novelStore: world.novelStore,
        outlineStore: world.outlineStore,
        worldviewStore: world.worldviewStore,
        characterStore: world.characterStore,
        foreshadowStore: world.foreshadowStore,
      }),
    ).rejects.toThrow("小说不存在");
    expect(channel.notifies).toHaveLength(0);
  });

  test("幕节点属于其他小说：抛可读错误", async () => {
    const world = await seed();
    // 另一本小说 + 各自大纲树，拿 novel2 的幕配 novel1 的 ID
    const OTHER_ID = "99999999-8888-4999-aaaa-bbbbccccdddd";
    world.novelStore.createNovel({ id: OTHER_ID });
    const otherTree = world.outlineStore.saveOutlineTree(OTHER_ID, partsFixture);
    const otherAct = otherTree.find((n) => n.node.type === "act")!;
    const channel = new FakeChannel([]);
    await expect(
      planActChapters({
        channel,
        novelId: NOVEL_ID,
        actNodeId: otherAct.id,
        novelStore: world.novelStore,
        outlineStore: world.outlineStore,
        worldviewStore: world.worldviewStore,
        characterStore: world.characterStore,
        foreshadowStore: world.foreshadowStore,
      }),
    ).rejects.toThrow("不属于该小说");
  });

  test("非幕节点（部）：抛可读错误并指出节点类型", async () => {
    const world = await seed();
    const channel = new FakeChannel([]);
    await expect(
      planActChapters({
        channel,
        novelId: NOVEL_ID,
        actNodeId: world.partNodeId,
        novelStore: world.novelStore,
        outlineStore: world.outlineStore,
        worldviewStore: world.worldviewStore,
        characterStore: world.characterStore,
        foreshadowStore: world.foreshadowStore,
      }),
    ).rejects.toThrow("不是幕（类型为 part）");
  });

  test("旧数据幕（梗概/情节点为 null）：抛可读错误", async () => {
    const world = await seed();
    // 直接补一个内容两列为 null 的旧式幕节点（6 版迁移前数据形态）
    const legacyAct = world.outlineStore.addOutlineNode(NOVEL_ID, {
      type: "act",
      name: "旧数据幕",
      sort: 99,
      parentId: world.partNodeId,
    });
    const channel = new FakeChannel([]);
    await expect(
      planActChapters({
        channel,
        novelId: NOVEL_ID,
        actNodeId: legacyAct.id,
        novelStore: world.novelStore,
        outlineStore: world.outlineStore,
        worldviewStore: world.worldviewStore,
        characterStore: world.characterStore,
        foreshadowStore: world.foreshadowStore,
      }),
    ).rejects.toThrow("旧数据");
  });

  async function expectDuplicateRejection(world: Seeded, expected: RegExp) {
    textScript = [];
    agentPrompts = [];
    const channel = new FakeChannel([]);
    await expect(planActChapters({
      ...world, novelId: NOVEL_ID, actNodeId: world.actNodes[0]!.id, channel,
    })).rejects.toThrow(expected);
    expect(agentPrompts).toHaveLength(0);
    expect(channel.notifies).toHaveLength(0);
    expect(channel.calls).toHaveLength(0);
  }

  test("当前大纲有重名幕，指出幕名且不启动 Agent", async () => {
    const world = await seed();
    world.outlineStore.addOutlineNode(NOVEL_ID, {
      type: "act", parentId: world.partNodeId, name: "第1幕", sort: 99,
    });
    await expectDuplicateRejection(world, /重名幕.*「第1幕」.*重新生成大纲/);
  });

  test("其他幕内有重名章，按幕列出全部重名项且不启动 Agent", async () => {
    const world = await seed();
    world.outlineStore.saveChapters(NOVEL_ID, world.actNodes[1]!.id,
      ["雨夜", "雨夜 ", "破晓", "破晓"].map(name => ({ name, summary: "剧情" })));
    await expectDuplicateRejection(world, /第2幕.*重名章.*「雨夜」.*「破晓」/);
  });

  test("目标幕已有章节时优先报告重名，幕与章的冲突一起列出", async () => {
    const world = await seed();
    world.outlineStore.addOutlineNode(NOVEL_ID, {
      type: "act", parentId: world.partNodeId, name: " 第2幕", sort: 99,
    });
    world.outlineStore.saveChapters(NOVEL_ID, world.actNodes[0]!.id,
      ["雨夜", "雨夜"].map(name => ({ name, summary: "剧情" })));
    await expectDuplicateRejection(world, /重名幕.*「第2幕」.*第1幕.*重名章.*「雨夜」/);
  });

  test("已归档的重名幕与当前不同幕间的同名章不影响新规划", async () => {
    const world = await seed();
    world.outlineStore.addOutlineNode(NOVEL_ID, {
      type: "act", parentId: world.partNodeId, name: "第1幕", sort: 99,
    });
    const tree = world.outlineStore.saveOutlineTreeNewVersion(NOVEL_ID, [{
      ...partsFixture[0]!, acts: [...partsFixture[0]!.acts, { ...partsFixture[0]!.acts[0]!, name: "第3幕" }],
    }]);
    const acts = tree.filter(n => n.node.type === "act");
    for (const act of acts.slice(1)) {
      world.outlineStore.saveChapters(NOVEL_ID, act.id, [{ name: "雨夜", summary: "剧情" }]);
    }
    textScript = [[[{ tool: "save_chapters", args: noNewCastFixture }]]];
    const result = await planActChapters({
      ...world, novelId: NOVEL_ID, actNodeId: acts[0]!.id, channel: new FakeChannel([true]),
    });
    expect(result.chapterCount).toBe(3);
  });

  test("章名重复或含首尾空白时不请求确认，改名后只确认并保存合法方案", async () => {
    const world = await seed();
    const actNodeId = world.actNodes[0]!.id;
    const first = noNewCastFixture.chapters[0]!;
    const channel = new FakeChannel([true]);
    textScript = [["第一章·雨夜", " 来客", "来客"].map(name => [{
      tool: "save_chapters", args: { ...noNewCastFixture, chapters: [first, { ...first, name }] },
    }])];
    await planActChapters({ ...world, novelId: NOVEL_ID, actNodeId, channel });
    expect(channel.calls.map(call => call.method)).toEqual(["askConfirm"]);
    expect(world.outlineStore.listOutlineNodes(NOVEL_ID).filter(n => n.node.parentId === actNodeId)
      .map(n => n.node.name)).toEqual(["第一章·雨夜", "来客"]);
  });

  test("幕已有章节规划：前置拒绝（修订流为后续需求），不再进入 Agent", async () => {
    const world = await seed();
    const target = world.actNodes[0]!;
    world.outlineStore.saveChapters(NOVEL_ID, target.id, chapterPlanFixture.chapters);
    textScript = [];
    const channel = new FakeChannel([]);
    await expect(
      planActChapters({
        channel,
        novelId: NOVEL_ID,
        actNodeId: target.id,
        novelStore: world.novelStore,
        outlineStore: world.outlineStore,
        worldviewStore: world.worldviewStore,
        characterStore: world.characterStore,
        foreshadowStore: world.foreshadowStore,
      }),
    ).rejects.toThrow("已有章节规划");
    expect(channel.notifies).toHaveLength(0);
  });

  test("世界观未确认：前置拒绝，不启动 Agent", async () => {
    const world = await seed(false);
    textScript = [];
    const channel = new FakeChannel([]);
    await expect(
      planActChapters({
        channel,
        novelId: NOVEL_ID,
        actNodeId: world.actNodes[0]!.id,
        novelStore: world.novelStore,
        outlineStore: world.outlineStore,
        worldviewStore: world.worldviewStore,
        characterStore: world.characterStore,
        foreshadowStore: world.foreshadowStore,
      }),
    ).rejects.toThrow("世界观未确认");
    expect(channel.notifies).toHaveLength(0);
  });

  test("规划未引入新角色：登场清单全为库内角色，派生为空跳过自动创建（零 LLM 调用）", async () => {
    const world = await seed();
    textScript = [[[{ tool: "save_chapters", args: noNewCastFixture }]]]; // 登场清单仅含库内角色（林恒）
    const channel = new FakeChannel([true]);
    await planActChapters({
      channel,
      novelId: NOVEL_ID,
      actNodeId: world.actNodes[0]!.id,
      novelStore: world.novelStore,
      outlineStore: world.outlineStore,
      worldviewStore: world.worldviewStore,
      characterStore: world.characterStore,
      foreshadowStore: world.foreshadowStore,
    });
    expect(textScript).toHaveLength(0);
    expect(channel.notifies.some((n) => n.includes("自动入库"))).toBe(false);
    // seed 的角色种子（林恒）仍在，但不追加新角色
    expect(
      world.characterStore.listCharacters(NOVEL_ID).map((c) => c.character.basicInfo.name),
    ).toEqual(["林恒"]);
    // 绑定照常回填（库内角色也需要绑定）
    const chapters = world.outlineStore
      .listOutlineNodes(NOVEL_ID)
      .filter((n) => n.node.type === "chapter");
    expect(chapters.every((c) => c.node.characterIds?.length === 1)).toBe(true);
  });

  test("本幕无伏笔且规划未引入：跳过伏笔处理（零额外调用）", async () => {
    const world = await seed();
    // fixture 的 newForeshadows / foreshadowBindings 均为 []，本幕（第 1 幕）无未绑伏笔，登场清单全为库内角色
    textScript = [[[{ tool: "save_chapters", args: noNewCastFixture }]]];
    agentPrompts = [];
    const channel = new FakeChannel([true]);
    await planActChapters({
      channel,
      novelId: NOVEL_ID,
      actNodeId: world.actNodes[0]!.id,
      novelStore: world.novelStore,
      outlineStore: world.outlineStore,
      worldviewStore: world.worldviewStore,
      characterStore: world.characterStore,
      foreshadowStore: world.foreshadowStore,
    });
    expect(textScript).toHaveLength(0);
    // 本幕无未绑伏笔时，章节 Agent 的 prompt 不含回传清单块
    expect(agentPrompts).toHaveLength(1);
    expect(agentPrompts[0]).not.toContain("未绑登场章的伏笔");
    expect(channel.notifies.some((n) => n.includes("伏笔"))).toBe(false);
    expect(world.foreshadowStore.listForeshadows(NOVEL_ID)).toHaveLength(0);
  });

  test("确认门通道关闭：UserAbortedError 中止规划", async () => {
    const world = await seed();
    textScript = [[[{ tool: "save_chapters", args: chapterPlanFixture }]]];
    const channel = new FakeChannel([null]);
    await expect(
      planActChapters({
        channel,
        novelId: NOVEL_ID,
        actNodeId: world.actNodes[0]!.id,
        novelStore: world.novelStore,
        outlineStore: world.outlineStore,
        worldviewStore: world.worldviewStore,
        characterStore: world.characterStore,
        foreshadowStore: world.foreshadowStore,
      }),
    ).rejects.toBeInstanceOf(UserAbortedError);
  });
});


test("确认后部分建卡失败：重开库恢复复用规划、节点与原始伏笔绑定清单", async () => {
  const world = await seed();
  const actNodeId = world.actNodes[0]!.id;
  const first = world.foreshadowStore.addForeshadow(NOVEL_ID, {
    surfaceAction: "旧线索", hiddenTruth: "旧真相", attentionLevel: 3, recoveryStatus: "unrecovered",
  }, actNodeId);
  const fixture = {
    ...chapterPlanFixture,
    newCharacters: [...chapterPlanFixture.newCharacters, { tempId: "N2", name: "苏晚", description: "盟友" }],
    chapters: chapterPlanFixture.chapters.map((chapter, index) => index === 1 ? {
      ...chapter, characters: [...chapter.characters, { characterRef: { kind: "new", tempId: "N2" }, role: "盟友" }],
    } : chapter),
    newForeshadows: [{ surfaceAction: "新线索", hiddenTruth: "新真相", attentionLevel: 4,
      characterRefs: [{ kind: "new", tempId: "N2" }], chapterName: "第二章·来客", recoveryPlan: [{ actName: "第1幕", chapterNames: ["第三章·破晓"] }] }],
    foreshadowBindings: [{ index: 1, chapterName: "第一章·雨夜" }],
  };
  textScript = [
    [[{ tool: "save_chapters", args: fixture }]],
    [[{ tool: "save_character", args: autoCard }, { tool: "模拟中断", args: {} }]],
  ];
  let runId = "";
  const options = { ...world, novelId: NOVEL_ID, actNodeId, onRun: (run: { id: string }) => { runId = run.id; } };
  await expect(planActChapters({ ...options, channel: new FakeChannel([true]) })).rejects.toThrow("模拟中断");
  const chapterIds = world.outlineStore.listOutlineNodes(NOVEL_ID).filter((n) => n.node.type === "chapter").map((n) => n.id);
  expect(chapterIds).toHaveLength(3);
  expect(world.characterStore.listCharacters(NOVEL_ID)).toHaveLength(2);
  closeDb();
  const db = openDatabase(join(tempDir, "test.db"));
  closeDb = () => db.close();
  const channel = new FakeChannel([]);
  textScript = [[[{ tool: "save_character", args: { ...autoCard, tempId: "N2", basicInfo: { name: "苏晚" } } }]]];
  const result = await planActChapters({
    novelId: NOVEL_ID, actNodeId, resumeRunId: runId, channel,
    novelStore: new NovelStore(db), outlineStore: new OutlineStore(db), worldviewStore: new WorldviewStore(db),
    characterStore: new CharacterStore(db), foreshadowStore: new ForeshadowStore(db), locationStore: new LocationStore(db),
  });
  expect(result.chapterCount).toBe(3);
  expect(channel.calls).toEqual([]);
  const chapters = new OutlineStore(db).listOutlineNodes(NOVEL_ID).filter((n) => n.node.type === "chapter");
  expect(chapters.map((n) => n.id)).toEqual(chapterIds);
  expect(chapters.every((n) => n.node.characterIds !== null)).toBe(true);
  expect(new CharacterStore(db).listCharacters(NOVEL_ID).map((c) => c.character.basicInfo.name)).toEqual(["林恒", "萧无咎", "苏晚"]);
  const fs = new ForeshadowStore(db).listForeshadows(NOVEL_ID);
  expect(fs).toHaveLength(2);
  expect(fs.find((f) => f.id === first.id)?.foreshadow.appearChapterId).toBe(chapterIds[0]);
  expect(fs.find((f) => f.foreshadow.surfaceAction === "新线索")?.foreshadow.appearChapterId).toBe(chapterIds[1]);
  expect(textScript).toHaveLength(0);
});

test("伏笔块中断整体回滚，恢复后只创建一次且完成运行可重复读取", async () => {
  const world = await seed();
  const actNodeId = world.actNodes[0]!.id;
  const fixture = { ...noNewCastFixture, newForeshadows: ["甲", "乙"].map((label) => ({
    surfaceAction: label, hiddenTruth: `${label}真相`, attentionLevel: 4,
    characterRefs: [{ kind: "existing", characterId: "LIN_ID" }], chapterName: "第一章·雨夜", recoveryPlan: [{ actName: "第1幕", chapterNames: ["第三章·破晓"] }],
  })) };
  textScript = [[[{ tool: "save_chapters", args: fixture }]]];
  const original = world.foreshadowStore.addForeshadow.bind(world.foreshadowStore);
  let count = 0;
  world.foreshadowStore.addForeshadow = (...args: Parameters<typeof original>) => {
    if (++count === 2) throw new Error("伏笔写入失败");
    return original(...args);
  };
  let runId = "";
  const options = { ...world, novelId: NOVEL_ID, actNodeId, onRun: (run: { id: string }) => { runId = run.id; } };
  await expect(planActChapters({ ...options, channel: new FakeChannel([true]) })).rejects.toThrow("伏笔写入失败");
  expect(world.foreshadowStore.listForeshadows(NOVEL_ID)).toHaveLength(0);
  world.foreshadowStore.addForeshadow = original;
  const channel = new FakeChannel([]);
  const result = await planActChapters({ ...options, resumeRunId: runId, channel });
  expect(world.foreshadowStore.listForeshadows(NOVEL_ID)).toHaveLength(2);
  expect(await planActChapters({ ...options, resumeRunId: runId, channel })).toEqual(result);
  expect(world.outlineStore.listOutlineNodes(NOVEL_ID).filter((n) => n.node.type === "chapter")).toHaveLength(3);
  expect(channel.calls).toEqual([]);
});


test("恢复时大纲已换版本：拒绝把旧规划及伏笔挂到新版", async () => {
  const world = await seed();
  const options = { ...world, novelId: NOVEL_ID, actNodeId: world.actNodes[0]!.id };
  let runId = "";
  textScript = [
    [[{ tool: "save_chapters", args: chapterPlanFixture }]],
    [[{ tool: "模拟中断", args: {} }]],
  ];
  await expect(planActChapters({ ...options, channel: new FakeChannel([true]),
    onRun: (run) => { runId = run.id; },
  })).rejects.toThrow("模拟中断");
  const newTree = world.outlineStore.saveOutlineTreeNewVersion(NOVEL_ID, partsFixture);
  const channel = new FakeChannel([]);
  await expect(planActChapters({ ...options, channel, resumeRunId: runId })).rejects.toThrow("大纲版本已变更");
  expect(channel.calls).toEqual([]);
  expect(world.outlineStore.listOutlineNodes(NOVEL_ID, { currentOnly: true }).map((n) => n.id)).toEqual(newTree.map((n) => n.id));
  expect(world.characterStore.listCharacters(NOVEL_ID)).toHaveLength(1);
});

test("恢复保留用户在中断期间编辑的伏笔绑定，原序号仍绑定原伏笔", async () => {
  const world = await seed();
  const actNodeId = world.actNodes[1]!.id;
  const prologue = world.outlineStore.saveChapters(NOVEL_ID, world.actNodes[0]!.id, [
    { name: "序章", summary: "故事开场" },
  ])[0]!;
  const edited = world.foreshadowStore.addForeshadow(NOVEL_ID, {
    surfaceAction: "用户维护的线索", hiddenTruth: "旧真相", attentionLevel: 3, recoveryStatus: "unrecovered",
  }, actNodeId, actNodeId);
  const untouched = world.foreshadowStore.addForeshadow(NOVEL_ID, {
    surfaceAction: "另一条未绑线索", hiddenTruth: "另一真相", attentionLevel: 3, recoveryStatus: "unrecovered",
  }, actNodeId);
  textScript = [
    [[{ tool: "save_chapters", args: {
      ...chapterPlanFixture,
      foreshadowBindings: [
        { index: 1, chapterName: "第二章·来客" },
        { index: 2, chapterName: "第一章·雨夜" },
      ],
      foreshadowRecoverBindings: [{ index: 1, chapterName: "第三章·破晓" }],
    } }]],
    [[{ tool: "模拟中断", args: {} }]],
  ];
  let runId = "";
  const options = { ...world, novelId: NOVEL_ID, actNodeId, onRun: (run: { id: string }) => { runId = run.id; } };
  await expect(planActChapters({ ...options, channel: new FakeChannel([true]) })).rejects.toThrow("模拟中断");
  const firstChapter = world.outlineStore.listOutlineNodes(NOVEL_ID).find((n) => n.node.name === "第一章·雨夜")!;
  world.foreshadowStore.updateForeshadow(edited.id, {
    appearChapterId: prologue.id, recoverChapterIds: [firstChapter.id],
  });
  textScript = [[[{ tool: "save_character", args: autoCard }]]];
  const channel = new FakeChannel([]);
  await planActChapters({ ...options, resumeRunId: runId, channel });
  expect(world.foreshadowStore.getForeshadow(edited.id)?.foreshadow).toMatchObject({
    appearChapterId: prologue.id, recoverChapterIds: [firstChapter.id],
  });
  expect(world.foreshadowStore.getForeshadow(untouched.id)?.foreshadow.appearChapterId).toBe(firstChapter.id);
  expect(channel.calls).toEqual([]);
  expect(channel.notifies.some((line) => line.includes("已被编辑") && line.includes("用户维护的线索"))).toBe(true);
});


test("确认前拒绝遗漏和非法伏笔计划，修订完整后只询问一次并获得全书大纲上下文", async () => {
  const world = await seed();
  const actNodeId = world.actNodes[1]!.id;
  const priorChapter = world.outlineStore.saveChapters(NOVEL_ID, world.actNodes[0]!.id, [{ name: "序章", summary: "既有章节概述" }])[0]!;
  world.foreshadowStore.addForeshadow(NOVEL_ID, {
    surfaceAction: "本幕登场", hiddenTruth: "真相", attentionLevel: 4, recoveryStatus: "unrecovered",
  }, actNodeId);
  world.foreshadowStore.addForeshadow(NOVEL_ID, {
    surfaceAction: "本幕回收", hiddenTruth: "回收真相", attentionLevel: 7, recoveryStatus: "unrecovered", appearChapterId: priorChapter.id,
  }, world.actNodes[0]!.id, actNodeId);
  const valid = { ...noNewCastFixture,
    foreshadowBindings: [{ index: 1, chapterName: "第一章·雨夜" }],
    foreshadowRecoverBindings: [{ index: 1, chapterName: "第三章·破晓" }],
  };
  const newFs = { surfaceAction: "新线索", hiddenTruth: "真相", attentionLevel: 9,
    characterRefs: [{ kind: "existing", characterId: "LIN_ID" }], chapterName: "第一章·雨夜",
    recoveryPlan: [{ actName: "第2幕", chapterNames: ["第三章·破晓"] }],
  };
  const invalid = [
    { ...valid, foreshadowBindings: [] },
    { ...valid, foreshadowRecoverBindings: [] },
    { ...valid, foreshadowBindings: [{ index: 1, chapterName: "虚构章" }] },
    { ...valid, foreshadowRecoverBindings: [{ index: 9, chapterName: "第三章·破晓" }] },
    { ...valid, newForeshadows: [{ ...newFs, recoveryPlan: [{ actName: "第1幕", chapterNames: ["序章"] }] }] },
    { ...valid, newForeshadows: [{ ...newFs, recoveryPlan: [{ actName: "第2幕", chapterNames: ["第一章·雨夜"] }] }] },
    { ...valid, newForeshadows: [{ ...newFs, recoveryPlan: [{ actName: "不存在的幕", chapterNames: [] }] }] },
  ];
  toolResults = [];
  agentPrompts = [];
  textScript = [[...invalid.map((args) => [{ tool: "save_chapters", args }]), [{ tool: "save_chapters", args: valid }]]];
  const channel = new FakeChannel([true]);
  await planActChapters({ ...world, novelId: NOVEL_ID, actNodeId, channel });
  expect(channel.calls.map((call) => call.method)).toEqual(["askConfirm"]);
  expect(toolResults.slice(0, invalid.length).every((result) => (result as { ok: boolean; error?: string }).ok === false
    && typeof (result as { error?: string }).error === "string")).toBe(true);
  expect(agentPrompts[0]).toContain("全书大纲");
  expect(agentPrompts[0]).toContain("既有章节概述");
  expect(agentPrompts[0]).toContain("第1幕");
  expect(agentPrompts[0]).toContain("第2幕");
});

test("未确认的旧planning-context恢复时补齐最新全书幕章，已有后幕真实章可用于新增回收计划", async () => {
  const world = await seed();
  const actNodeId = world.actNodes[0]!.id;
  let runId = "";
  const options = { ...world, novelId: NOVEL_ID, actNodeId, onRun: (run: { id: string }) => { runId = run.id; } };
  textScript = [[[{ tool: "save_chapters", args: noNewCastFixture }]]];
  await expect(planActChapters({ ...options, channel: new FakeChannel([null]) })).rejects.toBeInstanceOf(UserAbortedError);
  const { WorkflowInstanceStore } = await import("../state/workflow-instance-store");
  const instances = new WorkflowInstanceStore(world.novelStore.database);
  // context 阶段只缓存稳定的规划上下文，不固化全书幕章（恢复时重新读取）
  expect((instances.require(runId).result as Record<string, unknown>).context).not.toHaveProperty("fullOutline");
  // 章节方案未确认：没有 chapter-plan 子实例的 propose 结果
  const planChild = instances.listChildren(runId).find((child) => child.kind === "chapter-plan");
  expect(planChild?.result ?? null).toBeNull();
  const futureChapter = world.outlineStore.saveChapters(NOVEL_ID, world.actNodes[1]!.id, [{ name: "后幕已规划章", summary: "新补入的后幕剧情概述" }])[0]!;
  agentPrompts = [];
  textScript = [[[{ tool: "save_chapters", args: { ...noNewCastFixture, newForeshadows: [{
    surfaceAction: "交给后幕的线索", hiddenTruth: "后幕揭示", attentionLevel: 8,
    characterRefs: [{ kind: "existing", characterId: "LIN_ID" }], chapterName: "第二章·来客",
    recoveryPlan: [{ actName: "第2幕", chapterNames: ["后幕已规划章"] }],
  }] } }]]];
  const channel = new FakeChannel([true]);
  await planActChapters({ ...options, resumeRunId: runId, channel });
  expect(agentPrompts[0]).toContain("新补入的后幕剧情概述");
  expect(agentPrompts[0]!.indexOf('"name": "第1幕"')).toBeLessThan(agentPrompts[0]!.indexOf('"name": "第2幕"'));
  expect(channel.calls.map((call) => call.method)).toEqual(["askConfirm"]);
  expect(world.foreshadowStore.listForeshadows(NOVEL_ID).find((f) => f.foreshadow.surfaceAction === "交给后幕的线索")?.foreshadow.recoverChapterIds).toEqual([futureChapter.id]);
});

test("多幕待回收清单提示全部回收幕：前幕阶段推进，最后计划幕才完整揭露", async () => {
  const world = await seed();
  const firstAct = world.actNodes[0]!.id;
  const lastAct = world.actNodes[1]!.id;
  const foreshadow = world.foreshadowStore.addForeshadow(NOVEL_ID, {
    surfaceAction: "多幕追踪的玉佩", hiddenTruth: "玉佩标记了真正继承人", attentionLevel: 9, recoveryStatus: "unrecovered",
  }, firstAct, [firstAct, lastAct]);
  const firstPlan = { ...noNewCastFixture,
    foreshadowBindings: [{ index: 1, chapterName: "第一章·雨夜" }],
    foreshadowRecoverBindings: [{ index: 1, chapterName: "第三章·破晓" }],
  };
  textScript = [[[{ tool: "save_chapters", args: firstPlan }]]];
  agentPrompts = [];
  await planActChapters({ ...world, novelId: NOVEL_ID, actNodeId: firstAct, channel: new FakeChannel([true]) });
  expect(agentPrompts[0]).toContain("全部回收幕：第1幕 → 第2幕");
  expect(agentPrompts[0]).toContain("本幕：阶段回收，推进线索并保留核心真相");
  expect(world.foreshadowStore.listUnrecoveredByAct(NOVEL_ID, lastAct).map((item) => item.id)).toContain(foreshadow.id);
  textScript = [[[{ tool: "save_chapters", args: { ...noNewCastFixture,
    foreshadowRecoverBindings: [{ index: 1, chapterName: "第三章·破晓" }],
  } }]]];
  agentPrompts = [];
  await planActChapters({ ...world, novelId: NOVEL_ID, actNodeId: lastAct, channel: new FakeChannel([true]) });
  expect(agentPrompts[0]).toContain("全部回收幕：第1幕 → 第2幕");
  expect(agentPrompts[0]).toContain("本幕：最终回收幕，完整揭露核心真相");
  expect(world.foreshadowStore.getForeshadow(foreshadow.id)?.foreshadow.recoverChapterIds).toHaveLength(2);
});

test("A确认回收B留空后建卡失败，B先完成规划，恢复A自动细化真实回收章并再次确认", async () => {
  const world = await seed();
  const firstAct = world.actNodes[0]!.id;
  const laterAct = world.actNodes[1]!.id;
  let runId = "";
  const options = { ...world, novelId: NOVEL_ID, actNodeId: firstAct, onRun: (run: { id: string }) => { runId = run.id; } };
  const originalForeshadow = {
    surfaceAction: "跨幕迟回收的信物", hiddenTruth: "信物指向失散血亲", attentionLevel: 8,
    characterRefs: [{ kind: "existing", characterId: world.characterStore.listCharacters(NOVEL_ID)[0]!.id }], chapterName: "第一章·雨夜", recoveryPlan: [{ actName: "第2幕", chapterNames: [] }],
  };
  textScript = [
    [[{ tool: "save_chapters", args: { ...chapterPlanFixture, newForeshadows: [originalForeshadow] } }]],
    [[{ tool: "模拟中断", args: {} }]],
  ];
  await expect(planActChapters({ ...options, channel: new FakeChannel([true]) })).rejects.toThrow("模拟中断");
  const firstChapterIds = world.outlineStore.listOutlineNodes(NOVEL_ID).filter((n) => n.node.parentId === firstAct).map((n) => n.id);
  textScript = [[[{ tool: "save_chapters", args: noNewCastFixture }]]];
  await planActChapters({ ...world, novelId: NOVEL_ID, actNodeId: laterAct, channel: new FakeChannel([true]) });
  const laterChapterIds = world.outlineStore.listOutlineNodes(NOVEL_ID).filter((n) => n.node.parentId === laterAct).map((n) => n.id);
  textScript = [
    [[{ tool: "save_character", args: autoCard }]],
    [[{ tool: "save_foreshadow_recoveries", args: { recoveries: [
      { foreshadowIndex: 1, actName: "第2幕", chapterNames: ["第二章·来客"] },
    ] } }]],
  ];
  const channel = new FakeChannel([true]);
  const addForeshadow = world.foreshadowStore.addForeshadow.bind(world.foreshadowStore);
  world.foreshadowStore.addForeshadow = () => { throw new Error("细化确认后数据库失败"); };
  await expect(planActChapters({ ...options, resumeRunId: runId, channel })).rejects.toThrow("细化确认后数据库失败");
  const { WorkflowInstanceStore } = await import("../state/workflow-instance-store");
  const instances = new WorkflowInstanceStore(world.novelStore.database);
  const planChild = instances.listChildren(runId).find((child) => child.kind === "chapter-plan");
  expect((planChild?.result as { delivery?: { newForeshadows: unknown[] } })?.delivery?.newForeshadows)
    .toEqual([originalForeshadow]);
  // 已接纳的细化结果保存在 refine-recoveries 子实例的 delivery 里
  const refineChild = instances.listChildren(runId).find((child) => child.kind === "refine-recoveries");
  expect((refineChild?.result as { delivery?: unknown })?.delivery).toMatchObject([{
    recoveryPlan: [{ actName: "第2幕", chapterNames: ["第二章·来客"] }],
  }]);
  world.foreshadowStore.addForeshadow = addForeshadow;
  const finalChannel = new FakeChannel([]);
  await planActChapters({ ...options, resumeRunId: runId, channel: finalChannel });
  expect(finalChannel.calls).toEqual([]);
  const row = world.foreshadowStore.listForeshadows(NOVEL_ID).find((f) => f.foreshadow.surfaceAction === originalForeshadow.surfaceAction);
  expect(row).toBeDefined();
  expect(row?.foreshadow.recoverChapterIds).toEqual([laterChapterIds[1]!]);
  expect(row?.foreshadow.hiddenTruth).toBe(originalForeshadow.hiddenTruth);
  expect(world.outlineStore.listOutlineNodes(NOVEL_ID).filter((n) => n.node.parentId === firstAct).map((n) => n.id)).toEqual(firstChapterIds);
  expect(world.outlineStore.listOutlineNodes(NOVEL_ID).filter((n) => n.node.parentId === laterAct).map((n) => n.id)).toEqual(laterChapterIds);
  expect(channel.calls.map((call) => call.method)).toEqual(["askConfirm"]);
  expect(channel.views[0]).toMatchObject({ kind: "chapter-plan", newForeshadows: [{
    ...originalForeshadow, recoveryPlan: [{ actName: "第2幕", chapterNames: ["第二章·来客"] }],
  }] });
  expect(textScript).toHaveLength(0);
});

test("B未确认时失败、A随后新增回收B的伏笔，B恢复刷新清单并先拒绝遗漏再确认", async () => {
  const world = await seed();
  const firstAct = world.actNodes[0]!.id;
  const laterAct = world.actNodes[1]!.id;
  let runId = "";
  const options = { ...world, novelId: NOVEL_ID, actNodeId: laterAct, onRun: (run: { id: string }) => { runId = run.id; } };
  textScript = [[[{ tool: "模拟中断", args: {} }]]];
  await expect(planActChapters({ ...options, channel: new FakeChannel([]) })).rejects.toThrow("模拟中断");
  textScript = [[[{ tool: "save_chapters", args: { ...noNewCastFixture, newForeshadows: [{
    surfaceAction: "A新加的线索", hiddenTruth: "B揭晓", attentionLevel: 5, characterRefs: [{ kind: "existing", characterId: "LIN_ID" }],
    chapterName: "第一章·雨夜", recoveryPlan: [{ actName: "第2幕", chapterNames: [] }],
  }] } }]]];
  await planActChapters({ ...world, novelId: NOVEL_ID, actNodeId: firstAct, channel: new FakeChannel([true]) });
  const fs = world.foreshadowStore.listForeshadows(NOVEL_ID)[0]!;
  toolResults = [];
  agentPrompts = [];
  textScript = [[
    [{ tool: "save_chapters", args: noNewCastFixture }],
    [{ tool: "save_chapters", args: { ...noNewCastFixture,
      foreshadowRecoverBindings: [{ index: 1, chapterName: "第三章·破晓" }],
    } }],
  ]];
  const channel = new FakeChannel([true]);
  await planActChapters({ ...options, resumeRunId: runId, channel });
  expect(toolResults[0]).toMatchObject({ ok: false });
  expect(agentPrompts[0]).toContain("A新加的线索");
  expect(channel.calls.map((call) => call.method)).toEqual(["askConfirm"]);
  const recoveryChapter = world.outlineStore.listOutlineNodes(NOVEL_ID).find((n) => n.node.parentId === laterAct && n.node.name === "第三章·破晓")!;
  expect(world.foreshadowStore.getForeshadow(fs.id)?.foreshadow.recoverChapterIds).toEqual([recoveryChapter.id]);
});

test("建章事务内记录章节 ID 失败：整批章节回滚，恢复后只建一次并完成绑定", async () => {
  const world = await seed();
  const options = { ...world, novelId: NOVEL_ID, actNodeId: world.actNodes[0]!.id };
  textScript = [[[{ tool: "save_chapters", args: noNewCastFixture }]]];
  // 建章之后、同一事务提交前注入一次失败：章节与阶段结果必须整体回滚，
  // 否则恢复时会再建一批并撞「同父级 sort 已被占用」
  const saveChapters = world.outlineStore.saveChapters.bind(world.outlineStore);
  let injected = false;
  world.outlineStore.saveChapters = (...args: Parameters<typeof saveChapters>) => {
    const nodes = saveChapters(...args);
    if (!injected) {
      injected = true;
      throw new Error("模拟：建章提交后阶段写入失败");
    }
    return nodes;
  };
  let runId = "";
  const chapterCount = () => world.outlineStore.listOutlineNodes(NOVEL_ID, { currentOnly: true })
    .filter((n) => n.node.type === "chapter").length;
  await expect(planActChapters({ ...options, channel: new FakeChannel([true]), onRun: (run: { id: string }) => { runId = run.id; } }))
    .rejects.toThrow("模拟：建章提交后阶段写入失败");
  expect(chapterCount()).toBe(0);
  world.outlineStore.saveChapters = saveChapters;

  // 恢复：重新建章一次，后续地点/建卡/绑定照常完成
  const resumed = new FakeChannel([]);
  const result = await planActChapters({ ...options, channel: resumed, resumeRunId: runId });
  expect(result.chapterCount).toBe(3);
  expect(resumed.calls).toEqual([]);
  expect(chapterCount()).toBe(3);
  const chapters = world.outlineStore.listOutlineNodes(NOVEL_ID, { currentOnly: true })
    .filter((n) => n.node.type === "chapter");
  expect(chapters.every((n) => n.node.characterIds !== null)).toBe(true);
});

test("细化轮次提交后失败、后续幕再规划：恢复继续新一轮细化，不重复已完成轮次", async () => {
  // 三幕：A 的伏笔计划在 B、C 两个后续幕留空回收章
  const world = await seed();
  const third = world.outlineStore.addOutlineNode(NOVEL_ID, {
    type: "act", name: "第3幕", summary: "第3幕梗概", keyPlotPoints: ["第3幕情节点"], sort: 3, parentId: world.partNodeId,
  });
  const [actA, actB] = world.actNodes;
  const options = { ...world, novelId: NOVEL_ID, actNodeId: actA!.id };
  let runId = "";
  const onRun = (run: { id: string }) => { runId = run.id; };
  const foreshadow = {
    surfaceAction: "跨幕迟回收的信物", hiddenTruth: "信物指向失散血亲", attentionLevel: 8,
    characterRefs: [{ kind: "existing", characterId: "LIN_ID" }], chapterName: "第一章·雨夜",
    recoveryPlan: [{ actName: "第2幕", chapterNames: [] }, { actName: "第3幕", chapterNames: [] }],
  };
  // 1) A 首次运行：确认后自动建卡中断
  textScript = [
    [[{ tool: "save_chapters", args: { ...chapterPlanFixture, newForeshadows: [foreshadow] } }]],
    [[{ tool: "模拟中断", args: {} }]],
  ];
  await expect(planActChapters({ ...options, channel: new FakeChannel([true]), onRun })).rejects.toThrow("模拟中断");
  // 2) B 先规划
  textScript = [[[{ tool: "save_chapters", args: noNewCastFixture }]]];
  await planActChapters({ ...world, novelId: NOVEL_ID, actNodeId: actB!.id, channel: new FakeChannel([true]) });
  // 3) A 恢复：补卡 → 第 2 幕细化完成 → 伏笔入库失败（阶段 refine_recoveries 已提交，foreshadows 未提交）
  textScript = [
    [[{ tool: "save_character", args: autoCard }]],
    [[{ tool: "save_foreshadow_recoveries", args: { recoveries: [
      { foreshadowIndex: 1, actName: "第2幕", chapterNames: ["第二章·来客"] },
    ] } }]],
  ];
  const addForeshadow = world.foreshadowStore.addForeshadow.bind(world.foreshadowStore);
  world.foreshadowStore.addForeshadow = () => { throw new Error("模拟：伏笔入库失败"); };
  await expect(planActChapters({ ...options, channel: new FakeChannel([true]), resumeRunId: runId }))
    .rejects.toThrow("模拟：伏笔入库失败");
  world.foreshadowStore.addForeshadow = addForeshadow;
  const { WorkflowInstanceStore } = await import("../state/workflow-instance-store");
  const instances = new WorkflowInstanceStore(world.novelStore.database);
  expect(instances.listChildren(runId).filter((c) => c.kind === "refine-recoveries").map((c) => c.callKey)).toEqual(["round-0"]);
  // 4) C 也规划完成（此时第 3 幕已有真实章）
  textScript = [[[{ tool: "save_chapters", args: noNewCastFixture }]]];
  await planActChapters({ ...world, novelId: NOVEL_ID, actNodeId: third.id, channel: new FakeChannel([true]) });
  // 5) A 再次恢复：必须为第 3 幕发起新一轮细化（旧实现会因阶段缓存命中而不建子实例，循环不收敛）
  textScript = [[[{ tool: "save_foreshadow_recoveries", args: { recoveries: [
    { foreshadowIndex: 1, actName: "第3幕", chapterNames: ["第二章·来客"] },
  ] } }]]];
  const channel = new FakeChannel([true]);
  const result = await planActChapters({ ...options, channel, resumeRunId: runId });
  expect(result.chapterCount).toBe(3);
  expect(channel.calls.map((call) => call.method)).toEqual(["askConfirm"]);
  expect(textScript).toHaveLength(0);
  expect(instances.listChildren(runId).filter((c) => c.kind === "refine-recoveries").map((c) => c.callKey))
    .toEqual(["round-0", "round-1"]);
  const thirdChapters = world.outlineStore.listOutlineNodes(NOVEL_ID, { currentOnly: true })
    .filter((n) => n.node.parentId === third.id);
  const chosen = thirdChapters.find((n) => n.node.name === "第二章·来客")!;
  const row = world.foreshadowStore.listForeshadows(NOVEL_ID)
    .find((f) => f.foreshadow.surfaceAction === foreshadow.surfaceAction);
  // 两轮细化结果合并：第 2 幕与第 3 幕各自的真实回收章都在
  expect(row?.foreshadow.recoverChapterIds).toHaveLength(2);
  expect(row?.foreshadow.recoverChapterIds).toContain(chosen.id);
});

test("林衡与沈砚：归并称谓、绑定事务中断、恢复后章卡与伏笔共用真实身份", async () => {
  const world = await seed();
  const db = world.novelStore.database;
  const lin = world.characterStore.addCharacter(NOVEL_ID, {
    ...autoCard, basicInfo: { name: "林衡" }, core: { ...autoCard.core, narrativeRole: "掌门" },
  });
  const existing = { kind: "existing", characterId: lin.id };
  const shen = { kind: "new", tempId: "N1" };
  const alias = { kind: "new", tempId: "N2" };
  const args = {
    ...noNewCastFixture,
    newCharacters: [{ tempId: "N1", name: "沈砚", description: "送信人" }, { tempId: "N2", name: "林掌门", description: "蒙面人" }],
    chapters: [
      { name: "来信", summary: "林掌门蒙面试探徒弟", characters: [
        { characterRef: existing, role: "试探" }, { characterRef: alias, role: "蒙面" }, { characterRef: shen, role: "送信" },
      ] },
      { name: "落款", summary: "沈砚道出真相", characters: [{ characterRef: shen, role: "承认伪造信件" }] },
    ],
    newForeshadows: [{ surfaceAction: "旧折痕", hiddenTruth: "伪造的信", attentionLevel: 4,
      characterRefs: [shen, alias], chapterName: "来信", recoveryPlan: [{ actName: "第1幕", chapterNames: ["落款"] }] }],
  };
  const invalid = { ...args, newForeshadows: [{ ...args.newForeshadows[0], characterRefs: [{ kind: "new", tempId: "未知" }] }] };
  textScript = [
    [[{ tool: "save_chapters", args: invalid }, { tool: "save_chapters", args }]],
    [[{ tool: "save_character", args: { ...autoCard, basicInfo: { name: "沈砚" } } }]],
  ];
  let runId = "";
  const options = { ...world, novelId: NOVEL_ID, actNodeId: world.actNodes[0]!.id, onRun: (run: { id: string }) => { runId = run.id; } };
  const channel = new FakeChannel([false, "归并「林掌门」", "2. 林衡 · 掌门", "蒙面试探", true]);
  db.exec("CREATE TRIGGER stop_cast BEFORE INSERT ON chapter_characters WHEN NEW.sort=2 BEGIN SELECT RAISE(ABORT,'中断绑定'); END");
  await expect(planActChapters({ ...options, channel })).rejects.toThrow("中断绑定");
  expect(channel.views).toHaveLength(2);
  expect(channel.views[1]).toMatchObject({ newCharacters: [args.newCharacters[0]], newForeshadows: [{ characterRefs: [shen, existing] }] });
  expect(db.query("SELECT * FROM chapter_characters").all()).toEqual([]);
  const saved = world.characterStore.planned(NOVEL_ID, runId, "N1")!;
  expect(saved.character.basicInfo.name).toBe("沈砚");
  db.exec("DROP TRIGGER stop_cast");
  await planActChapters({ ...options, channel: new FakeChannel([]), resumeRunId: runId });
  const { buildNovelDetail } = await import("../query");
  const detail = buildNovelDetail(db, NOVEL_ID);
  const chapters = detail.outlineNodes.filter(n => n.type === "chapter");
  expect(chapters.map(n => n.cast)).toEqual([
    [{ characterId: lin.id, name: "林衡", role: "蒙面试探" }, { characterId: saved.id, name: "沈砚", role: "送信" }],
    [{ characterId: saved.id, name: "沈砚", role: "承认伪造信件" }],
  ]);
  expect(detail.characters).toHaveLength(3);
  expect(world.foreshadowStore.listForeshadows(NOVEL_ID)[0]?.foreshadow.characterIds).toEqual([saved.id, lin.id]);
  world.outlineStore.saveOutlineTreeNewVersion(NOVEL_ID, partsFixture);
  expect(world.outlineStore.getOutlineNode(chapters[0]!.id)?.node.cast).toEqual(chapters[0]!.cast);
  db.query("DELETE FROM outlines WHERE id=?").run(chapters[0]!.id);
  expect(db.query("SELECT * FROM chapter_characters").all()).toHaveLength(1);
  world.novelStore.deleteNovel(NOVEL_ID);
  expect(db.query("SELECT * FROM chapter_characters").all()).toEqual([]);
  expect(db.query("SELECT * FROM planned_characters").all()).toEqual([]);
});

test("确认后被另一流程抢先建同名卡：暂停无映射，改名复核后中断不再重问", async () => {
  const world = await seed();
  const options = { ...world, novelId: NOVEL_ID, actNodeId: world.actNodes[0]!.id };
  const channel = new FakeChannel([true, "暂停"]);
  const confirm = channel.askConfirm.bind(channel);
  channel.askConfirm = async (...args) => {
    const answer = await confirm(...args);
    world.characterStore.addCharacter(NOVEL_ID, autoCard);
    return answer;
  };
  const args = structuredClone(chapterPlanFixture);
  args.chapters[1]!.summary = "萧无咎进门";
  args.chapters[1]!.characters[1]!.role = "萧无咎递信";
  textScript = [[[{ tool: "save_chapters", args: { ...args, newForeshadows: [{
    surfaceAction: "萧无咎递信", hiddenTruth: "萧无咎伪造信件", attentionLevel: 4,
    characterRefs: [{ kind: "new", tempId: "N1" }], chapterName: "第二章·来客",
    recoveryPlan: [{ actName: "第1幕", chapterNames: ["第三章·破晓"] }],
  }] } }]]];
  let runId = "";
  await expect(planActChapters({ ...options, channel, onRun: run => { runId = run.id; } })).rejects.toThrow("同名角色待处理");
  expect(world.characterStore.planned(NOVEL_ID, runId, "N1")).toBeNull();
  const db = world.novelStore.database;
  db.exec("CREATE TRIGGER stop_update BEFORE UPDATE OF summary ON outlines BEGIN SELECT RAISE(ABORT,'规划更新失败'); END");
  const rename = () => new FakeChannel(["另取姓名", "萧远", true]);
  await expect(planActChapters({ ...options, resumeRunId: runId, channel: rename() })).rejects.toThrow("规划更新失败");
  expect(world.characterStore.approvedName(runId, "N1")).toBeUndefined();
  db.exec("DROP TRIGGER stop_update");
  const approved = rename();
  textScript = [[[{ tool: "模拟中断", args: {} }]]];
  await expect(planActChapters({ ...options, resumeRunId: runId, channel: approved })).rejects.toThrow("模拟中断");
  expect(approved.calls.at(-1)?.prompt).toContain("萧远伪造信件");
  expect(agentPrompts.at(-1)).toContain("萧远（拟新增） · 萧远递信");
  textScript = [[[{ tool: "save_character", args: { ...autoCard, basicInfo: { name: "萧远" } } }]]];
  const resumed = new FakeChannel([]);
  await planActChapters({ ...options, resumeRunId: runId, channel: resumed });
  expect(world.characterStore.planned(NOVEL_ID, runId, "N1")?.character.basicInfo.name).toBe("萧远");
  expect(agentPrompts.at(-1)).not.toContain("萧无咎（拟新增）");
  expect(resumed.notifies.join(" ")).toContain("本次章节规划新增 1 个角色已自动入库：萧远");
  const chapter = world.outlineStore.listOutlineNodes(NOVEL_ID).find(n => n.node.name === "第二章·来客")!;
  expect(chapter.node.summary).toBe("萧远进门");
  expect(chapter.node.cast?.[1]).toMatchObject({ name: "萧远", role: "萧远递信" });
  expect(world.foreshadowStore.listForeshadows(NOVEL_ID)[0]?.foreshadow.hiddenTruth).toBe("萧远伪造信件");
});

test("确认后选用同名已有角色，通报复用并跳过补卡", async () => {
  const world = await seed();
  const channel = new FakeChannel([true, "使用已有角色"]);
  const confirm = channel.askConfirm.bind(channel);
  channel.askConfirm = async (...args) => {
    const answer = await confirm(...args);
    world.characterStore.addCharacter(NOVEL_ID, autoCard);
    return answer;
  };
  textScript = [[[{ tool: "save_chapters", args: chapterPlanFixture }]]];
  await planActChapters({ ...world, novelId: NOVEL_ID, actNodeId: world.actNodes[0]!.id, channel });
  expect(channel.notifies).toContain("已复用角色：萧无咎");
  expect(channel.notifies.join(" ")).not.toContain("个角色已自动入库");
  expect(world.characterStore.listCharacters(NOVEL_ID)).toHaveLength(2);
});
