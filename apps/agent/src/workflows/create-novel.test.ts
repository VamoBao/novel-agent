import { modelMessageSchema } from "ai";
import { afterAll, describe, expect, mock, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentMessageSchema, type Stage, type View } from "@novel/shared";
// store 不依赖 'ai'，可静态导入（被测模块仍须在 mock 注册后动态导入）
import { ForeshadowStore } from "../state/foreshadow-store";

/**
 * createNovel 全流程集成测试：mock 掉 'ai' 模块（generateObject 返回脚本 fixture、
 * generateText 按脚本逐轮执行工具 execute），交互经 FakeChannel 脚本化应答，
 * 持久化落在临时目录的 SQLite 上——完整创作流不依赖真实 LLM 即可验证。
 */

/** generateText 脚本：每次 Agent 调用消费一组「轮次」，每轮为该轮并发执行的工具调用 */
type ScriptedCall = { tool: string; args: unknown };
type ScriptedTurn = ScriptedCall[];
let textScript: ScriptedTurn[][] = [];
/** 已执行的工具返回值（确认门用例据此断言工具契约） */
let toolResults: { tool: string; result: unknown }[] = [];
/** generateObject 脚本：按调用顺序返回 fixture（受众推断 → 核心冲突归一） */
let objectScript: unknown[] = [];
/** 大纲 Agent 等 generateText 调用的首条消息（断言提示词注入） */
let textPrompts: string[] = [];

type MockTool = { execute: (input: never, options: unknown) => Promise<unknown> };

const sdkModelMessageSchema = modelMessageSchema;

mock.module("ai", () => ({
  modelMessageSchema: sdkModelMessageSchema,
  tool: (spec: unknown) => spec,
  generateText: async ({ tools, messages }: { tools: Record<string, MockTool>; messages: { content: string }[] }) => {
    textPrompts.push(messages[0]?.content ?? "");
    // 脚本耗尽即抛错：任何计划外的 LLM 调用都会炸测试（「零 LLM 调用」断言的硬证明）
    const turns = textScript.shift();
    if (turns === undefined) {
      throw new Error("textScript 脚本耗尽——出现了计划外的 LLM 调用");
    }
    const responseMessages: unknown[] = [];
    for (const [step, turn] of turns.entries()) {
      const ids = turn.map((_, index) => `call_${step}_${index}`);
      const outputs: unknown[] = [];
      for (const [index, call] of turn.entries()) {
        const t = tools[call.tool];
        if (!t) throw new Error(`脚本调用了未注册的工具：${call.tool}`);
        let args = call.args;
        if (call.tool === "save_chapters" || call.tool === "save_outline") {
          const catalog = await tools.list_characters!.execute({} as never, {}) as { characters: { id: string; name: string }[] };
          const id = catalog.characters.find(c => c.name === "林恒")?.id;
          if (id) args = JSON.parse(JSON.stringify(args).replaceAll("LIN_ID", id));
        }
        const result = await t.execute(args as never, { toolCallId: ids[index], messages: [] });
        toolResults.push({ tool: call.tool, result });
        // 工具真实返回值进 tool-result：确认门的草稿快照靠它跨进程重建
        outputs.push(result === undefined ? null : JSON.parse(JSON.stringify(result)));
      }
      responseMessages.push(
        { role: "assistant", content: turn.map((call, index) => ({ type: "tool-call", toolCallId: ids[index], toolName: call.tool, input: call.args })) },
        ...turn.map((call, index) => ({
          role: "tool",
          content: [{ type: "tool-result", toolCallId: ids[index], toolName: call.tool, output: { type: "json", value: outputs[index] } }],
        })),
      );
    }
    return { text: "", steps: turns.map(() => ({})), finishReason: "tool-calls", response: { messages: responseMessages } };
  },
  generateObject: async () => {
    if (!objectScript.length) throw new Error("objectScript 脚本耗尽——出现了计划外的 LLM 调用");
    return { object: objectScript.shift() };
  },
  hasToolCall: () => () => false,
  stepCountIs: () => () => false,
}));

const { createNovel } = await import("./create-novel");
const { openDatabase } = await import("../state/db");
const { CharacterStore } = await import("../state/character-store");
const { LocationStore } = await import("../state/location-store");
const { WorldviewStore } = await import("../state/worldview-store");
const { NovelStore } = await import("../state/novel-store");
const { OutlineStore } = await import("../state/outline-store");
const { memoryNovelStateStore } = await import("../state/memory-store");
const { FakeChannel } = await import("../ui/fake-channel");
const { ProtocolChannel } = await import("../ui/protocol-channel");

class ResumePreviewChannel extends FakeChannel {
  readonly saved = new Map<Stage, View[]>();
  readonly #protocol = new ProtocolChannel((frame) => {
    const message = agentMessageSchema.parse(frame);
    if (message.type === "stage" && message.savedViews) this.saved.set(message.stage, message.savedViews);
  });

  override stage(stage: Stage, savedViews?: View[]): void {
    super.stage(stage);
    this.#protocol.stage(stage, savedViews);
  }
}

const worldviewFixture = {
  background: { geography: "九州大陆" },
  taboos: ["不可出现现代科技"],
};

/** 首次提交的入参：两个可选字段必须显式给出（不适用时 null），不得省略 */
const worldviewSubmission = {
  background: { geography: "九州大陆", fantasyAttributes: null, realWorldMapping: null },
  taboos: ["不可出现现代科技"],
};

const characterFields = [
  { field: "name", summary: "林恒" },
  { field: "desire", summary: "夺回被夺的灵眼并证道长生" },
  { field: "fear", summary: "辜负同行的同伴" },
  { field: "narrativeRole", summary: "主角" },
  { field: "background", summary: "青云市集的散修少年" },
  { field: "creationPurpose", summary: "承载打破宗门垄断的主线" },
  { field: "endingDirection", summary: "打破宗门垄断后归隐" },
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

/** 剧情走向：核心冲突确认后、大纲规模前的必填步骤（手动提交路径，零模型调用） */
const PLOT_MODE = "手动填写";
const plotDirectionFixture = {
  opening: "停航通知贴出的早晨，女儿在旧船票上认出父亲的笔迹。",
  trajectory: "她沿票根追查父亲最后一趟航程，从怀疑弃家出走到查明救人遇难。",
  ending: "她接受父亲已死，接过船桨，送完最后一班客人。",
  keyFrames: ["票根日期晚于报案日。", "获救乘客交出救生哨。"],
  constraints: [{ kind: "must_not" as const, text: "父亲复活" }],
};
const plotSubmit = { action: "submit" as const, form: plotDirectionFixture };

const outlineFixture = {
  title: "灵脉遗孤",
  logline: "散修少年夺回被宗门垄断的灵脉",
  theme: "反抗垄断",
  newCharacters: [
    { tempId: "N1", name: "萧无咎", description: "反派·血宗宗主" },
  ],
  newForeshadows: [
    { surfaceAction: "宗主赐下断脉散", hiddenTruth: "药中掺了追踪灵脉的蛊种", attentionLevel: 6, characterRefs: [{ kind: "existing", characterId: "LIN_ID" }, { kind: "new", tempId: "N1" }], actName: "第1幕", recoverActNames: ["第2幕", "第5幕"] },
  ],
  newLocations: [{ name: "青云城", description: "东部边境要塞·主角初战的战场" }],
  parts: [
    {
      name: "第一部·风起",
      summary: "少年失去依托，踏上夺脉之路",
      acts: Array.from({ length: 5 }, (_, i) => ({
        name: `第${i + 1}幕`,
        summary: `第${i + 1}幕梗概`,
        keyPlotPoints: [`第${i + 1}幕情节点`],
      })),
    },
  ],
};

const testDatabases: ReturnType<typeof openDatabase>[] = [];
const deferredDirs: string[] = [];

afterAll(async () => {
  for (const db of testDatabases) db.close();
  Bun.gc(true);
  for (const dir of deferredDirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("createNovel（FakeChannel + mock LLM 集成）", () => {
  test("完整创作流：命名跳过 → 类型/受众 → 世界观 → 角色 → 冲突 → 大纲，全链路落库落盘", async () => {
    const db = openDatabase(":memory:");
    testDatabases.push(db);

    // LLM 脚本：worldview agent 一次提交；character agent 一轮 7 个 save_field + 一轮 submit；
    // outline agent 一次 save_outline；auto-character agent 一轮入库萧无咎（章节规划不随大纲自动进行）
    textScript = [
      [[{ tool: "submit_worldview", args: { worldview: worldviewSubmission } }]],
      [characterFields.map((f) => ({ tool: "save_field", args: f })), [{ tool: "submit_character", args: {} }]],
      [[{ tool: "save_outline", args: outlineFixture }]],
      [[{ tool: "save_character", args: autoCard }]],
    ];
    objectScript = [
      { options: [{ label: "冒险读者", description: "重视探索" }] },
      { options: [
        { label: "长篇读者", description: "注重世界设定" },
        { label: "都市青年读者", description: "节奏明快的成长与逆袭" },
      ] },
      { origin: "草稿由来", impact: "草稿影响", idealResolution: "草稿结局" },
      { origin: "宗门垄断灵脉", impact: "散修如草芥", idealResolution: "灵脉归于众生" },
    ];
    textPrompts = [];

    // 先收集三项，再逐项修改；类型变化会刷新候选，单独修改受众复用候选。
    const channel = new FakeChannel([
      "",
      "玄幻",
      "第一人称",
      ["冒险读者——重视探索"],
      "旧补充",
      false, "小说类型", "仙侠", ["长篇读者——注重世界设定"],
      false, "叙事视角", "第三人称限知",
      false, "目标受众", ["都市青年读者——节奏明快的成长与逆袭"],
      false, "补充说明", "重视人物关系",
      true,
      "九州大陆，灵脉断绝的修仙世界",
      true,
      "林恒，十六岁散修少年，主角",
      ...characterFields.map(() => true),
      true,
      "",
      "初始冲突描述",
      false,
      "宗门垄断灵脉，散修如草芥",
      true,
      PLOT_MODE,
      plotSubmit,
      5,
      1,
      true,
    ]);

    const state = await createNovel({
      channel,
      store: memoryNovelStateStore,
      characterStore: new CharacterStore(db),
      worldviewStore: new WorldviewStore(db),
      novelStore: new NovelStore(db),
      outlineStore: new OutlineStore(db),
      foreshadowStore: new ForeshadowStore(db),
      locationStore: new LocationStore(db),
    });

    // 最终状态与产物：大纲只入库不落 JSON（title/logline/theme 回填 novels 行）
    expect(state.status).toBe("outlined");
    expect(state.outline?.title).toBe("灵脉遗孤");
    expect(existsSync(join(process.env.NOVEL_OUTPUT_DIR ?? "output", `${state.id}.json`))).toBe(false);

    // 交互轨迹：视图按预期顺序（worldview 展示 → 7 字段摘要 + 整卡 → 冲突 → 大纲确认 + 全量），
    // 章节规划不再自动衔接（无 chapter-plan 视图）
    const kinds: string[] = channel.views.map((v) => v.kind);
    expect(kinds).toEqual([
      ...Array.from({ length: 5 }, () => "novel-basics"),
      "worldview",
      ...characterFields.map(() => "field-summary"),
      "character-card",
      "conflict",
      "conflict",
      "plot-direction",
      "outline",
      "outline",
    ]);
    expect(channel.views[0]).toMatchObject({
      kind: "novel-basics", genre: "玄幻", narrativePov: "第一人称", audience: ["冒险读者"], supplement: "旧补充",
    });
    expect(channel.views[4]).toMatchObject({
      kind: "novel-basics", genre: "仙侠", narrativePov: "第三人称限知", audience: ["都市青年读者"], supplement: "重视人物关系",
    });
    expect(objectScript).toHaveLength(0);
    expect(channel.views.at(-2)).toMatchObject({ kind: "outline", detail: "confirm" });
    expect(channel.views.at(-1)).toMatchObject({ kind: "outline", detail: "full" });

    // 通知：收尾提示、大纲入库统计与手动发起章节规划指引
    expect(channel.notifies).toContain("🗂 大纲树已入库（含梗概与关键情节点）：1 部 / 5 幕");
    expect(
      channel.notifies.some((n) => n.includes("章节规划不自动进行")),
    ).toBe(true);
    expect(channel.notifies.some((n) => n.includes("✅ 小说《灵脉遗孤》初始化完成！"))).toBe(true);

    // 持久化：novels 未命名回填大纲标题；世界观 upsert；角色入库
    const novelStore = new NovelStore(db);
    expect(novelStore.getNovel(state.id)?.name).toBe("灵脉遗孤");
    expect(novelStore.getNovel(state.id)?.description).toBe(outlineFixture.logline);
    expect(novelStore.getNovel(state.id)?.theme).toBe("反抗垄断");
    expect(novelStore.getNovel(state.id)).toMatchObject({
      genre: "仙侠",
      narrativePov: "第三人称限知",
      audience: ["都市青年读者", "重视人物关系"],
      coreConflict: { origin: "宗门垄断灵脉", impact: "散修如草芥", idealResolution: "灵脉归于众生" },
    });
    // 视角随完整参数进内存 state（大纲 Agent 上下文同源）
    expect(state.params).toMatchObject({ genre: "仙侠", narrativePov: "第三人称限知", plotDirection: plotDirectionFixture });
    // 剧情走向正式记录只入库一次
    const { PlotDirectionStore } = await import("../state/plot-direction-store");
    expect(new PlotDirectionStore(db).get(state.id)?.direction).toEqual(plotDirectionFixture);
    expect(channel.views.at(-3)).toMatchObject({ kind: "plot-direction", direction: plotDirectionFixture });
    // 首次生成大纲实际请求包含同份五字段与方向规则（只注入一次）
    const outlinePrompt = textPrompts.find((prompt) => prompt.includes("创作参数如下")) ?? "";
    expect(outlinePrompt).toContain("剧情走向（作者已确认，必须遵守）");
    expect(outlinePrompt).toContain(plotDirectionFixture.ending);
    expect(outlinePrompt).toContain("绝对不能出现");
    expect(outlinePrompt.split(plotDirectionFixture.opening).length - 1).toBe(1);
    const worldviewStore = new WorldviewStore(db);
    expect(worldviewStore.getWorldview(state.id)?.worldview.taboos).toEqual(worldviewFixture.taboos);
    const characterStore = new CharacterStore(db);
    // 新增角色自动入库：清单内「林恒」为库内已有角色，被兜底 diff 剔除（零调用、不入库），
    // 「萧无咎」经自动创建 Agent 入库
    expect(
      characterStore.listCharacters(state.id).map((c) => c.character.basicInfo.name),
    ).toEqual(["林恒", "萧无咎"]);
    // 逐卡 notify 与汇总 notify
    expect(channel.notifies.some((n) => n.includes("新角色已自动入库：萧无咎"))).toBe(true);
    expect(channel.notifies.some((n) => n.includes("新增 1 个角色已自动入库"))).toBe(true);

    // 大纲新增地点确定性入库：先于角色自动创建（毫秒级同步代码先行）
    const locationStore = new LocationStore(db);
    const locRows = locationStore.listLocations(state.id);
    expect(locRows.map((l) => l.location.name)).toEqual(["青云城"]);
    expect(locRows[0]?.location.description).toBe("东部边境要塞·主角初战的战场");
    expect(channel.notifies.some((n) => n.includes("✨ 地点已入库：青云城"))).toBe(true);
    expect(channel.notifies.some((n) => n.includes("新增 1 个地点已自动入库"))).toBe(true);
    expect(channel.notifies.findIndex((n) => n.includes("✨ 地点已入库：青云城"))).toBeLessThan(
      channel.notifies.findIndex((n) => n.includes("新角色已自动入库：萧无咎")),
    );

    // 大纲内容入库：部有梗概无情节点，幕梗概与情节点齐全；无章节点（规划改由单幕会话手动发起）
    const outlineNodes = new OutlineStore(db).listOutlineNodes(state.id);
    expect(outlineNodes).toHaveLength(6);
    const partNode = outlineNodes.find((n) => n.node.type === "part");
    expect(partNode?.node.summary).toBe("少年失去依托，踏上夺脉之路");
    expect(partNode?.node.keyPlotPoints).toBeNull();
    const firstAct = outlineNodes.find((n) => n.node.name === "第1幕");
    expect(firstAct?.node.summary).toBe("第1幕梗概");
    expect(firstAct?.node.keyPlotPoints).toEqual(["第1幕情节点"]);
    expect(outlineNodes.some((n) => n.node.type === "chapter")).toBe(false);

    // 大纲伏笔入库：幕名匹配的入库（角色 ID 解析自林恒+自动入库的萧无咎），幕名漂移的跳过
    const foreshadowStore = new ForeshadowStore(db);
    const all = foreshadowStore.listForeshadows(state.id);
    expect(all.map((f) => f.foreshadow.surfaceAction)).toEqual(["宗主赐下断脉散"]);
    const fsRow = all[0]!;
    const ids = characterStore.listCharacters(state.id).map((c) => c.id);
    expect(fsRow.foreshadow.characterIds).toEqual(ids); // 林恒、萧无咎按入库顺序
    expect(fsRow.foreshadow.recoveryStatus).toBe("unrecovered");
    expect(fsRow.actNodeId).toBeDefined();
    const actNode = new OutlineStore(db).listOutlineNodes(state.id, { currentOnly: true }).find((n) => n.node.name === "第1幕");
    expect(actNode).toBeDefined();
    expect(fsRow.actNodeId).toBe(actNode!.id);
    expect(channel.notifies.some((n) => n.includes("大纲安排了 1 处伏笔"))).toBe(true);
    expect(channel.notifies.some((n) => n.includes("本次大纲伏笔已入库 1 处"))).toBe(true);
  });

  test("大纲未引入新角色时跳过自动创建（零 LLM 调用）", async () => {
    const db = openDatabase(":memory:");
    testDatabases.push(db);

    // 复用主流程脚本：newCharacters 置空，textScript 不含 auto-character agent 轮次
    const outlineNoNew = { ...outlineFixture, newCharacters: [], newForeshadows: [], newLocations: [] };
    textScript = [
      [[{ tool: "submit_worldview", args: { worldview: worldviewSubmission } }]],
      [characterFields.map((f) => ({ tool: "save_field", args: f })), [{ tool: "submit_character", args: {} }]],
      [[{ tool: "save_outline", args: outlineNoNew }]],
    ];
    objectScript = [
      { options: [{ label: "都市青年读者", description: "节奏明快的成长与逆袭" }] },
      { origin: "宗门垄断灵脉", impact: "散修如草芥", idealResolution: "灵脉归于众生" },
    ];
    const channel = new FakeChannel([
      "",
      "仙侠",
      "第三人称限知",
      ["都市青年读者——节奏明快的成长与逆袭"],
      "",
      true,
      "九州大陆，灵脉断绝的修仙世界",
      true,
      "林恒，十六岁散修少年，主角",
      ...characterFields.map(() => true),
      true,
      "",
      "宗门垄断灵脉，散修如草芥",
      true,
      PLOT_MODE,
      plotSubmit,
      5,
      1,
      true,
    ]);

    const state = await createNovel({
      channel,
      store: memoryNovelStateStore,
      characterStore: new CharacterStore(db),
      worldviewStore: new WorldviewStore(db),
      novelStore: new NovelStore(db),
      outlineStore: new OutlineStore(db),
      foreshadowStore: new ForeshadowStore(db),
      locationStore: new LocationStore(db),
    });

    // 空清单跳过：无自动入库相关 notify，角色库仅保留流程内确认的角色
    expect(channel.notifies.some((n) => n.includes("自动入库"))).toBe(false);
    expect(channel.notifies.some((n) => n.includes("地点已入库"))).toBe(false);
    expect(new LocationStore(db).listLocations(state.id)).toEqual([]);
    const characterStore = new CharacterStore(db);
    expect(
      characterStore.listCharacters(state.id).map((c) => c.character.basicInfo.name),
    ).toEqual(["林恒"]);
    // 零 LLM 调用：脚本轮次恰好消耗完，自动创建 Agent 未被发起
    expect(textScript).toHaveLength(0);
    expect(state.status).toBe("outlined");
  });

  test("UserAbortedError：任一提问通道关闭即中止全流程", async () => {
    const db = openDatabase(":memory:");
    testDatabases.push(db);

    // 第一个提问（命名，可选）即关闭通道
    const channel = new FakeChannel([null]);
    await expect(
      createNovel({
        channel,
        store: memoryNovelStateStore,
        characterStore: new CharacterStore(db),
        worldviewStore: new WorldviewStore(db),
        novelStore: new NovelStore(db),
        outlineStore: new OutlineStore(db),
        foreshadowStore: new ForeshadowStore(db),
        locationStore: new LocationStore(db),
      }),
    ).rejects.toBeInstanceOf((await import("../ui/aborted")).UserAbortedError);
  });

  const audienceChoice = "都市青年读者——节奏明快的成长与逆袭";
  const conflict = { origin: "宗门垄断灵脉", impact: "散修如草芥", idealResolution: "灵脉归于众生" };
  const empty = { genre: null, narrativePov: null, audience: null, coreConflict: null };
  const basicsAnswers = ["", "仙侠", "第三人称限知", [audienceChoice], "重视人物关系"];
  const savedBasics = { ...empty, genre: "仙侠", narrativePov: "第三人称限知", audience: ["都市青年读者", "重视人物关系"] };
  const conflictAnswers = [...basicsAnswers, true, "九州大陆", true, "林恒", ...characterFields.map(() => true), true, "", "宗门垄断灵脉"];
  const cases = [
    { name: "视角前中止", answers: ["", "仙侠", null], expected: empty, withCharacter: false },
    { name: "视角后中止", answers: ["", "仙侠", "第三人称限知", null], expected: empty, withCharacter: false },
    { name: "创作条件确认前中止", answers: [...basicsAnswers, null], expected: empty, withCharacter: false },
    { name: "创作条件确认后中止", answers: [...basicsAnswers, true, null], expected: savedBasics, withCharacter: false },
    { name: "冲突确认前中止", answers: [...conflictAnswers, null], expected: savedBasics, withCharacter: true },
    { name: "冲突确认后中止", answers: [...conflictAnswers, true, null], expected: { ...savedBasics, coreConflict: conflict }, withCharacter: true },
  ];
  for (const scenario of cases) {
    test(`${scenario.name}：重开读取时仅已确认条件入库`, async () => {
      const dir = await mkdtemp(join(tmpdir(), "novel-params-abort-"));
      const path = join(dir, "test.db");
      const db = openDatabase(path);
      const id = `params-${scenario.name}`;
      objectScript = [{ options: [{ label: "都市青年读者", description: "节奏明快的成长与逆袭" }] }, conflict];
      textScript = scenario.withCharacter ? [
        [[{ tool: "submit_worldview", args: { worldview: worldviewSubmission } }]],
        [characterFields.map((f) => ({ tool: "save_field", args: f })), [{ tool: "submit_character", args: {} }]],
      ] : [];
      try {
        await expect(createNovel({
          id,
          channel: new FakeChannel(scenario.answers),
          store: memoryNovelStateStore,
          novelStore: new NovelStore(db),
          characterStore: new CharacterStore(db),
          worldviewStore: new WorldviewStore(db),
          outlineStore: new OutlineStore(db),
          foreshadowStore: new ForeshadowStore(db),
          locationStore: new LocationStore(db),
        })).rejects.toBeInstanceOf((await import("../ui/aborted")).UserAbortedError);
        expect(new NovelStore(db).getNovel(id)).toMatchObject(scenario.expected);
      } finally {
        db.close();
      }
      const reopened = openDatabase(path);
      try { expect(new NovelStore(reopened).getNovel(id)).toMatchObject(scenario.expected); }
      finally {
        reopened.close();
        deferredDirs.push(dir);
      }
    });
  }
});

test("创作条件草稿重开库后可确认；确认事务失败时保留草稿且三项一起回滚", async () => {
  const dir = await mkdtemp(join(tmpdir(), "novel-basics-resume-"));
  const path = join(dir, "test.db");
  let db = openDatabase(path);
  let runId = "";
  const id = "novel-basics-resume";
  const options = () => ({
    novelStore: new NovelStore(db), characterStore: new CharacterStore(db),
    worldviewStore: new WorldviewStore(db), outlineStore: new OutlineStore(db),
    foreshadowStore: new ForeshadowStore(db), locationStore: new LocationStore(db),
    onRun: (run: { id: string }) => { runId = run.id; },
  });
  const { UserAbortedError } = await import("../ui/aborted");
  const blank = { genre: null, audience: null, narrativePov: null };
  objectScript = [{ options: [{ label: "青年", description: "成长" }] }];
  try {
    await expect(createNovel({ ...options(), id, channel: new FakeChannel([
      "", "仙侠", "第一人称", ["青年——成长"], "", false, "补充说明", "重视友情", null,
    ]) })).rejects.toBeInstanceOf(UserAbortedError);
    db.close();
    db = openDatabase(path);
    const novelStore = new NovelStore(db);
    expect(novelStore.getNovel(id)).toMatchObject(blank);
    const updateNovel = novelStore.updateNovel.bind(novelStore);
    novelStore.updateNovel = (...args) => {
      updateNovel(...args);
      throw new Error("确认事务中断");
    };
    const attempt = new FakeChannel([true]);
    await expect(createNovel({ ...options(), resumeRunId: runId, novelStore, channel: attempt })).rejects.toThrow("确认事务中断");
    expect(attempt.calls.map(({ method }) => method)).toEqual(["askConfirm"]);
    expect(attempt.views[0]).toMatchObject({ kind: "novel-basics", supplement: "重视友情" });
    db.close();
    db = openDatabase(path);
    expect(new NovelStore(db).getNovel(id)).toMatchObject(blank);

    await expect(createNovel({ ...options(), resumeRunId: runId, channel: new FakeChannel([true, null]) })).rejects.toBeInstanceOf(UserAbortedError);
    expect(new NovelStore(db).getNovel(id)).toMatchObject({ genre: "仙侠", narrativePov: "第一人称", audience: ["青年", "重视友情"] });
  } finally {
    db.close();
    deferredDirs.push(dir);
  }
});

test("世界观确认后重开库恢复：已确认主输入与世界观不重问", async () => {
  const dir = await mkdtemp(join(tmpdir(), "novel-create-resume-"));
  const path = join(dir, "test.db");
  let db = openDatabase(path);
  let runId = "";
  const { MemoryNovelStateStore } = await import("../state/memory-store");
  const options = () => ({
    store: new MemoryNovelStateStore(), novelStore: new NovelStore(db), characterStore: new CharacterStore(db),
    worldviewStore: new WorldviewStore(db), outlineStore: new OutlineStore(db),
    foreshadowStore: new ForeshadowStore(db), locationStore: new LocationStore(db),
    onRun: (run: { id: string }) => { runId = run.id; },
  });
  objectScript = [{ options: [{ label: "青年", description: "成长" }] }];
  textScript = [[[{ tool: "submit_worldview", args: { worldview: worldviewSubmission } }]]];
  try {
    await expect(createNovel({ ...options(), id: "create-resume-worldview", channel: new FakeChannel([
      "", "仙侠", "第三人称限知", ["青年——成长"], "", true, "九州大陆", true, null,
    ]) })).rejects.toBeInstanceOf((await import("../ui/aborted")).UserAbortedError);
    db.close();
    db = openDatabase(path);
    objectScript = [{ origin: "垄断", impact: "压迫", idealResolution: "自由" }];
    textScript = [
      [characterFields.map((f) => ({ tool: "save_field", args: f })), [{ tool: "submit_character", args: {} }]],
      [[{ tool: "save_outline", args: { ...outlineFixture, newCharacters: [], newForeshadows: [] } }]],
    ];
    const channel = new FakeChannel(["林恒", ...characterFields.map(() => true), true, "", "垄断灵脉", true, PLOT_MODE, plotSubmit, 5, 1, true]);
    const state = await createNovel({ ...options(), resumeRunId: runId, channel });
    expect(state.id).toBe("create-resume-worldview");
    expect(state.status).toBe("outlined");
    expect(state.params?.worldview).toEqual(worldviewFixture);
    expect(channel.calls[0]?.prompt).toContain("首个角色");
    expect(new CharacterStore(db).listCharacters(state.id)).toHaveLength(1);
    expect(textScript).toHaveLength(0);
    expect(objectScript).toHaveLength(0);
  } finally {
    db.close();
    deferredDirs.push(dir);
  }
});

test("大纲确认后建卡失败：outlined 内存态仍可补完，完成后按 ID 返回完整结果", async () => {
  const dir = await mkdtemp(join(tmpdir(), "novel-create-outline-resume-"));
  const db = openDatabase(join(dir, "test.db"));
  const { MemoryNovelStateStore } = await import("../state/memory-store");
  const options = {
    id: "create-resume-outline", store: new MemoryNovelStateStore(), novelStore: new NovelStore(db),
    characterStore: new CharacterStore(db), worldviewStore: new WorldviewStore(db), outlineStore: new OutlineStore(db),
    foreshadowStore: new ForeshadowStore(db), locationStore: new LocationStore(db),
  };
  let runId = "";
  objectScript = [
    { options: [{ label: "青年", description: "成长" }] },
    { origin: "垄断", impact: "压迫", idealResolution: "自由" },
  ];
  textScript = [
    [[{ tool: "submit_worldview", args: { worldview: worldviewSubmission } }]],
    [characterFields.map((f) => ({ tool: "save_field", args: f })), [{ tool: "submit_character", args: {} }]],
    [[{ tool: "save_outline", args: outlineFixture }]],
    [[{ tool: "模拟中断", args: {} }]],
  ];
  try {
    await expect(createNovel({ ...options, onRun: (run: { id: string }) => { runId = run.id; }, channel: new FakeChannel([
      "", "仙侠", "第三人称限知", ["青年——成长"], "", true, "九州大陆", true, "林恒",
      ...characterFields.map(() => true), true, "", "垄断灵脉", true, PLOT_MODE, plotSubmit, 5, 1, true,
    ]) })).rejects.toThrow("模拟中断");
    const nodeIds = options.outlineStore.listOutlineNodes(options.id).map((n) => n.id);
    textScript = [[[{ tool: "save_character", args: autoCard }]]];
    const channel = new ResumePreviewChannel([]);
    const state = await createNovel({ ...options, resumeRunId: runId, channel });
    expect(channel.saved.get("conflict")).toEqual([{ kind: "conflict", conflict: {
      origin: "垄断", impact: "压迫", idealResolution: "自由",
    } }]);
    expect(channel.saved.get("plot-direction")).toEqual([{ kind: "plot-direction", direction: plotDirectionFixture }]);
    expect(channel.saved.get("outline")?.[0]).toMatchObject({ kind: "outline", detail: "full", outline: {
      title: outlineFixture.title, parts: outlineFixture.parts,
    } });
    expect(channel.views.some(view => view.kind === "outline")).toBe(false);
    expect(textScript).toHaveLength(0);
    expect(options.characterStore.listCharacters(options.id)).toHaveLength(2);
    expect(options.foreshadowStore.listForeshadows(options.id)).toHaveLength(1);
    expect(options.outlineStore.listOutlineNodes(options.id).map((n) => n.id)).toEqual(nodeIds);
    expect(channel.calls).toEqual([]);
    expect(await createNovel({ ...options, channel })).toEqual(state);
    expect(await createNovel({ ...options, store: new MemoryNovelStateStore(), channel })).toEqual(state);
    expect(await createNovel({ ...options, resumeRunId: runId, store: new MemoryNovelStateStore(), channel })).toEqual(state);
  } finally {
    db.close();
    deferredDirs.push(dir);
  }
});

test("建树事务内 novels 回填失败：整棵树回滚，恢复后只建一次并补完清单", async () => {
  const dir = await mkdtemp(join(tmpdir(), "novel-create-tree-tx-"));
  const db = openDatabase(join(dir, "test.db"));
  const { MemoryNovelStateStore } = await import("../state/memory-store");
  const novelStore = new NovelStore(db);
  const options = {
    id: "create-tree-tx", store: new MemoryNovelStateStore(), novelStore,
    characterStore: new CharacterStore(db), worldviewStore: new WorldviewStore(db),
    outlineStore: new OutlineStore(db), foreshadowStore: new ForeshadowStore(db), locationStore: new LocationStore(db),
  };
  objectScript = [
    { options: [{ label: "青年", description: "成长" }] },
    { origin: "垄断", impact: "压迫", idealResolution: "自由" },
  ];
  textScript = [
    [[{ tool: "submit_worldview", args: { worldview: worldviewSubmission } }]],
    [characterFields.map((f) => ({ tool: "save_field", args: f })), [{ tool: "submit_character", args: {} }]],
    [[{ tool: "save_outline", args: outlineFixture }]],
  ];
  // 建树之后、同一事务提交前注入一次失败：树与阶段结果必须整体回滚，
  // 否则恢复时「当前树为空」的前置校验会拒绝，整条流程永久失败
  const saveOutlineTree = options.outlineStore.saveOutlineTree.bind(options.outlineStore);
  let injected = false;
  options.outlineStore.saveOutlineTree = (...args: Parameters<typeof saveOutlineTree>) => {
    const nodes = saveOutlineTree(...args);
    if (!injected) {
      injected = true;
      throw new Error("模拟：建树后回填 novels 失败");
    }
    return nodes;
  };
  let runId = "";
  try {
    await expect(createNovel({
      ...options, onRun: (run: { id: string }) => { runId = run.id; },
      channel: new FakeChannel([
        "", "仙侠", "第三人称限知", ["青年——成长"], "", true, "九州大陆", true, "林恒",
        ...characterFields.map(() => true), true, "", "垄断灵脉", true, PLOT_MODE, plotSubmit, 5, 1, true,
      ]),
    })).rejects.toThrow("模拟：建树后回填 novels 失败");
    expect(new OutlineStore(db).listOutlineNodes(options.id)).toHaveLength(0);
    expect(novelStore.getNovel(options.id)?.description).toBeNull();
    options.outlineStore.saveOutlineTree = saveOutlineTree;

    // 恢复：已确认的方案直接复用，只建一次树并补完地点、角色与伏笔
    textScript = [[[{ tool: "save_character", args: autoCard }]]];
    const channel = new FakeChannel([]);
    const state = await createNovel({ ...options, resumeRunId: runId, channel });
    expect(state.status).toBe("outlined");
    expect(channel.calls).toEqual([]);
    expect(new OutlineStore(db).listOutlineNodes(options.id)).toHaveLength(6);
    expect(novelStore.getNovel(options.id)).toMatchObject({
      name: "灵脉遗孤", description: outlineFixture.logline, theme: "反抗垄断",
    });
    expect(new LocationStore(db).listLocations(options.id).map((l) => l.location.name)).toEqual(["青云城"]);
    expect(new CharacterStore(db).listCharacters(options.id).map((c) => c.character.basicInfo.name)).toEqual(["林恒", "萧无咎"]);
    expect(new ForeshadowStore(db).listForeshadows(options.id)).toHaveLength(1);
    expect(textScript).toHaveLength(0);
  } finally {
    db.close();
    deferredDirs.push(dir);
  }
});

describe("交互角色同名保护", () => {
  async function setupCreation() {
    const db = openDatabase(":memory:");
    testDatabases.push(db);
    const { MemoryNovelStateStore } = await import("../state/memory-store");
    const { WorkflowInstanceStore } = await import("../state/workflow-instance-store");
    objectScript = [
      { options: [{ label: "青年", description: "成长" }] },
      { origin: "垄断", impact: "压迫", idealResolution: "自由" },
    ];
    textScript = [[[{ tool: "submit_worldview", args: { worldview: worldviewSubmission } }]]];
    return {
      id: "same-name", store: new MemoryNovelStateStore(), novelStore: new NovelStore(db),
      characterStore: new CharacterStore(db), worldviewStore: new WorldviewStore(db),
      outlineStore: new OutlineStore(db), foreshadowStore: new ForeshadowStore(db),
      locationStore: new LocationStore(db), instanceStore: new WorkflowInstanceStore(db),
    };
  }
  const start = ["", "仙侠", "第三人称限知", ["青年——成长"], "", true, "九州大陆", true];
  const confirmFields = characterFields.map(() => true);
  const finish = ["", "垄断灵脉", true, PLOT_MODE, plotSubmit, 5, 1, true];
  const outline = [[{ tool: "save_outline", args: {
    ...outlineFixture, newCharacters: [], newForeshadows: [], newLocations: [],
  } }]];
  function card(role: string) {
    return [
      characterFields.map(f => ({ tool: "save_field", args: f.field === "narrativeRole" ? { ...f, summary: role } : f })),
      [{ tool: "submit_character", args: {} }],
    ];
  }

  test("新建大纲归并仅在梗概出现的角色，保留作者指定的真实身份", async () => {
    const options = await setupCreation();
    const args = structuredClone(outlineFixture);
    args.newForeshadows = [];
    args.parts[0]!.acts[0]!.summary = "黑衣人送信";
    args.newCharacters = [{ name: "黑衣人", tempId: "N1", description: "隐瞒身份" }];
    textScript.push(card("主角"), [[{ tool: "save_outline", args }]]);
    const channel = new FakeChannel([...start, "林恒", ...confirmFields, true, ...finish.slice(0, -1),
      false, "归并「黑衣人」", "1. 林恒 · 主角", true]);
    await createNovel({ ...options, channel });
    const [lin] = options.characterStore.listCharacters(options.id);
    expect(options.characterStore.outlineAliases(options.id, 1)).toEqual([
      { alias: "黑衣人", characterId: lin!.id, name: "林恒" },
    ]);
    expect(channel.calls.at(-1)?.prompt).toContain("「黑衣人」对应「林恒」");
  });

  test("第二位与主角重名时请作者另取姓名，确认卡、入库与大纲参数一致", async () => {
    const options = await setupCreation();
    textScript.push(card("主角"), card("反派"), outline);
    const channel = new FakeChannel([
      ...start, "林恒", ...confirmFields, true,
      "另一位林恒", " 林恒　", "  林桓 ", ...confirmFields, true, ...finish,
    ]);
    const state = await createNovel({ ...options, channel });
    const cards = channel.views.flatMap(v => v.kind === "character-card" ? [v.character] : []);
    expect(cards.map(c => [c.basicInfo.name, c.core.narrativeRole])).toEqual([["林恒", "主角"], ["林桓", "反派"]]);
    expect(channel.views.flatMap(v => v.kind === "field-summary" && v.label === "姓名" ? [v.summary] : []))
      .toEqual(["林恒", "林桓"]);
    expect(channel.calls.filter(c => c.prompt.includes("已有角色「林恒」"))).toHaveLength(2);
    expect(state.params?.characters).toEqual(cards);
    expect(options.characterStore.listCharacters(options.id).map(c => c.character)).toEqual(cards);
  });

  test("姓名字段确认后被占用，整卡确认前再次检查", async () => {
    const options = await setupCreation();
    textScript.push(card("主角"), outline);
    const channel = new FakeChannel([...start, "林恒", ...confirmFields, "苏晚", true, ...finish]);
    const confirm = channel.askConfirm.bind(channel);
    channel.askConfirm = async (prompt, opts) => {
      const answer = await confirm(prompt, opts);
      if (opts?.view?.kind === "field-summary" && opts.view.label === "姓名") {
        options.characterStore.addCharacter(options.id, { ...autoCard, basicInfo: { name: "林恒" } });
      }
      return answer;
    };
    await createNovel({ ...options, channel });
    expect(channel.views.flatMap(v => v.kind === "character-card" ? [v.character.basicInfo.name] : [])).toEqual(["苏晚"]);
    expect(options.characterStore.listCharacters(options.id).map(c => c.character.basicInfo.name)).toEqual(["林恒", "苏晚"]);
  });

  test("整卡确认后写库前发生重名，恢复仅处理冲突，不重跑角色 Agent", async () => {
    const options = await setupCreation();
    textScript.push(card("主角"));
    const channel = new FakeChannel([...start, "林恒", ...confirmFields, true, null]);
    const confirm = channel.askConfirm.bind(channel);
    channel.askConfirm = async (prompt, opts) => {
      const answer = await confirm(prompt, opts);
      if (opts?.view?.kind === "character-card") {
        options.characterStore.addCharacter(options.id, { ...autoCard, basicInfo: { name: "林恒" } });
      }
      return answer;
    };
    await expect(createNovel({ ...options, channel })).rejects.toThrow("用户终止");
    expect(channel.calls.at(-1)?.prompt).toContain("已有角色「林恒」");
    textScript.push(outline);
    const resumed = new FakeChannel(["苏晚", true, ...finish]);
    const state = await createNovel({ ...options, channel: resumed });
    const rows = options.characterStore.listCharacters(options.id);
    expect(rows.map(r => r.character.core.narrativeRole)).toEqual(["反派", "主角"]);
    expect(rows[1]?.character.basicInfo.name).toBe("苏晚");
    expect(state.params?.characters).toEqual(rows.map(row => row.character));
    expect(resumed.views.filter(v => v.kind === "field-summary")).toHaveLength(0);
  });

  test("整卡已接纳但 build_card 尚未提交，恢复不重问描述或角色卡", async () => {
    const options = await setupCreation();
    textScript.push([...card("主角"), [{ tool: "模拟确认后中断", args: {} }]]);
    const channel = new FakeChannel([...start, "林恒", ...confirmFields, true]);
    await expect(createNovel({ ...options, channel })).rejects.toThrow("模拟确认后中断");
    expect(options.characterStore.listCharacters(options.id)).toHaveLength(0);
    textScript.push(outline);
    const resumed = new ResumePreviewChannel(finish);
    await createNovel({ ...options, channel: resumed });
    expect(resumed.saved.has("character")).toBe(false);
    expect(resumed.calls[0]?.prompt).toContain("下一个角色");
    expect(options.characterStore.listCharacters(options.id).map(c => c.character.basicInfo.name)).toEqual(["林恒"]);
  });

  test("persist 已提交而子实例未完成时，恢复直接交付原卡", async () => {
    const options = await setupCreation();
    textScript.push(card("主角"));
    const instances = options.instanceStore;
    const complete = instances.complete.bind(instances);
    instances.complete = (target, result) => {
      if (instances.require(target.id).kind === "character") throw new Error("模拟交付中断");
      return complete(target, result);
    };
    const channel = new FakeChannel([...start, "林恒", ...confirmFields, true]);
    await expect(createNovel({ ...options, channel })).rejects.toThrow("模拟交付中断");
    const original = options.characterStore.listCharacters(options.id);
    expect(original).toHaveLength(1);
    instances.complete = complete;
    textScript.push(outline);
    const resumed = new ResumePreviewChannel(finish);
    const state = await createNovel({ ...options, channel: resumed });
    expect(resumed.saved.get("type")?.[0]?.kind).toBe("novel-basics");
    expect(resumed.saved.get("worldview")).toEqual([{ kind: "worldview", worldview: worldviewFixture }]);
    expect(resumed.saved.get("character")).toEqual([{ kind: "character-card", character: original[0]!.character }]);
    expect(resumed.saved.has("conflict")).toBe(false);
    expect(resumed.calls[0]?.prompt).toContain("下一个角色");
    expect(options.characterStore.listCharacters(options.id)).toEqual(original);
    expect(state.params?.characters).toEqual([original[0]!.character]);
  });
});

test("旧 create 根已有大纲结果且无剧情子实例：沿原路径收尾，不追问剧情走向", async () => {
  const db = openDatabase(":memory:");
  testDatabases.push(db);
  const { MemoryNovelStateStore } = await import("../state/memory-store");
  const { WorkflowInstanceStore } = await import("../state/workflow-instance-store");
  const { PlotDirectionStore } = await import("../state/plot-direction-store");
  const novelStore = new NovelStore(db);
  const worldviewStore = new WorldviewStore(db);
  const characterStore = new CharacterStore(db);
  const outlineStore = new OutlineStore(db);
  const foreshadowStore = new ForeshadowStore(db);
  const locationStore = new LocationStore(db);
  const id = "legacy-create-outline";
  novelStore.createNovel({ id, name: "旧书", genre: "仙侠", coreConflict: { origin: "垄断", impact: "压迫", idealResolution: "自由" } });
  worldviewStore.saveWorldview(id, worldviewFixture);
  const character = characterStore.addCharacter(id, {
    basicInfo: { name: "林恒" },
    core: { desire: "夺回灵脉", fear: "辜负同伴", narrativeRole: "主角" },
    background: "散修少年",
    creationPurpose: "承载主线",
    endingDirection: "打破垄断",
  }).character;
  outlineStore.saveOutlineTree(id, [{ name: "旧部", summary: "旧部梗概", acts: [{ name: "旧幕", summary: "旧幕梗概", keyPlotPoints: ["旧点"] }] }]);

  const instances = new WorkflowInstanceStore(db);
  const root = instances.createRoot({ kind: "create", novelId: id });
  const token = instances.acquireRoot(root.id);
  const finalState = {
    id, status: "outlined",
    createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    outline: { title: "旧书", logline: "旧 logline", parts: [] },
  };
  instances.update(token, {
    stage: "outline",
    result: {
      name: { novelName: "旧书" },
      type: "仙侠",
      pov: "第三人称限知",
      // 旧版数组代表三项已逐项入库，恢复时直接继续后续阶段
      audience: ["旧读者"],
      worldview: worldviewFixture,
      character: [character],
      conflict: { origin: "垄断", impact: "压迫", idealResolution: "自由" },
      outline: finalState,
    },
  });
  instances.releaseRoot(root.id, token.token);

  const channel = new FakeChannel([]);
  const state = await createNovel({
    id, channel, store: new MemoryNovelStateStore(), novelStore, worldviewStore,
    characterStore, outlineStore, foreshadowStore, locationStore, resumeRunId: root.id,
  });
  expect(state.status).toBe("outlined");
  expect(channel.calls).toEqual([]);
  expect(channel.plotDirectionAsks).toEqual([]);
  expect(new PlotDirectionStore(db).get(id)).toBeNull();
  expect(instances.listChildren(root.id).some((child) => child.kind === "plot-direction")).toBe(false);
  expect(instances.require(root.id).status).toBe("complete");
});

test("交互角色入库失败：恢复补写该角色，不重问已确认的卡", async () => {
  const dir = await mkdtemp(join(tmpdir(), "novel-create-char-persist-"));
  const db = openDatabase(join(dir, "test.db"));
  const { MemoryNovelStateStore } = await import("../state/memory-store");
  const characterStore = new CharacterStore(db);
  const options = {
    id: "create-char-persist", store: new MemoryNovelStateStore(), novelStore: new NovelStore(db),
    characterStore, worldviewStore: new WorldviewStore(db),
    outlineStore: new OutlineStore(db), foreshadowStore: new ForeshadowStore(db), locationStore: new LocationStore(db),
  };
  objectScript = [
    { options: [{ label: "青年", description: "成长" }] },
    { origin: "垄断", impact: "压迫", idealResolution: "自由" },
  ];
  textScript = [
    [[{ tool: "submit_worldview", args: { worldview: worldviewSubmission } }]],
    [characterFields.map((f) => ({ tool: "save_field", args: f })), [{ tool: "submit_character", args: {} }]],
    [[{ tool: "模拟中断", args: {} }]],
  ];
  // 角色卡已整卡确认、写库时抛错：persist 阶段结果与入库同事务，均未提交
  const addCharacter = characterStore.addCharacter.bind(characterStore);
  let failed = false;
  characterStore.addCharacter = (...args: Parameters<typeof addCharacter>) => {
    if (!failed) {
      failed = true;
      throw new Error("模拟：角色入库失败");
    }
    return addCharacter(...args);
  };
  let runId = "";
  try {
    await expect(createNovel({
      ...options, onRun: (run: { id: string }) => { runId = run.id; },
      channel: new FakeChannel([
        "", "仙侠", "第三人称限知", ["青年——成长"], "", true, "九州大陆", true, "林恒",
        ...characterFields.map(() => true), true,
      ]),
    })).rejects.toThrow("模拟：角色入库失败");
    expect(characterStore.listCharacters(options.id)).toHaveLength(0);

    // 恢复：已确认的角色卡不再询问（零交互），persist 补写入库后继续收集下一位
    characterStore.addCharacter = addCharacter;
    textScript = [
      [[{ tool: "save_outline", args: { ...outlineFixture, newCharacters: [], newForeshadows: [], newLocations: [] } }]],
    ];
    const channel = new FakeChannel(["", "垄断灵脉", true, PLOT_MODE, plotSubmit, 5, 1, true]);
    const state = await createNovel({ ...options, resumeRunId: runId, channel });
    expect(state.status).toBe("outlined");
    expect(characterStore.listCharacters(options.id).map((c) => c.character.basicInfo.name)).toEqual(["林恒"]);
    // 已确认角色的问答不再出现：交互只剩「下一位角色」的空回车、冲突描述与幕数表单
    expect(channel.calls.map((call) => call.method)).toEqual([
      "askText", "askText", "askConfirm", "askSelect", "askPlotDirection", "askInt", "askInt", "askConfirm",
    ]);
  } finally {
    db.close();
    deferredDirs.push(dir);
  }
});

test("世界观描述已提交后中断：恢复复用描述不重问，且根阶段指针与实际位置一致", async () => {
  const dir = await mkdtemp(join(tmpdir(), "novel-wv-description-"));
  const db = openDatabase(join(dir, "test.db"));
  const { MemoryNovelStateStore } = await import("../state/memory-store");
  const novelStore = new NovelStore(db);
  const options = {
    id: "create-wv-description", store: new MemoryNovelStateStore(), novelStore,
    characterStore: new CharacterStore(db), worldviewStore: new WorldviewStore(db),
    outlineStore: new OutlineStore(db), foreshadowStore: new ForeshadowStore(db), locationStore: new LocationStore(db),
  };
  objectScript = [
    { options: [{ label: "青年", description: "成长" }] },
    { origin: "垄断", impact: "压迫", idealResolution: "自由" },
  ];
  // 描述提交后、世界观收集阶段中断
  textScript = [];
  let runId = "";
  try {
    await expect(createNovel({
      ...options, onRun: (run: { id: string }) => { runId = run.id; },
      channel: new FakeChannel([
        "", "仙侠", "第三人称限知", ["青年——成长"], "", true, "九州大陆，灵脉断绝的世界",
      ]),
    })).rejects.toThrow("textScript 脚本耗尽");
    // 世界观描述已作为子实例的 description 阶段产物持久化
    const { WorkflowInstanceStore } = await import("../state/workflow-instance-store");
    const instances = new WorkflowInstanceStore(db);
    const wvChild = instances.listChildren(runId).find((c) => c.kind === "worldview")!;
    expect((wvChild.result as Record<string, unknown>).description).toBe("九州大陆，灵脉断绝的世界");

    // 恢复：不再出现世界观描述提问（交互从角色描述开始）
    textScript = [
      [[{ tool: "submit_worldview", args: { worldview: worldviewSubmission } }]],
      [characterFields.map((f) => ({ tool: "save_field", args: f })), [{ tool: "submit_character", args: {} }]],
      [[{ tool: "save_outline", args: { ...outlineFixture, newCharacters: [], newForeshadows: [], newLocations: [] } }]],
    ];
    const channel = new FakeChannel([true, "林恒", ...characterFields.map(() => true), true, "", "垄断灵脉", true, PLOT_MODE, plotSubmit, 5, 1, true]);
    const state = await createNovel({ ...options, resumeRunId: runId, channel });
    expect(state.status).toBe("outlined");
    expect(channel.calls.some((call) => call.prompt.includes("世界观构想"))).toBe(false);
    // 根阶段指针与实际执行位置一致（大纲子实例挂在 outline 阶段下）
    const root = instances.require(runId);
    expect(root.stage).toBe("outline");
    expect(instances.listChildren(runId).find((c) => c.kind === "outline")?.parentStage).toBe("outline");
  } finally {
    db.close();
    deferredDirs.push(dir);
  }
});

describe("世界观确认门与按反馈修订（工具契约）", () => {
  const baseAnswers = ["", "仙侠", "第三人称限知", ["青年——成长"], "", true, "九州大陆，灵脉断绝的修仙世界"];
  /** 首次提交：两个可选字段显式给出 */
  const submission = {
    background: { geography: "九州大陆", fantasyAttributes: "修仙世界，灵脉决定寿元", realWorldMapping: null },
    taboos: ["不可出现现代科技", "不可违抗皇权"],
  };

  function makeOptions(db: ReturnType<typeof openDatabase>) {
    return {
      store: memoryNovelStateStore,
      novelStore: new NovelStore(db),
      characterStore: new CharacterStore(db),
      worldviewStore: new WorldviewStore(db),
      outlineStore: new OutlineStore(db),
      foreshadowStore: new ForeshadowStore(db),
      locationStore: new LocationStore(db),
    };
  }

  /** 只统计世界观确认门自己的确认（不含创作条件确认） */
  const confirms = (channel: { calls: { method: string; prompt: string }[] }) =>
    channel.calls.filter((call) => call.method === "askConfirm" && call.prompt.includes("世界观")).length;
  const submit = { tool: "submit_worldview", args: {} };

  test("确认前零写入；拒绝后一句话两处改动生效，未涉及字段逐字不变", async () => {
    const db = openDatabase(":memory:");
    testDatabases.push(db);
    const id = "wv-gate-revise";
    const worldviewStore = new WorldviewStore(db);
    toolResults = [];
    objectScript = [{ options: [{ label: "青年", description: "成长" }] }];
    textScript = [[
      [{ tool: "submit_worldview", args: { worldview: submission } }],
      [{
        tool: "revise_worldview",
        args: {
          edits: [
            { sources: [1], field: "geography", op: "set", value: "东海群岛" },
            { sources: [1], field: "fantasyAttributes", op: "clear" },
          ],
        },
      }],
      [submit],
    ]];
    const channel = new FakeChannel([
      ...baseAnswers,
      false, "背景放到海边并把架空属性去掉",
      true,
      null,
    ]);
    let rowAtFirstConfirm: unknown = "未执行";
    const askConfirm = channel.askConfirm.bind(channel);
    channel.askConfirm = async (prompt, options) => {
      if (rowAtFirstConfirm === "未执行") rowAtFirstConfirm = worldviewStore.getWorldview(id) ?? null;
      return askConfirm(prompt, options);
    };
    await expect(createNovel({ id, channel, ...makeOptions(db) }))
      .rejects.toBeInstanceOf((await import("../ui/aborted")).UserAbortedError);

    expect(rowAtFirstConfirm).toBeNull();
    expect(worldviewStore.getWorldview(id)?.worldview).toEqual({
      background: { geography: "东海群岛" },
      taboos: ["不可出现现代科技", "不可违抗皇权"],
    });
    // 首次确认没有改动清单；修订后第二张卡带两处改动，出处都是第 1 句
    const views = channel.views.filter((view) => view.kind === "worldview");
    expect(views[0]).not.toHaveProperty("changes");
    expect(views[1]).toMatchObject({ kind: "worldview" });
    if (views[1]?.kind === "worldview") {
      expect(views[1].changes).toEqual([
        { sources: [1], field: "geography", op: "set", before: "九州大陆", after: "东海群岛" },
        { sources: [1], field: "fantasyAttributes", op: "clear", before: "修仙世界，灵脉决定寿元" },
      ]);
    }
    expect(confirms(channel)).toBe(2);
    expect(toolResults.find((entry) => entry.tool === "revise_worldview")?.result)
      .toMatchObject({ ok: true, seq: 2 });
  });

  test("漏引短句：提交被拒并返回未引用序号，补齐后出卡并列出未采纳项", async () => {
    const db = openDatabase(":memory:");
    testDatabases.push(db);
    const id = "wv-gate-coverage";
    toolResults = [];
    objectScript = [{ options: [{ label: "青年", description: "成长" }] }];
    textScript = [[
      [{ tool: "submit_worldview", args: { worldview: submission } }],
      [{
        tool: "revise_worldview",
        args: { edits: [{ sources: [1], field: "geography", op: "set", value: "东海群岛" }] },
      }],
      [submit],
      [{
        tool: "revise_worldview",
        args: { edits: [], ignored: [{ sources: [2], reason: "客套话，无需修改" }] },
      }],
      [submit],
    ]];
    const channel = new FakeChannel([
      ...baseAnswers,
      false, "改地理。辛苦了",
      true,
      null,
    ]);
    await expect(createNovel({ id, channel, ...makeOptions(db) }))
      .rejects.toBeInstanceOf((await import("../ui/aborted")).UserAbortedError);

    const submits = toolResults.filter((entry) => entry.tool === "submit_worldview");
    expect(submits[1]?.result).toMatchObject({
      ok: false,
      unaddressed: [{ index: 2, text: "辛苦了" }],
    });
    expect(submits[2]?.result).toEqual({ ok: true });
    const views = channel.views.filter((view) => view.kind === "worldview");
    if (views[1]?.kind === "worldview") {
      expect(views[1].ignored).toEqual([{ index: 2, text: "辛苦了", reason: "客套话，无需修改" }]);
      expect(views[1].changes).toHaveLength(1);
    }
    expect(confirms(channel)).toBe(2);
    expect(new WorldviewStore(db).getWorldview(id)?.worldview.background.geography).toBe("东海群岛");
  });

  test("禁忌定位：原文不符整批被拒并返回实际原文；批内按快照序号生效", async () => {
    const db = openDatabase(":memory:");
    testDatabases.push(db);
    const id = "wv-gate-taboos";
    toolResults = [];
    objectScript = [{ options: [{ label: "青年", description: "成长" }] }];
    textScript = [[
      [{ tool: "submit_worldview", args: { worldview: submission } }],
      [{
        tool: "revise_worldview",
        args: { edits: [{ sources: [1], field: "taboos", op: "update", at: 2, expected: "错误的原文", value: "皇命可拒，但需付出代价" }] },
      }],
      [{
        tool: "revise_worldview",
        args: {
          edits: [
            { sources: [1], field: "taboos", op: "update", at: 2, expected: "不可违抗皇权", value: "皇命可拒，但需付出代价" },
            { sources: [2], field: "taboos", op: "remove", at: 1, expected: "不可出现现代科技" },
          ],
        },
      }],
      [submit],
    ]];
    const channel = new FakeChannel([
      ...baseAnswers,
      false, "第二条禁忌改一下，删掉第一条",
      true,
      null,
    ]);
    await expect(createNovel({ id, channel, ...makeOptions(db) }))
      .rejects.toBeInstanceOf((await import("../ui/aborted")).UserAbortedError);

    const revisions = toolResults.filter((entry) => entry.tool === "revise_worldview");
    expect(revisions[0]?.result).toMatchObject({ ok: false });
    expect(JSON.stringify(revisions[0]?.result)).toContain("第 2 条禁忌的当前原文是「不可违抗皇权」");
    expect(revisions[1]?.result).toMatchObject({ ok: true });
    expect(new WorldviewStore(db).getWorldview(id)?.worldview).toEqual({
      background: { geography: "九州大陆", fantasyAttributes: "修仙世界，灵脉决定寿元" },
      taboos: ["皇命可拒，但需付出代价"],
    });
  });

  test("删除最后一条禁忌被拒；同一批新增后再删可以完成替换", async () => {
    const db = openDatabase(":memory:");
    testDatabases.push(db);
    const id = "wv-gate-last-taboo";
    toolResults = [];
    objectScript = [{ options: [{ label: "青年", description: "成长" }] }];
    textScript = [[
      [{ tool: "submit_worldview", args: { worldview: { background: { geography: "孤岛", fantasyAttributes: null, realWorldMapping: null }, taboos: ["唯一禁忌"] } } }],
      [{ tool: "revise_worldview", args: { edits: [{ sources: [1], field: "taboos", op: "remove", at: 1, expected: "唯一禁忌" }] } }],
      [{
        tool: "revise_worldview",
        args: {
          edits: [
            { sources: [1], field: "taboos", op: "add", value: "新的唯一禁忌" },
            { sources: [1], field: "taboos", op: "remove", at: 1, expected: "唯一禁忌" },
          ],
        },
      }],
      [submit],
    ]];
    const channel = new FakeChannel([
      ...baseAnswers,
      false, "换一条禁忌",
      true,
      null,
    ]);
    await expect(createNovel({ id, channel, ...makeOptions(db) }))
      .rejects.toBeInstanceOf((await import("../ui/aborted")).UserAbortedError);

    const revisions = toolResults.filter((entry) => entry.tool === "revise_worldview");
    expect(JSON.stringify(revisions[0]?.result)).toContain("至少保留一条禁忌");
    expect(revisions[1]?.result).toMatchObject({ ok: true });
    expect(new WorldviewStore(db).getWorldview(id)?.worldview.taboos).toEqual(["新的唯一禁忌"]);
  });

  test("无草稿不带参数、缺可选键、已有草稿再带参、已接纳后重复调用各自按契约返回", async () => {
    const db = openDatabase(":memory:");
    testDatabases.push(db);
    const id = "wv-gate-contract";
    toolResults = [];
    objectScript = [{ options: [{ label: "青年", description: "成长" }] }];
    textScript = [[
      [submit],
      [{ tool: "submit_worldview", args: { worldview: { background: { geography: "九州大陆" }, taboos: ["不可出现现代科技"] } } }],
      [{ tool: "submit_worldview", args: { worldview: submission } }],
      [{ tool: "submit_worldview", args: { worldview: submission } }],
      [{
        tool: "revise_worldview",
        args: { edits: [{ sources: [1], field: "geography", op: "set", value: "东海群岛" }] },
      }],
      [submit],
      [submit],
      [{ tool: "submit_worldview", args: { worldview: submission } }],
    ]];
    const channel = new FakeChannel([
      ...baseAnswers,
      false, "背景改到东海群岛",
      true,
      null,
    ]);
    await expect(createNovel({ id, channel, ...makeOptions(db) }))
      .rejects.toBeInstanceOf((await import("../ui/aborted")).UserAbortedError);

    const submits = toolResults.filter((entry) => entry.tool === "submit_worldview");
    expect(submits[0]?.result).toMatchObject({ ok: false });
    expect(JSON.stringify(submits[0]?.result)).toContain("尚无世界观草稿");
    expect(submits[1]?.result).toMatchObject({ ok: false });
    expect(JSON.stringify(submits[1]?.result)).toContain("fantasyAttributes");
    expect(submits[3]?.result).toMatchObject({ ok: false });
    expect(JSON.stringify(submits[3]?.result)).toContain("已有世界观草稿");
    expect(submits[4]?.result).toEqual({ ok: true });
    expect(submits[5]?.result).toEqual({ ok: true });
    expect(submits[6]?.result).toEqual({ ok: true });
    expect(confirms(channel)).toBe(2);
    expect(new WorldviewStore(db).getWorldview(id)?.worldview.background.geography).toBe("东海群岛");
  });

  test("步数用尽但草稿有效：代码直接出确认卡，确认后入库", async () => {
    const db = openDatabase(":memory:");
    testDatabases.push(db);
    const id = "wv-gate-fallback-ok";
    toolResults = [];
    objectScript = [{ options: [{ label: "青年", description: "成长" }] }];
    // 第一次模型调用只提交被拒，第二次调用没有输出 → 步数耗尽后走兜底确认
    textScript = [
      [[{ tool: "submit_worldview", args: { worldview: submission } }]],
      [],
    ];
    const channel = new FakeChannel([
      ...baseAnswers,
      false, "背景改到东海群岛",
      true,
      null,
    ]);
    await expect(createNovel({ id, channel, ...makeOptions(db) }))
      .rejects.toBeInstanceOf((await import("../ui/aborted")).UserAbortedError);

    expect(confirms(channel)).toBe(2);
    expect(channel.views.filter((view) => view.kind === "worldview")).toHaveLength(2);
    expect(new WorldviewStore(db).getWorldview(id)?.worldview.background.geography).toBe("九州大陆");
  });

  test("步数用尽且反馈未处理：兜底确认卡列出仍未处理的反馈", async () => {
    const db = openDatabase(":memory:");
    testDatabases.push(db);
    const id = "wv-gate-fallback-unaddressed";
    toolResults = [];
    objectScript = [{ options: [{ label: "青年", description: "成长" }] }];
    // 提交被拒后模型没有机会修改就耗尽步数：两条反馈都还没被处理
    textScript = [
      [[{ tool: "submit_worldview", args: { worldview: submission } }]],
      [],
    ];
    const channel = new FakeChannel([
      ...baseAnswers,
      false, "改地理。再加一条禁忌",
      true,
      null,
    ]);
    await expect(createNovel({ id, channel, ...makeOptions(db) }))
      .rejects.toBeInstanceOf((await import("../ui/aborted")).UserAbortedError);

    const fallbackPrompt = channel.calls
      .filter((call) => call.method === "askConfirm")
      .at(-1)?.prompt;
    expect(fallbackPrompt).toContain("2 条反馈未处理");
    const lastView = channel.views.filter((view) => view.kind === "worldview").at(-1);
    expect(lastView?.unaddressed?.map((item) => item.text)).toEqual(["改地理", "再加一条禁忌"]);
    // 确认后仍然入库（兜底路径行为不变）
    expect(new WorldviewStore(db).getWorldview(id)?.worldview.background.geography).toBe("九州大陆");
  });

  test("步数用尽且兜底确认被拒：可读错误、库内零写入", async () => {
    const db = openDatabase(":memory:");
    testDatabases.push(db);
    const id = "wv-gate-fallback-fail";
    toolResults = [];
    objectScript = [{ options: [{ label: "青年", description: "成长" }] }];
    textScript = [
      [[{ tool: "submit_worldview", args: { worldview: submission } }]],
      [],
    ];
    const channel = new FakeChannel([
      ...baseAnswers,
      false, "背景改到东海群岛",
      false,
    ]);
    await expect(createNovel({ id, channel, ...makeOptions(db) })).rejects.toThrow("未能在");
    expect(new WorldviewStore(db).getWorldview(id)).toBeUndefined();
  });

  test("断点 B（全链路）：拒绝并落库后中断，恢复按已落库反馈修改后确认入库", async () => {
    const db = openDatabase(":memory:");
    testDatabases.push(db);
    const id = "wv-gate-breakpoint-b";
    toolResults = [];
    objectScript = [{ options: [{ label: "青年", description: "成长" }] }];
    // 第一次调用提交被拒；续跑调用没有输出 → 步数用尽走兜底确认，再用中止模拟「修改前中断」
    textScript = [[[{ tool: "submit_worldview", args: { worldview: submission } }]], []];
    let runId = "";
    const firstChannel = new FakeChannel([...baseAnswers, false, "把地理改成东海群岛", null]);
    await expect(createNovel({ id, channel: firstChannel, onRun: (run) => { runId = run.id; }, ...makeOptions(db) }))
      .rejects.toBeInstanceOf((await import("../ui/aborted")).UserAbortedError);
    expect(new WorldviewStore(db).getWorldview(id)).toBeUndefined();

    // 恢复：第一次请求就带着已落库的被拒结果，模型修改并提交，确认卡列出本轮改动
    textScript = [[[
      { tool: "revise_worldview", args: { edits: [{ sources: [1], field: "geography", op: "set", value: "东海群岛" }] } },
      { tool: "submit_worldview", args: {} },
    ]]];
    const resume = new FakeChannel([true, null]);
    await expect(createNovel({ id, channel: resume, resumeRunId: runId, ...makeOptions(db) }))
      .rejects.toBeInstanceOf((await import("../ui/aborted")).UserAbortedError);
    expect(textScript).toHaveLength(0);
    expect(resume.calls.map((call) => call.method)).toEqual(["askConfirm", "askText"]);
    const view = resume.views.find((item) => item.kind === "worldview");
    expect(view).toMatchObject({
      changes: [{ sources: [1], field: "geography", op: "set", after: "东海群岛" }],
    });
    expect(new WorldviewStore(db).getWorldview(id)?.worldview.background.geography).toBe("东海群岛");
  });

  test("断点 A：确认后、入库前中断，恢复零模型调用与零确认，补写入库", async () => {
    const db = openDatabase(":memory:");
    testDatabases.push(db);
    const id = "wv-gate-persist";
    toolResults = [];
    objectScript = [{ options: [{ label: "青年", description: "成长" }] }];
    const worldviewStore = new WorldviewStore(db);
    const saveWorldview = worldviewStore.saveWorldview.bind(worldviewStore);
    let failed = false;
    worldviewStore.saveWorldview = (...args) => {
      if (!failed) {
        failed = true;
        throw new Error("模拟：世界写入库失败");
      }
      return saveWorldview(...args);
    };
    textScript = [[[{ tool: "submit_worldview", args: { worldview: submission } }]]];
    let runId = "";
    const firstChannel = new FakeChannel([...baseAnswers, true]);
    await expect(createNovel({
      id, channel: firstChannel, onRun: (run) => { runId = run.id; }, ...makeOptions(db), worldviewStore,
    })).rejects.toThrow("模拟：世界写入库失败");
    expect(worldviewStore.getWorldview(id)).toBeUndefined();

    // 恢复：接纳凭据已落库，零模型调用、零确认；persist 补写后停在角色描述
    textScript = [];
    const resume = new FakeChannel([null]);
    await expect(createNovel({ id, channel: resume, resumeRunId: runId, ...makeOptions(db), worldviewStore }))
      .rejects.toBeInstanceOf((await import("../ui/aborted")).UserAbortedError);
    expect(textScript).toHaveLength(0);
    expect(resume.calls.map((call) => call.method)).toEqual(["askText"]);
    expect(worldviewStore.getWorldview(id)?.worldview).toEqual({
      background: { geography: "九州大陆", fantasyAttributes: "修仙世界，灵脉决定寿元" },
      taboos: ["不可出现现代科技", "不可违抗皇权"],
    });
  });
});
