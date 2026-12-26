import { modelMessageSchema } from "ai";
import { afterAll, describe, expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// store / channel 不依赖 'ai'，可静态导入；被测模块（间接引 ai）须在 mock 注册后动态导入
import { openDatabase } from "../state/db";
import type { Database } from "bun:sqlite";
import { NovelStore } from "../state/novel-store";
import { WorldviewStore } from "../state/worldview-store";
import { CharacterStore } from "../state/character-store";
import { OutlineStore } from "../state/outline-store";
import { ForeshadowStore } from "../state/foreshadow-store";
import { LocationStore } from "../state/location-store";
import { PlotDirectionStore } from "../state/plot-direction-store";
import { FakeChannel } from "../ui/fake-channel";
import type { Character, NewCharacterOutline, NewLocation, OutlineNewForeshadow, Worldview } from "@novel/shared";

/**
 * regenerateOutline 集成测试：mock 掉 'ai' 模块（大纲 Agent 的 generateText
 * 按脚本执行 save_outline 确认门），交互经 FakeChannel 脚本化应答，
 * 持久化落在临时目录 SQLite 上——校验路径（小说/世界观/角色）不依赖 LLM。
 */

type ScriptedCall = { tool: string; args: unknown };
type ScriptedTurn = ScriptedCall[];
let textScript: ScriptedTurn[][] = [];
let agentPrompts: string[] = [];

type MockTool = { execute: (input: never, options: unknown) => Promise<unknown> };

const sdkModelMessageSchema = modelMessageSchema;

mock.module("ai", () => ({
  modelMessageSchema: sdkModelMessageSchema,
  tool: (spec: unknown) => spec,
  generateText: async ({ tools, messages }: { tools: Record<string, MockTool>; messages: { content: string }[] }) => {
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
        await t.execute(args as never, { toolCallId: `call_${callIndex++}`, messages: [] });
      }
    }
    return { text: "", steps: turns.map(() => ({})), finishReason: "tool-calls", response: { messages: [] } };
  },
  generateObject: async () => ({ object: undefined }),
  hasToolCall: () => () => false,
  stepCountIs: () => () => false,
}));

const { regenerateOutline } = await import("./regen-outline");

const NOVEL_ID = "dddddddd-3333-7444-8555-666677778888";

const worldviewFixture: Worldview = {
  background: { geography: "九州大陆，灵脉断绝" },
  taboos: ["不可出现现代科技"],
};

const characterFixture = {
  basicInfo: { name: "林恒" },
  core: { desire: "夺回灵脉", fear: "辜负同伴", narrativeRole: "主角" },
  background: "青云市集的散修少年",
  creationPurpose: "承载打破宗门垄断的主线",
  endingDirection: "打破垄断后归隐",
} satisfies Character;

const oldTree = [
  {
    name: "旧一部·风起",
    summary: "旧一部梗概",
    acts: [
      { name: "旧一幕", summary: "旧一幕梗概", keyPlotPoints: ["旧情节点"] },
      { name: "旧二幕", summary: "旧二幕梗概", keyPlotPoints: ["旧情节点"] },
    ],
  },
];

/** 自动创建 Agent 入库「萧无咎」用的完整角色卡（过 characterSchema） */
const autoCard = {
  tempId: "N1",
  basicInfo: { name: "萧无咎", gender: "男" },
  core: { desire: "掌控九州灵脉", fear: "宗门基业毁于己手", narrativeRole: "反派" },
  background: "血宗宗主，靠垄断灵脉崛起",
  creationPurpose: "作为主要反派逼出主角的成长",
  endingDirection: "被主角击败，宗门垄断瓦解",
};

/** 新大纲 fixture：恰好 partCount 部、共 actCount 幕（save_outline 入参 schema 强校验） */
function newOutlineFixture(
  partCount: number,
  actCount: number,
  title = "灵脉遗孤·新版",
  newCharacters: NewCharacterOutline[] = [],
  newForeshadows: OutlineNewForeshadow[] = [],
  newLocations: NewLocation[] = [],
) {
  const perPart = Math.floor(actCount / partCount);
  const remainder = actCount - perPart * partCount;
  return {
    title,
    logline: "散修少年重夺灵脉的新版故事线",
    theme: "破而后立",
    newCharacters,
    newForeshadows,
    newLocations,
    parts: Array.from({ length: partCount }, (_, i) => ({
      name: `新${i + 1}部`,
      summary: `新${i + 1}部梗概`,
      acts: Array.from({ length: perPart + (i < remainder ? 1 : 0) }, (_, j) => ({
        name: `新${i + 1}部·第${j + 1}幕`,
        summary: "新幕梗概",
        keyPlotPoints: ["新情节点"],
      })),
    })),
  };
}

interface Seeded {
  db: Database;
  dir: string;
  novelStore: NovelStore;
  worldviewStore: WorldviewStore;
  characterStore: CharacterStore;
  outlineStore: OutlineStore;
  foreshadowStore: ForeshadowStore;
  locationStore: LocationStore;
}

let openDbs: Database[] = [];
let openDirs: string[] = [];
const originalCwd = process.cwd();

/** 每个用例独立临时库：小说行 + 世界观 + 角色 + 旧版大纲树（含旧章），共享单连接 */
async function seed(withWorldview = true, withCharacters = true): Promise<Seeded> {
  const dir = await mkdtemp(join(tmpdir(), "novel-regen-outline-"));
  process.chdir(dir);
  const db = openDatabase(join(dir, "test.db"));
  openDbs.push(db);
  openDirs.push(dir);
  const world: Seeded = {
    db,
    dir,
    novelStore: new NovelStore(db),
    worldviewStore: new WorldviewStore(db),
    characterStore: new CharacterStore(db),
    outlineStore: new OutlineStore(db),
    foreshadowStore: new ForeshadowStore(db),
    locationStore: new LocationStore(db),
  };
  world.novelStore.createNovel({ id: NOVEL_ID, name: "灵脉遗孤", description: "旧 logline" });
  if (withWorldview) world.worldviewStore.saveWorldview(NOVEL_ID, worldviewFixture);
  if (withCharacters) world.characterStore.addCharacter(NOVEL_ID, characterFixture);
  const tree = world.outlineStore.saveOutlineTree(NOVEL_ID, oldTree);
  const firstAct = tree.find((n) => n.node.type === "act")!;
  world.outlineStore.saveChapters(NOVEL_ID, firstAct.id, [{ name: "旧章", summary: "旧章概述" }]);
  return world;
}

afterAll(async () => {
  process.chdir(originalCwd);
  for (const db of openDbs) db.close();
  // Windows 上 Bun 的 SQLite 句柄要到 GC 才释放：回收后重试删除，否则临时目录 EBUSY
  for (const dir of openDirs) {
    for (let attempt = 1; ; attempt += 1) {
      try { await rm(dir, { recursive: true, force: true }); break; }
      catch (error) {
        if (attempt >= 10) throw error;
        Bun.gc(true);
        await Bun.sleep(30);
      }
    }
  }
  openDbs = [];
  openDirs = [];
});

/** 以指定 world 构造调用参数（缺省补全四 store） */
function optionsFor(world: Seeded, channel: FakeChannel) {
  return {
    channel,
    novelId: NOVEL_ID,
    novelStore: world.novelStore,
    worldviewStore: world.worldviewStore,
    characterStore: world.characterStore,
    outlineStore: world.outlineStore,
    foreshadowStore: world.foreshadowStore,
    locationStore: world.locationStore,
  };
}

describe("regenerateOutline（FakeChannel + mock LLM 集成）", () => {
  test("大纲重生成复用数据库中的类型、叙事视角、受众与核心冲突，简介回填保留原条件", async () => {
    const world = await seed();
    const params = { genre: "仙侠", narrativePov: "第三人称限知", audience: ["人物成长读者"], coreConflict: { origin: "宗门独占灵脉", impact: "散修受压迫", idealResolution: "人人都可修炼" } };
    world.novelStore.updateNovel(NOVEL_ID, params);
    textScript = [[[{ tool: "save_outline", args: newOutlineFixture(1, 3) }]]];
    agentPrompts = [];
    await regenerateOutline(optionsFor(world, new FakeChannel([3, 1, true])));
    const prompt = agentPrompts[0] ?? "";
    const context = JSON.parse(prompt.split("创作参数如下（JSON）：\n")[1]!.split("\n\n")[0]!);
    expect(context).toMatchObject(params);
    expect(prompt).not.toContain("类型/受众/核心冲突未提供");
    expect(world.novelStore.getNovel(NOVEL_ID)).toMatchObject(params);
  });

  test("旧小说未存创作条件时不传 null，重生成沿用缺省策略", async () => {
    const world = await seed();
    textScript = [[[{ tool: "save_outline", args: newOutlineFixture(1, 3) }]]];
    agentPrompts = [];
    await regenerateOutline(optionsFor(world, new FakeChannel([3, 1, true])));
    const prompt = agentPrompts[0] ?? "";
    const context = JSON.parse(prompt.split("创作参数如下（JSON）：\n")[1]!.split("\n\n")[0]!);
    expect(context).not.toHaveProperty("genre");
    expect(context).not.toHaveProperty("narrativePov");
    expect(context).not.toHaveProperty("audience");
    expect(context).not.toHaveProperty("coreConflict");
    expect(context).not.toHaveProperty("plotDirection");
    expect(prompt).toContain("类型/叙事视角/受众/核心冲突未提供");
    expect(prompt).not.toContain("剧情走向（作者已确认");
  });

  test("已有剧情走向时重生成注入同一份终稿：正文只出现一次，旧书无空注入", async () => {
    const world = await seed();
    const direction = {
      opening: "停航通知贴出的早晨，女儿在旧船票上认出父亲的笔迹。",
      trajectory: "她沿票根追查父亲最后一趟航程。",
      ending: "她接过船桨，送完最后一班客人。",
      keyFrames: ["票根日期晚于报案日。", "获救乘客交出救生哨。"],
      constraints: [{ kind: "must_not" as const, text: "父亲复活" }],
    };
    new PlotDirectionStore(world.db).saveOnce(NOVEL_ID, direction);
    textScript = [[[{ tool: "save_outline", args: newOutlineFixture(1, 3) }]]];
    agentPrompts = [];
    await regenerateOutline(optionsFor(world, new FakeChannel([3, 1, true])));
    const prompt = agentPrompts[0] ?? "";
    expect(prompt).toContain("剧情走向（作者已确认，必须遵守）");
    expect(prompt).toContain(direction.opening);
    expect(prompt).toContain("父亲复活");
    expect(prompt).toContain("绝对不能出现");
    // 剧情只注入一次：同一段起始文本在提示词中只出现一次
    expect(prompt.split(direction.opening).length - 1).toBe(1);
    const context = JSON.parse(prompt.split("创作参数如下（JSON）：\n")[1]!.split("\n\n")[0]!);
    expect(context).not.toHaveProperty("plotDirection");
  });

  test("确认后新版本入库：旧树旧章降级归档，产物覆盖，description 回填", async () => {
    const world = await seed();
    // 种一条库内已有地点：新版清单中同名项应被兜底 diff 剔除（地点只增不改）
    world.locationStore.addLocation(NOVEL_ID, { name: "北境大陆", description: "既有地点" });
    // LLM 脚本：大纲 Agent 一次 save_outline（携带新增角色 + 伏笔 + 地点清单）；auto-character Agent 一轮入库萧无咎
    textScript = [
      [[{ tool: "save_outline", args: newOutlineFixture(1, 5, "灵脉遗孤·新版", [{ tempId: "N1", name: "萧无咎", description: "反派·血宗宗主" }], [
        { surfaceAction: "新版伏笔", hiddenTruth: "新真相", attentionLevel: 5, characterRefs: [{ kind: "existing" as const, characterId: "LIN_ID" }], actName: "新1部·第1幕", recoverActNames: ["新1部·第3幕"] },
      ], [
        { name: "青云城", description: "新版主战场·东部边境要塞" },
        { name: "北境大陆", description: "误标已有地点（应被兜底 diff 剔除）" },
      ]) }]],
      [[{ tool: "save_character", args: autoCard }]],
    ];
    const channel = new FakeChannel([5, 1, true]);

    const result = await regenerateOutline(optionsFor(world, channel));

    expect(result).toMatchObject({ novelId: NOVEL_ID, version: 2, partCount: 1, actCount: 5 });
    expect(channel.stages).toEqual(["outline"]);
    // 表单顺序：幕数 → 部数 → 大纲确认
    expect(channel.calls.map((c) => c.method)).toEqual(["askInt", "askInt", "askConfirm"]);
    expect(channel.views.at(-1)).toMatchObject({ kind: "outline", detail: "confirm" });
    expect(channel.notifies.some((n) => n.includes("第 2 版：1 部 / 5 幕"))).toBe(true);
    expect(channel.notifies.some((n) => n.includes("归档为历史版本"))).toBe(true);

    // 库：当前版本 = 新树 6 行（1 部 5 幕）；旧行（旧树 3 + 旧章 1）全部降级保留
    const current = world.outlineStore.listOutlineNodes(NOVEL_ID, { currentOnly: true });
    expect(current).toHaveLength(6);
    expect(current.every((n) => n.node.version === 2)).toBe(true);
    const all = world.outlineStore.listOutlineNodes(NOVEL_ID);
    expect(all).toHaveLength(10);
    expect(all.filter((n) => n.node.version === 1).every((n) => !n.node.isCurrentVersion)).toBe(true);
    expect(all.some((n) => n.node.name === "旧章" && !n.node.isCurrentVersion)).toBe(true);

    // 大纲不落 JSON 产物（只入库）；description 与 theme 回填 novels 行
    expect(existsSync(join(world.dir, "output", `${NOVEL_ID}.json`))).toBe(false);
    expect(world.novelStore.getNovel(NOVEL_ID)).toMatchObject({
      description: "散修少年重夺灵脉的新版故事线",
      theme: "破而后立",
    });

    // 新版本大纲的新增角色自动入库；确认循环用例（拒绝→再确认）清单为空、无自动创建轮
    const characterStore = new CharacterStore(world.db);
    expect(
      characterStore.listCharacters(NOVEL_ID).map((c) => c.character.basicInfo.name),
    ).toContain("萧无咎");
    expect(channel.notifies.some((n) => n.includes("新增 1 个角色已自动入库"))).toBe(true);

    // 新版大纲地点确定性入库：库内同名「北境大陆」剔除，仅「青云城」追加；先于角色自动创建
    const locRows = world.locationStore.listLocations(NOVEL_ID);
    expect(locRows.map((l) => l.location.name)).toEqual(["北境大陆", "青云城"]);
    expect(locRows[1]?.location.description).toBe("新版主战场·东部边境要塞");
    expect(channel.notifies.some((n) => n.includes("✨ 地点已入库：青云城"))).toBe(true);
    expect(channel.notifies.some((n) => n.includes("新增 1 个地点已自动入库"))).toBe(true);
    expect(channel.notifies.findIndex((n) => n.includes("✨ 地点已入库：青云城"))).toBeLessThan(
      channel.notifies.findIndex((n) => n.includes("新角色已自动入库：萧无咎")),
    );

    // 新版大纲伏笔入库：actNodeId 解析到新版（第 2 版）树的幕节点，而非旧版归档节点
    const foreshadowRows = world.foreshadowStore.listForeshadows(NOVEL_ID);
    expect(foreshadowRows.map((f) => f.foreshadow.surfaceAction)).toEqual(["新版伏笔"]);
    const newFirstAct = world.outlineStore
      .listOutlineNodes(NOVEL_ID, { currentOnly: true })
      .find((n) => n.node.type === "act");
    expect(newFirstAct).toBeDefined();
    expect(foreshadowRows[0]!.actNodeId).toBe(newFirstAct!.id);
    expect(channel.notifies.some((n) => n.includes("新版大纲安排了 1 处伏笔"))).toBe(true);
    expect(channel.notifies.some((n) => n.includes("本次大纲伏笔已入库 1 处"))).toBe(true);
  });

  test("确认循环：用户拒绝并给反馈 → Agent 修订后再次提交才入库", async () => {
    const world = await seed();
    agentPrompts = [];
    textScript = [
      [[{ tool: "save_outline", args: newOutlineFixture(1, 3, "灵脉遗孤·初稿") }]],
      [[{ tool: "save_outline", args: newOutlineFixture(1, 3, "灵脉遗孤·修订稿") }]],
    ];
    const channel = new FakeChannel([3, 1, false, "调整幕内情节，增强冲突", true]);

    const result = await regenerateOutline(optionsFor(world, channel));

    // 第二次提交按表单约束（恰好 1 部 3 幕）入库
    expect(result).toMatchObject({ version: 2, partCount: 1, actCount: 3 });
    expect(agentPrompts).toHaveLength(2);
    for (const prompt of agentPrompts) {
      expect(prompt).not.toMatch(/plotDirection|剧情走向|绝对不能出现|已跳过/);
    }
    expect(new PlotDirectionStore(world.db).source(NOVEL_ID, 2)).toEqual({ origin: "none", plotVersion: null });
    expect(channel.calls.map((c) => c.method)).toEqual([
      "askInt",
      "askInt",
      "askConfirm",
      "askText",
      "askConfirm",
    ]);
    expect(world.outlineStore.listOutlineNodes(NOVEL_ID, { currentOnly: true })).toHaveLength(4);
  });

  test("小说不存在 / 世界观未确认 / 无角色：抛可读错误，不进入 Agent", async () => {
    const full = await seed();
    const noWv = await seed(false);
    const noChar = await seed(true, false);

    await expect(
      regenerateOutline({ ...optionsFor(full, new FakeChannel([])), novelId: "00000000-0000-4000-8000-000000000000" }),
    ).rejects.toThrow("小说不存在");
    await expect(regenerateOutline(optionsFor(noWv, new FakeChannel([])))).rejects.toThrow("世界观未确认");
    await expect(regenerateOutline(optionsFor(noChar, new FakeChannel([])))).rejects.toThrow("没有已入库的角色");
  });
});


test("新版确认后建卡失败：恢复只生成一个版本并补完伏笔", async () => {
  const world = await seed();
  const fixture = newOutlineFixture(1, 3, "新版", [{ tempId: "N1", name: "萧无咎", description: "反派" }], [{
    surfaceAction: "新版本线索", hiddenTruth: "隐藏真相", attentionLevel: 4,
    characterRefs: [{ kind: "new", tempId: "N1" }], actName: "新1部·第1幕", recoverActNames: ["新1部·第3幕"],
  }]);
  textScript = [
    [[{ tool: "save_outline", args: fixture }]],
    [[{ tool: "模拟中断", args: {} }]],
  ];
  let runId = "";
  const options = { ...optionsFor(world, new FakeChannel([3, 1, true])), onRun: (run: { id: string }) => { runId = run.id; } };
  await expect(regenerateOutline(options)).rejects.toThrow("模拟中断");
  const nodesBefore = world.outlineStore.listOutlineNodes(NOVEL_ID, { currentOnly: true });
  expect(new Set(nodesBefore.map((n) => n.node.version))).toEqual(new Set([2]));
  textScript = [[[{ tool: "save_character", args: autoCard }]]];
  const channel = new FakeChannel([]);
  const result = await regenerateOutline({ ...options, resumeRunId: runId, channel });
  expect(result.version).toBe(2);
  expect(world.outlineStore.listOutlineNodes(NOVEL_ID, { currentOnly: true }).map((n) => n.id)).toEqual(nodesBefore.map((n) => n.id));
  expect(world.foreshadowStore.listForeshadows(NOVEL_ID)).toHaveLength(1);
  expect(channel.calls).toEqual([]);
  expect(await regenerateOutline({ ...options, resumeRunId: runId, channel })).toEqual(result);
});


test("旧重生成任务中断后其他流程已更新版本：恢复拒绝写入", async () => {
  const world = await seed();
  textScript = [
    [[{ tool: "save_outline", args: newOutlineFixture(1, 3, "新版", [{ tempId: "N1", name: "萧无咎", description: "反派" }]) }]],
    [[{ tool: "模拟中断", args: {} }]],
  ];
  let runId = "";
  await expect(regenerateOutline({ ...optionsFor(world, new FakeChannel([3, 1, true])),
    onRun: (run) => { runId = run.id; },
  })).rejects.toThrow("模拟中断");
  const newest = world.outlineStore.saveOutlineTreeNewVersion(NOVEL_ID, oldTree);
  const channel = new FakeChannel([]);
  await expect(regenerateOutline({ ...optionsFor(world, channel), resumeRunId: runId })).rejects.toThrow("大纲版本已变更");
  expect(channel.calls).toEqual([]);
  expect(world.outlineStore.listOutlineNodes(NOVEL_ID, { currentOnly: true }).map((n) => n.id)).toEqual(newest.map((n) => n.id));
  expect(world.characterStore.listCharacters(NOVEL_ID)).toHaveLength(1);
});

test.each([true, false])("原大纲已换版，书库可以确认替换旧任务（有剧情：%s）", async withPlot => {
  const world = await seed();
  const plots = new PlotDirectionStore(world.db);
  if (withPlot) {
    plots.saveOnce(NOVEL_ID, plot);
    plots.bind(NOVEL_ID, 1, { origin: "generated", plotVersion: 1 });
  }
  let oldId = "";
  await expect(regenerateOutline({ ...optionsFor(world, new FakeChannel([null])),
    onRun: run => { oldId = run.id; } })).rejects.toThrow();
  if (!withPlot) {
    world.db.query("UPDATE workflow_instances SET result=json_remove(result,'$.load_context.outlineVersion') WHERE id=?")
      .run(oldId);
  }
  world.outlineStore.saveOutlineTreeNewVersion(NOVEL_ID, oldTree);
  if (withPlot) plots.bind(NOVEL_ID, 2, { origin: "generated", plotVersion: 1 });

  const { buildNovelDetail } = await import("../query");
  const detail = buildNovelDetail(world.db, NOVEL_ID);
  const recovery = detail.plotDirectionMeta ?? detail.outlineRecovery;
  expect(recovery).toMatchObject({ outlineVersion: 2, task: { id: oldId, action: "replace" } });
  const expected = { plotVersion: withPlot ? 1 : null, outlineVersion: 2 };
  const channel = new FakeChannel([]);
  agentPrompts = [];
  await expect(regenerateOutline({ ...optionsFor(world, channel), expected })).rejects.toThrow("大纲版本已变更");
  expect(channel.calls).toEqual([]);
  expect(agentPrompts).toEqual([]);

  textScript = [[[{ tool: "save_outline", args: newOutlineFixture(1, 3) }]]];
  const result = await regenerateOutline({
    ...optionsFor(world, new FakeChannel([3, 1, true])),
    expected: { ...expected, replaceRunId: oldId },
  });
  expect(result.version).toBe(3);
  expect(agentPrompts).toHaveLength(1);
  await expect(regenerateOutline({ ...optionsFor(world, channel), resumeRunId: oldId })).rejects.toThrow("已被替代");
});

test("换版事务内回填失败：换版整体回滚，恢复只升一版并补完收尾", async () => {
  const world = await seed();
  const fixture = newOutlineFixture(1, 3, "新版", [{ tempId: "N1", name: "萧无咎", description: "反派" }], [{
    surfaceAction: "新版本线索", hiddenTruth: "隐藏真相", attentionLevel: 4,
    characterRefs: [{ kind: "existing" as const, characterId: "LIN_ID" }], actName: "新1部·第1幕", recoverActNames: ["新1部·第3幕"],
  }]);
  textScript = [[[{ tool: "save_outline", args: fixture }]]];
  // 换版之后、novels 回填处注入失败：换版与阶段结果必须整体回滚，否则恢复会撞「大纲版本已变更」
  const updateNovel = world.novelStore.updateNovel.bind(world.novelStore);
  let injected = false;
  world.novelStore.updateNovel = (...args: Parameters<typeof updateNovel>) => {
    if (!injected) {
      injected = true;
      throw new Error("模拟：换版后回填 novels 失败");
    }
    return updateNovel(...args);
  };
  let runId = "";
  const options = { ...optionsFor(world, new FakeChannel([3, 1, true])), onRun: (run: { id: string }) => { runId = run.id; } };
  await expect(regenerateOutline(options)).rejects.toThrow("模拟：换版后回填");
  expect(new Set(world.outlineStore.listOutlineNodes(NOVEL_ID, { currentOnly: true }).map((n) => n.node.version))).toEqual(new Set([1]));
  expect(world.novelStore.getNovel(NOVEL_ID)?.description).toBe("旧 logline");
  expect(world.db.query("SELECT * FROM outline_plot_sources").all()).toEqual([]);
  world.novelStore.updateNovel = updateNovel;

  // 恢复：已确认的方案直接复用，只升一版并补完新增角色与伏笔
  textScript = [[[{ tool: "save_character", args: autoCard }]]];
  const channel = new FakeChannel([]);
  const result = await regenerateOutline({ ...options, resumeRunId: runId, channel });
  expect(result.version).toBe(2);
  expect(channel.calls).toEqual([]);
  const current = world.outlineStore.listOutlineNodes(NOVEL_ID, { currentOnly: true });
  expect(current).toHaveLength(4);
  expect(current.every((n) => n.node.version === 2)).toBe(true);
  expect(world.outlineStore.listOutlineNodes(NOVEL_ID)).toHaveLength(8);
  expect(world.novelStore.getNovel(NOVEL_ID)).toMatchObject({ description: "散修少年重夺灵脉的新版故事线", theme: "破而后立" });
  expect(world.characterStore.listCharacters(NOVEL_ID).map((c) => c.character.basicInfo.name)).toEqual(["林恒", "萧无咎"]);
  expect(world.foreshadowStore.listForeshadows(NOVEL_ID)).toHaveLength(1);
});

test("换版提交后入库通知失败：恢复沿用已换版结果，不重复升版", async () => {
  const world = await seed();
  new PlotDirectionStore(world.db).saveOnce(NOVEL_ID, plot);
  textScript = [[[{ tool: "save_outline", args: newOutlineFixture(1, 3, "新版", [{ tempId: "N1", name: "萧无咎", description: "反派" }]) }]]];
  const channel = new FakeChannel([3, 1, true]);
  const notify = channel.notify.bind(channel);
  let injected = false;
  channel.notify = (text: string) => {
    notify(text);
    if (!injected && text.includes("新版大纲已入库")) {
      injected = true;
      throw new Error("模拟：换版提交通知失败");
    }
  };
  let runId = "";
  await expect(regenerateOutline({ ...optionsFor(world, channel), onRun: (run: { id: string }) => { runId = run.id; } }))
    .rejects.toThrow("模拟：换版提交通知失败");
  expect(new Set(world.outlineStore.listOutlineNodes(NOVEL_ID, { currentOnly: true }).map((n) => n.node.version))).toEqual(new Set([2]));

  const plots = new PlotDirectionStore(world.db);
  expect(plots.source(NOVEL_ID, 2)).toEqual({ origin: "generated", plotVersion: 1 });
  plots.append({ novelId: NOVEL_ID, baseVersion: 1, expectedOutlineVersion: 2,
    acknowledged: true, direction: { ...plot, ending: "再次修改" } });
  // 换版与阶段结果已一起提交：恢复直接进入后续收尾，不再换版
  textScript = [[[{ tool: "save_character", args: autoCard }]]];
  const resumed = new FakeChannel([]);
  const result = await regenerateOutline({ ...optionsFor(world, resumed), resumeRunId: runId });
  expect(result.version).toBe(2);
  expect(resumed.calls).toEqual([]);
  expect(world.outlineStore.listOutlineNodes(NOVEL_ID).filter((n) => n.node.version === 2)).toHaveLength(4);
  expect(world.characterStore.listCharacters(NOVEL_ID)).toHaveLength(2);
});

test("新版伏笔入库中途失败：整组回滚，恢复后各入库一次", async () => {
  const world = await seed();
  const foreshadows = ["线索甲", "线索乙"].map((label) => ({
    surfaceAction: label, hiddenTruth: `${label}真相`, attentionLevel: 4,
    characterRefs: [{ kind: "existing" as const, characterId: "LIN_ID" }], actName: "新1部·第1幕", recoverActNames: ["新1部·第3幕"],
  }));
  textScript = [[[{ tool: "save_outline", args: newOutlineFixture(1, 3, "新版", [], foreshadows) }]]];
  const addForeshadow = world.foreshadowStore.addForeshadow.bind(world.foreshadowStore);
  let writes = 0;
  world.foreshadowStore.addForeshadow = (...args: Parameters<typeof addForeshadow>) => {
    if (++writes === 2) throw new Error("模拟：第二条伏笔写入失败");
    return addForeshadow(...args);
  };
  let runId = "";
  await expect(regenerateOutline({ ...optionsFor(world, new FakeChannel([3, 1, true])), onRun: (run: { id: string }) => { runId = run.id; } }))
    .rejects.toThrow("模拟：第二条伏笔写入失败");
  expect(world.foreshadowStore.listForeshadows(NOVEL_ID)).toHaveLength(0);
  world.foreshadowStore.addForeshadow = addForeshadow;
  await regenerateOutline({ ...optionsFor(world, new FakeChannel([])), resumeRunId: runId });
  expect(world.foreshadowStore.listForeshadows(NOVEL_ID).map((f) => f.foreshadow.surfaceAction)).toEqual(["线索甲", "线索乙"]);
});

test("仅在幕梗概出现的称谓归并随新版本传到章节规划，禁止重新申报为新人", async () => {
  const world = await seed();
  const args = newOutlineFixture(1, 3, "新版", [{ tempId: "N1", name: "黑衣人", description: "送信人" }]);
  args.parts[0]!.acts[0]!.summary = "黑衣人送信";
  textScript = [[[{ tool: "save_outline", args }]]];
  const confirm = new FakeChannel([3, 1, false, "归并「黑衣人」", "1. 林恒 · 主角", true]);
  await regenerateOutline(optionsFor(world, confirm));
  const [lin] = world.characterStore.listCharacters(NOVEL_ID);
  const aliases = [{ alias: "黑衣人", characterId: lin!.id, name: "林恒" }];
  expect(world.characterStore.outlineAliases(NOVEL_ID, 1)).toEqual([]);
  expect(world.characterStore.outlineAliases(NOVEL_ID, 2)).toEqual(aliases);
  const act = world.outlineStore.listOutlineNodes(NOVEL_ID, { currentOnly: true }).find(n => n.node.type === "act")!;
  const plan = (characterRef: object, newCharacters: NewCharacterOutline[]) => ({
    chapters: [{ name: "来信", summary: "黑衣人送信", characters: [{ characterRef, role: "隐瞒身份" }] }],
    newCharacters, newForeshadows: [], newLocations: [], foreshadowBindings: [], foreshadowRecoverBindings: [],
  });
  textScript = [[[
    { tool: "save_chapters", args: plan({ kind: "new", tempId: "N1" }, args.newCharacters) },
    { tool: "save_chapters", args: plan({ kind: "existing", characterId: lin!.id }, []) },
  ]]];
  const { planActChapters } = await import("./plan-act-chapters");
  const channel = new FakeChannel([true]);
  await planActChapters({ ...optionsFor(world, channel), actNodeId: act.id });
  expect(agentPrompts.at(-1)).toContain(JSON.stringify(aliases));
  expect(channel.views).toHaveLength(1);
  expect(world.characterStore.listCharacters(NOVEL_ID)).toHaveLength(1);
});

test("大纲冲突改名同步梗概、关键情节点、简介、主题与新伏笔，恢复沿用作者决定", async () => {
  const world = await seed();
  const args = newOutlineFixture(1, 3, "新版", [{ tempId: "N1", name: "萧无咎", description: "宗主" }], [{
    surfaceAction: "萧无咎送药", hiddenTruth: "萧无咎下毒", attentionLevel: 4,
    characterRefs: [{ kind: "new", tempId: "N1" }], actName: "新1部·第1幕", recoverActNames: ["新1部·第3幕"],
  }]);
  args.logline = "萧无咎夺回宗门";
  args.theme = "萧无咎的抉择";
  args.parts[0]!.summary = "萧无咎出关";
  args.parts[0]!.acts[0]!.keyPlotPoints = ["萧无咎送药"];
  const channel = new FakeChannel([3, 1, true, "另取姓名", "萧远", true]);
  const confirm = channel.askConfirm.bind(channel);
  channel.askConfirm = async (prompt, opts) => {
    const answer = await confirm(prompt, opts);
    if (opts?.view?.kind === "outline") world.characterStore.addCharacter(NOVEL_ID, autoCard);
    return answer;
  };
  textScript = [[[{ tool: "save_outline", args }]], [[{ tool: "模拟中断", args: {} }]]];
  let runId = "";
  await expect(regenerateOutline({ ...optionsFor(world, channel), onRun: run => { runId = run.id; } })).rejects.toThrow("模拟中断");
  expect(world.novelStore.getNovel(NOVEL_ID)).toMatchObject({ description: "萧远夺回宗门", theme: "萧远的抉择" });
  const nodes = world.outlineStore.listOutlineNodes(NOVEL_ID, { currentOnly: true });
  expect(nodes[0]!.node.summary).toBe("萧远出关");
  expect(nodes[1]!.node.keyPlotPoints).toEqual(["萧远送药"]);
  textScript = [[[{ tool: "save_character", args: { ...autoCard, basicInfo: { name: "萧远" } } }]]];
  const resumed = new FakeChannel([]);
  await regenerateOutline({ ...optionsFor(world, resumed), resumeRunId: runId });
  expect(agentPrompts.at(-1)).toContain("萧远送药");
  expect(resumed.notifies.join(" ")).toContain("本次新版大纲新增 1 个角色已自动入库：萧远");
  expect(world.foreshadowStore.listForeshadows(NOVEL_ID)[0]?.foreshadow.hiddenTruth).toBe("萧远下毒");
});

const plot = { opening: "早晨", trajectory: "远行", ending: "归来", keyFrames: ["出海"], constraints: [] };

test("过期根必须明确替换，重开后只允许新任务提交新版剧情", async () => {
  const world = await seed();
  const plots = new PlotDirectionStore(world.db);
  plots.saveOnce(NOVEL_ID, plot);
  plots.bind(NOVEL_ID, 1, { origin: "generated", plotVersion: 1 });
  let old = "";
  await expect(regenerateOutline({ ...optionsFor(world, new FakeChannel([null])), onRun: r => { old = r.id; } })).rejects.toThrow();
  const next = { ...plot, ending: "留在海上" };
  plots.append({ novelId: NOVEL_ID, baseVersion: 1, expectedOutlineVersion: 1, acknowledged: true, direction: next });
  const expected = { outlineVersion: 1, plotVersion: 2, replaceRunId: old };
  const opts = optionsFor(world, new FakeChannel([]));
  agentPrompts = [];
  await expect(regenerateOutline(opts)).rejects.toThrow("替换旧提案");
  await expect(regenerateOutline({ ...opts, resumeRunId: old })).rejects.toThrow("替换旧提案");
  await expect(regenerateOutline({ ...opts, expected: { ...expected, plotVersion: 1 } })).rejects.toThrow("版本已变更");
  const { WorkflowInstanceStore } = await import("../state/workflow-instance-store");
  const instances = new WorkflowInstanceStore(world.db);
  const owner = instances.acquireRoot(old);
  await expect(regenerateOutline({ ...opts, expected })).rejects.toThrow("活进程");
  instances.releaseRoot(old, owner.token);
  world.db.exec("CREATE TEMP TRIGGER reject_restart BEFORE INSERT ON workflow_instances BEGIN SELECT RAISE(ABORT,'新任务失败'); END");
  await expect(regenerateOutline({ ...opts, expected })).rejects.toThrow("新任务失败");
  expect(instances.findPendingRoot("regen-outline", NOVEL_ID, null)?.id).toBe(old);
  world.db.exec("DROP TRIGGER reject_restart");
  expect(agentPrompts).toHaveLength(0);
  let newId = "";
  await expect(regenerateOutline({ ...optionsFor(world, new FakeChannel([null])), expected, onRun: r => { newId = r.id; } })).rejects.toThrow();
  expect(newId).not.toBe(old);
  const db = openDatabase(join(world.dir, "test.db"));
  openDbs.push(db);
  expect(new WorkflowInstanceStore(db).listPendingRoots().map(r => r.id)).toEqual([newId]);
  await expect(regenerateOutline({ ...opts, resumeRunId: old })).rejects.toThrow("已被替代");
  textScript = [[[{ tool: "save_outline", args: newOutlineFixture(1, 3) }]]];
  await regenerateOutline({ ...optionsFor(world, new FakeChannel([3, 1, true])), resumeRunId: newId });
  expect(agentPrompts[0]).toContain(next.ending);
  expect(plots.source(NOVEL_ID, 2)).toEqual({ origin: "generated", plotVersion: 2 });
  expect(plots.source(NOVEL_ID, 1).plotVersion).toBe(1);
  expect(instances.listPendingRoots()).toEqual([]);
});

test("确认提案时另一连接修改剧情，换版事务拒绝旧提案", async () => {
  const world = await seed();
  const plots = new PlotDirectionStore(world.db);
  plots.saveOnce(NOVEL_ID, plot);
  const other = PlotDirectionStore.open(join(world.dir, "test.db"));
  const channel = new FakeChannel([3, 1, true]);
  const confirm = channel.askConfirm.bind(channel);
  channel.askConfirm = (...args) => {
    other.append({ novelId: NOVEL_ID, baseVersion: 1, expectedOutlineVersion: 1,
      acknowledged: true, direction: { ...plot, ending: "新结局" } });
    other.close();
    return confirm(...args);
  };
  textScript = [[[{ tool: "save_outline", args: newOutlineFixture(1, 3) }]]];
  await expect(regenerateOutline(optionsFor(world, channel))).rejects.toThrow("剧情走向已更新");
  expect(plots.outlineVersion(NOVEL_ID)).toBe(1);
  expect(world.db.query("SELECT * FROM outline_plot_sources").all()).toEqual([]);
  expect(world.novelStore.getNovel(NOVEL_ID)?.description).toBe("旧 logline");
});

test.each(["BEFORE", "AFTER"])("来源 %s INSERT 中断后重开，只换版一次且不重调大纲", async timing => {
  const world = await seed();
  const plots = new PlotDirectionStore(world.db);
  plots.saveOnce(NOVEL_ID, plot);
  plots.bind(NOVEL_ID, 1, { origin: "generated", plotVersion: 1 });
  world.db.exec(`CREATE TEMP TRIGGER stop_source ${timing} INSERT ON outline_plot_sources
    BEGIN SELECT RAISE(ABORT,'来源中断'); END`);
  textScript = [[[{ tool: "save_outline", args: newOutlineFixture(1, 3) }]]];
  agentPrompts = [];
  let runId = "";
  await expect(regenerateOutline({ ...optionsFor(world, new FakeChannel([3, 1, true])),
    onRun: run => { runId = run.id; } })).rejects.toThrow("来源中断");
  expect(agentPrompts).toHaveLength(1);
  openDbs = openDbs.filter(db => db !== world.db);
  world.db.close();
  const db = openDatabase(join(world.dir, "test.db"));
  openDbs.push(db);
  const next = { db, dir: world.dir, novelStore: new NovelStore(db), worldviewStore: new WorldviewStore(db),
    outlineStore: new OutlineStore(db), characterStore: new CharacterStore(db),
    locationStore: new LocationStore(db), foreshadowStore: new ForeshadowStore(db) };
  const reopened = new PlotDirectionStore(db);
  expect(reopened.outlineVersion(NOVEL_ID)).toBe(1);
  expect(db.query("SELECT * FROM outline_plot_sources").all()).toHaveLength(1);
  const opts = { ...optionsFor(next, new FakeChannel([])), resumeRunId: runId };
  const result = await regenerateOutline(opts);
  expect(await regenerateOutline(opts)).toEqual(result);
  expect(agentPrompts).toHaveLength(1);
  expect(reopened.outlineVersion(NOVEL_ID)).toBe(2);
  expect(reopened.source(NOVEL_ID, 2)).toEqual(reopened.source(NOVEL_ID, 1));
});
