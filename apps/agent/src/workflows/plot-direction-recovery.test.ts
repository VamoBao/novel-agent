import { modelMessageSchema } from "ai";
import { afterAll, describe, expect, mock, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Character } from "@novel/shared";

/**
 * 剧情走向断点矩阵 R1–R10（跨连接集成）。
 *
 * 与 index.test.ts 的单连接用例互补：这里每个窗口都经过「关闭原连接 →
 * 另起连接打开同一临时库 → 用原根 ID 走 createNovel 恢复入口」，断言
 * 业务行、阶段结果、检查点、模型调用数与失败分类。大纲阶段用已接纳提案
 * 或主动取消收口，确保剧情窗口的断言不被大纲模型调用污染。
 */

type GenerateObjectArgs = {
  model: unknown;
  system: string;
  prompt: string;
  schema: unknown;
};
let generateObjectCalls: GenerateObjectArgs[] = [];
let generateObjectScript: Array<unknown | Error> = [];
let textError: Error | null = null;
let outlineRequest = "";

const sdkModelMessageSchema = modelMessageSchema;
mock.module("ai", () => ({
  modelMessageSchema: sdkModelMessageSchema,
  tool: (spec: unknown) => spec,
  generateText: async (request: { system: string; messages: unknown[] }) => {
    outlineRequest = JSON.stringify([request.system, request.messages]);
    if (textError) throw textError;
    throw new Error("generateText 脚本未配置——出现计划外的大纲模型调用");
  },
  generateObject: async (args: GenerateObjectArgs) => {
    generateObjectCalls.push(args);
    const next = generateObjectScript.shift();
    if (next === undefined) throw new Error("generateObject 脚本耗尽——出现计划外的剧情模型调用");
    if (next instanceof Error) throw next;
    return { object: next };
  },
  hasToolCall: () => () => false,
  stepCountIs: () => () => false,
}));

const { createNovel } = await import("./create-novel");
const { openDatabase } = await import("../state/db");
const { NovelStore } = await import("../state/novel-store");
const { WorldviewStore } = await import("../state/worldview-store");
const { CharacterStore } = await import("../state/character-store");
const { OutlineStore } = await import("../state/outline-store");
const { ForeshadowStore } = await import("../state/foreshadow-store");
const { LocationStore } = await import("../state/location-store");
const { PlotDirectionStore } = await import("../state/plot-direction-store");
const { WorkflowInstanceStore } = await import("../state/workflow-instance-store");
const { MemoryNovelStateStore } = await import("../state/memory-store");
const { FakeChannel } = await import("../ui/fake-channel");
const { UserAbortedError } = await import("../ui/aborted");

const NOVEL_ID = "ffffffff-1111-7111-8111-222233334444";

const worldview = {
  background: { geography: "雾港与内河航道" },
  taboos: ["不可出现现代科技"],
};
const coreConflict = {
  origin: "父亲失踪真相被掩盖",
  impact: "女儿与家族决裂",
  idealResolution: "查明真相并完成告别",
};
const direction = {
  opening: "停航通知贴出的早晨，女儿在旧船票上认出父亲的笔迹。",
  trajectory: "她沿票根追查父亲最后一趟航程，从怀疑弃家出走到查明救人遇难。",
  ending: "她接受父亲已死，接过船桨，送完最后一班客人。",
  keyFrames: ["票根日期晚于报案日。", "获救乘客交出救生哨。"],
  constraints: [{ kind: "must_not" as const, text: "父亲复活" }],
};
const draft = { ...structuredClone(direction), trajectory: "" };
const polished = {
  opening: "润色后的起始。",
  trajectory: "润色后的走向。",
  ending: "润色后的结局。",
  keyFrames: ["润色后的第一帧。", "润色后的第二帧。"],
  constraints: structuredClone(direction.constraints),
};

const submit = { action: "submit" as const, form: structuredClone(direction) };

const tempDirs: string[] = [];
afterAll(async () => {
  for (const dir of tempDirs.splice(0)) {
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows 句柄延迟释放：不阻塞测试
    }
  }
});

async function tempPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "plot-recovery-"));
  tempDirs.push(dir);
  return join(dir, "test.db");
}

function buildStores(db: Database) {
  return {
    db,
    novelStore: new NovelStore(db),
    worldviewStore: new WorldviewStore(db),
    characterStore: new CharacterStore(db),
    outlineStore: new OutlineStore(db),
    foreshadowStore: new ForeshadowStore(db),
    locationStore: new LocationStore(db),
    plotDirectionStore: new PlotDirectionStore(db),
    instances: new WorkflowInstanceStore(db),
  };
}
type Stores = ReturnType<typeof buildStores>;

function seedNovel(stores: Stores): Character {
  stores.novelStore.createNovel({
    id: NOVEL_ID,
    name: "走向恢复测试",
    genre: "悬疑",
    audience: ["情感向悬疑读者"],
  });
  stores.novelStore.updateNovel(NOVEL_ID, { coreConflict });
  stores.worldviewStore.saveWorldview(NOVEL_ID, worldview);
  return stores.characterStore.addCharacter(NOVEL_ID, {
    basicInfo: { name: "林恒" },
    core: { desire: "查明父亲失踪真相", fear: "辜负父亲", narrativeRole: "主角" },
    background: "渡口长大的女儿",
    creationPurpose: "承载主线",
    endingDirection: "接过船桨",
  }).character;
}

/** 冲突及之前各阶段的已提交结果：恢复时全部命中缓存，不产生提问 */
function priorResult(character: Character): Record<string, unknown> {
  return {
    name: { novelName: "走向恢复测试" },
    type: "悬疑",
    pov: "第三人称限知",
    audience: ["情感向悬疑读者"],
    worldview,
    character: [character],
    conflict: coreConflict,
  };
}

/**
 * 写一个「已提交到冲突」的 create 根。direction 为 true 时同时写正式记录，
 * 用于模拟剧情阶段已交付后的窗口。
 */
function seedRoot(
  stores: Stores,
  character: Character,
  options: {
    stage?: string;
    result?: Record<string, unknown>;
    direction?: boolean;
  } = {},
): string {
  const root = stores.instances.createRoot({ kind: "create", novelId: NOVEL_ID });
  const token = stores.instances.acquireRoot(root.id);
  stores.instances.update(token, {
    stage: options.stage ?? "conflict",
    result: options.result ?? priorResult(character),
  });
  if (options.direction) stores.plotDirectionStore.saveOnce(NOVEL_ID, direction);
  stores.instances.releaseRoot(root.id, token.token);
  return root.id;
}

/** 在根行上执行一次带执行权的写入（失败根先恢复为 pending，不丢既有结果） */
function withRootToken(
  stores: Stores,
  rootId: string,
  action: (token: { id: string; token: string }) => void,
): void {
  if (stores.instances.require(rootId).status === "failure") stores.instances.retryRoot(rootId);
  const token = stores.instances.acquireRoot(rootId);
  const root = stores.instances.require(rootId);
  if (root.stage !== "plot_direction") {
    stores.instances.update(token, { stage: "plot_direction" });
  }
  try {
    action(token);
  } finally {
    stores.instances.releaseRoot(rootId, token.token);
  }
}

/** 写入剧情子实例的阶段结果 / 检查点；complete 给出时同时标记子实例完成 */
function seedPlotChild(
  stores: Stores,
  rootId: string,
  patch: {
    result?: unknown;
    checkpoint?: unknown;
    stage?: string;
    complete?: unknown;
  } = {},
): string {
  let childId = "";
  withRootToken(stores, rootId, (token) => {
    const root = stores.instances.require(rootId);
    const child = stores.instances.findOrCreateChild({
      parent: root,
      parentStage: "plot_direction",
      callKey: "plot-direction",
      kind: "plot-direction",
    });
    childId = child.id;
    const update: { stage?: string; result?: unknown; checkpoint?: unknown } = {};
    if (patch.stage !== undefined) update.stage = patch.stage;
    if (patch.result !== undefined) update.result = patch.result;
    if (patch.checkpoint !== undefined) update.checkpoint = patch.checkpoint;
    if (Object.keys(update).length > 0) {
      stores.instances.update({ id: child.id, token: token.token }, update);
    }
    if (patch.complete !== undefined) {
      stores.instances.complete({ id: child.id, token: token.token }, patch.complete);
    }
  });
  return childId;
}

/** 写入大纲子实例的阶段结果（提案 = 已接纳的完整大纲与空清单） */
function seedOutlineChild(
  stores: Stores,
  rootId: string,
  result: Record<string, unknown>,
): string {
  let childId = "";
  withRootToken(stores, rootId, (token) => {
    stores.instances.update(token, { stage: "outline" });
    const child = stores.instances.findOrCreateChild({
      parent: stores.instances.require(rootId),
      parentStage: "outline",
      callKey: "outline",
      kind: "outline",
    });
    childId = child.id;
    stores.instances.update({ id: child.id, token: token.token }, { result });
  });
  return childId;
}

function createOptions(stores: Stores, channel: InstanceType<typeof FakeChannel>) {
  return {
    channel,
    store: new MemoryNovelStateStore(),
    novelStore: stores.novelStore,
    worldviewStore: stores.worldviewStore,
    characterStore: stores.characterStore,
    outlineStore: stores.outlineStore,
    foreshadowStore: stores.foreshadowStore,
    locationStore: stores.locationStore,
    plotDirectionStore: stores.plotDirectionStore,
    instanceStore: stores.instances,
  };
}

function resetLlm(): void {
  outlineRequest = "";
  generateObjectCalls = [];
  generateObjectScript = [];
  textError = null;
}

function formal(stores: Stores) {
  return stores.plotDirectionStore.get(NOVEL_ID);
}

function plotChildren(stores: Stores, rootId: string) {
  return stores.instances.listChildren(rootId).filter((child) => child.kind === "plot-direction");
}

const acceptanceProposal = {
  outline: {
    title: "雾港归舟",
    logline: "女儿在停航前查明父亲救人的真相",
    theme: "告别与承担",
    parts: [
      {
        name: "第一部·归舟",
        summary: "从停航通知到最后一班客人",
        acts: [
          { name: "第一幕·旧票", summary: "女儿发现票根", keyPlotPoints: ["认出笔迹"] },
          { name: "第二幕·航迹", summary: "沿航线追查", keyPlotPoints: ["找到乘客"] },
          { name: "第三幕·归舟", summary: "接过船桨", keyPlotPoints: ["送完客人"] },
        ],
      },
    ],
  },
  newCharacters: [],
  newForeshadows: [],
  newLocations: [],
  directory: [],
  identityVersion: 1,
};

/** 已提交的 create 根（冲突为止）+ 已交付剧情走向；模拟「子完成根未消费」等窗口 */
function seedDeliveredRoot(stores: Stores, character: Character, options: {
  result?: Record<string, unknown>;
  stage?: string;
} = {}): string {
  const rootId = seedRoot(stores, character, {
    stage: options.stage ?? "plot_direction",
    result: options.result ?? priorResult(character),
    direction: true,
  });
  return rootId;
}

describe("跳过剧情走向", () => {
  test("跳过后保存空快照，大纲模型中断后按原来源恢复建树", async () => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const rootId = seedRoot(stores, seedNovel(stores));
    resetLlm();
    textError = new Error("大纲模型中断");
    const channel = new FakeChannel(["跳过", 3, 1]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toThrow("大纲模型中断");
    expect(channel.calls.map(call => call.method)).toEqual(["askSelect", "askInt", "askInt"]);
    expect(channel.notifies).toContain("剧情走向已跳过");
    expect(channel.views.some(view => view.kind === "plot-direction")).toBe(false);
    expect(generateObjectCalls).toHaveLength(0);
    expect(formal(stores)).toBeNull();
    expect(stores.instances.require(rootId).result).toMatchObject({
      plot_direction: { novelId: NOVEL_ID, skipped: true },
    });
    const plot = plotChildren(stores, rootId)[0]!;
    expect(plot.result).toEqual({ mode: "skip", delivery: { novelId: NOVEL_ID, skipped: true } });
    const outline = stores.instances.listChildren(rootId).find(child => child.kind === "outline")!;
    expect(outline.result).toMatchObject({ size: { actCount: 3, partCount: 1, plot: null } });
    expect(outlineRequest).toContain(coreConflict.origin);
    expect(outlineRequest).toContain(worldview.background.geography);
    expect(outlineRequest).toContain("林恒");
    expect(outlineRequest).toContain("共 3 幕");
    expect(outlineRequest).not.toMatch(/plotDirection|剧情走向|绝对不能出现|已跳过/);
    stores.db.close();

    stores = buildStores(openDatabase(path));
    resetLlm();
    stores.instances.retryRoot(rootId);
    // 模拟另一个入口写入首版，检验空快照与旧快照缺字段的区别。
    stores.plotDirectionStore.saveOnce(NOVEL_ID, direction);
    seedOutlineChild(stores, rootId, { ...outline.result as object, propose: acceptanceProposal });
    const resumed = new FakeChannel([]);
    const state = await createNovel({ ...createOptions(stores, resumed), resumeRunId: rootId });
    expect(resumed.calls).toEqual([]);
    expect(resumed.notifies).toContain("剧情走向已跳过");
    expect(state.params).not.toHaveProperty("plotDirection");
    expect(stores.plotDirectionStore.source(NOVEL_ID, 1)).toEqual({ origin: "none", plotVersion: null });
    expect(formal(stores)?.direction).toEqual(direction);
    stores.db.close();
  });

  test.each(["初选落盘", "子实例交付", "父级接收"])("%s 后恢复时直接询问幕数", async (point) => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const character = seedNovel(stores);
    const delivery = { novelId: NOVEL_ID, skipped: true };
    const rootId = seedRoot(stores, character, {
      result: point === "父级接收" ? { ...priorResult(character), plot_direction: delivery } : priorResult(character),
    });
    seedPlotChild(stores, rootId, point === "初选落盘"
      ? { result: { mode: "skip" } }
      : { complete: { mode: "skip", delivery } });
    stores.db.close();

    resetLlm();
    stores = buildStores(openDatabase(path));
    const channel = new FakeChannel([null]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toBeInstanceOf(UserAbortedError);
    expect(channel.calls.map(call => call.method)).toEqual(["askInt"]);
    expect(channel.notifies.filter(text => text === "剧情走向已跳过")).toHaveLength(1);
    expect(generateObjectCalls).toHaveLength(0);
    expect(formal(stores)).toBeNull();
    expect(stores.instances.require(rootId).result).toMatchObject({ plot_direction: delivery });
    stores.db.close();
  });
});

describe("R1–R2：冲突与剧情子实例边界", () => {
  test("R1 进入剧情阶段前后中断：冲突不重问，只建一个子实例，恢复从方式继续", async () => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const character = seedNovel(stores);
    const rootId = seedRoot(stores, character);
    stores.db.close();

    // 第一次恢复：已提交到冲突 → 只问剧情方式与表单，在表单处停止
    resetLlm();
    stores = buildStores(openDatabase(path));
    let channel = new FakeChannel(["手动填写", null]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toBeInstanceOf(UserAbortedError);
    expect(generateObjectCalls).toHaveLength(0);
    // 冲突阶段结果命中缓存、不再提问；唯一一次 askSelect 是剧情方式初选
    expect(channel.calls.filter((call) => call.method === "askSelect")).toHaveLength(1);
    expect(channel.calls.some((call) => call.prompt.includes("核心冲突"))).toBe(false);
    const children = plotChildren(stores, rootId);
    expect(children).toHaveLength(1);
    const childId = children[0]!.id;
    expect(stores.instances.require(childId).result).toMatchObject({ mode: "manual" });
    expect(formal(stores)).toBeNull();
    // 主动取消：保持 pending、无 reason、释放根锁
    expect(stores.instances.require(rootId)).toMatchObject({
      status: "pending", reason: null, stage: "plot_direction", ownerToken: null, ownerPid: null,
    });
    stores.db.close();

    // 第二次恢复：不重问方式、不重复建子行；提交后恰好一行正式记录
    stores = buildStores(openDatabase(path));
    channel = new FakeChannel([submit, null]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toBeInstanceOf(UserAbortedError);
    expect(channel.calls.some((call) => call.method === "askSelect")).toBe(false);
    expect(plotChildren(stores, rootId).map((child) => child.id)).toEqual([childId]);
    expect(formal(stores)?.direction).toEqual(direction);
    expect(generateObjectCalls).toHaveLength(0);
    // 大纲规模在剧情之后才问（剧情阶段已越过）
    expect(channel.calls.some((call) => call.method === "askInt")).toBe(true);
    stores.db.close();
  });

  test("R1 子行已创建但尚未写入阶段结果：恢复复用原主子行，不新建第二个", async () => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const character = seedNovel(stores);
    const rootId = seedRoot(stores, character);
    const childId = seedPlotChild(stores, rootId);
    stores.db.close();

    resetLlm();
    stores = buildStores(openDatabase(path));
    const channel = new FakeChannel(["手动填写", submit, null]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toBeInstanceOf(UserAbortedError);
    expect(plotChildren(stores, rootId).map((child) => child.id)).toEqual([childId]);
    expect(formal(stores)?.direction).toEqual(direction);
    expect(generateObjectCalls).toHaveLength(0);
    stores.db.close();
  });

  test("R2 方式已提交、编辑暂存后跨库恢复：回填最近草稿，不重问方式，0 次模型调用", async () => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const character = seedNovel(stores);
    const rootId = seedRoot(stores, character);
    stores.db.close();

    resetLlm();
    stores = buildStores(openDatabase(path));
    const description = "渡口最后一天\n父亲失踪的真相";
    let channel = new FakeChannel(["根据描述生成", { action: "saveDraft", form: draft, description }, null]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toBeInstanceOf(UserAbortedError);
    expect(stores.instances.require(plotChildren(stores, rootId)[0]!.id).checkpoint).toMatchObject({
      state: "editing", mode: "generate", form: draft, description, operation: 0,
    });
    stores.db.close();

    stores = buildStores(openDatabase(path));
    channel = new FakeChannel([submit, null]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toBeInstanceOf(UserAbortedError);
    expect(channel.calls.some((call) => call.method === "askSelect")).toBe(false);
    expect(channel.plotDirectionAsks[0]!.form).toEqual(draft);
    expect(channel.plotDirectionAsks[0]!.mode).toBe("generate");
    expect(channel.plotDirectionAsks[0]!.description).toBe(description);
    expect(formal(stores)?.direction).toEqual(direction);
    expect(generateObjectCalls).toHaveLength(0);
    stores.db.close();
  });
});

describe("R3–R4：请求与候选检查点", () => {
  test("R3 请求在途/响应未落库后跨库恢复：自动 0 次，显式重试恰好一次请求", async () => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const character = seedNovel(stores);
    const rootId = seedRoot(stores, character);
    stores.db.close();

    // 模型错误归 llm error；请求快照已写、检查点停在 requesting
    resetLlm();
    const apiError = Object.assign(new Error("模拟模型失败"), { name: "APICallError", statusCode: 503 });
    generateObjectScript = [apiError];
    stores = buildStores(openDatabase(path));
    let channel = new FakeChannel([
      "根据描述生成",
      { action: "generate", description: "女儿在渡船停航前查明父亲救人的真相。", form: structuredClone(draft) },
    ]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toThrow("模拟模型失败");
    expect(generateObjectCalls).toHaveLength(1);
    expect(stores.instances.require(rootId)).toMatchObject({ status: "failure", reason: "llm error" });
    const child = plotChildren(stores, rootId)[0]!;
    expect(child.checkpoint).toMatchObject({ state: "requesting", operation: 1, form: draft, original: draft });
    expect(child.reason).toBe("llm error");
    expect(formal(stores)).toBeNull();
    stores.db.close();

    // 恢复：先给重试/返回编辑，不自动计费重发；显式重试只请求一次
    resetLlm();
    generateObjectScript = [structuredClone(direction)];
    stores = buildStores(openDatabase(path));
    channel = new FakeChannel([{ action: "retry" }, submit, null]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toBeInstanceOf(UserAbortedError);
    expect(channel.plotDirectionAsks[0]!.actions).toEqual(["retry", "saveDraft", "switchMode"]);
    expect(channel.plotDirectionAsks[0]!.notice).toContain("上次请求没有保存结果");
    expect(channel.plotDirectionAsks[0]!.form).toEqual(draft);
    expect(channel.plotDirectionAsks[1]!.original).toEqual(draft);
    expect(generateObjectCalls).toHaveLength(1);
    expect(formal(stores)?.direction).toEqual(direction);
    stores.db.close();
  });

  test("R3 模型已响应但检查点未写入：恢复不自动重发，可退回编辑再提交", async () => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const character = seedNovel(stores);
    const rootId = seedRoot(stores, character);
    stores.db.close();

    resetLlm();
    generateObjectScript = [structuredClone(direction)];
    stores = buildStores(openDatabase(path));
    // 模拟「模型已返回、review 检查点写入前」失败：只拦 review 检查点的写入
    const realUpdate = stores.instances.update.bind(stores.instances);
    let failed = false;
    stores.instances.update = (target, patch) => {
      if (!failed && (patch.checkpoint as { state?: string } | undefined)?.state === "review") {
        failed = true;
        throw new Error("模拟：响应已回但检查点未写入");
      }
      return realUpdate(target, patch);
    };
    let channel = new FakeChannel([
      "根据描述生成",
      { action: "generate", description: "一段描述", form: structuredClone(draft) },
    ]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toThrow("响应已回但检查点未写入");
    expect(generateObjectCalls).toHaveLength(1);
    expect(plotChildren(stores, rootId)[0]!.checkpoint).toMatchObject({ state: "requesting", operation: 1 });
    expect(formal(stores)).toBeNull();
    stores.db.close();

    // 恢复：退回编辑（保存草稿）后走正常提交；不会自动重发模型
    resetLlm();
    stores = buildStores(openDatabase(path));
    channel = new FakeChannel([{ action: "saveDraft", form: draft, description: "重写的描述" }, submit, null]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toBeInstanceOf(UserAbortedError);
    expect(channel.plotDirectionAsks[0]!.actions).toEqual(["retry", "saveDraft", "switchMode"]);
    expect(channel.plotDirectionAsks[1]!.description).toBe("重写的描述");
    expect(generateObjectCalls).toHaveLength(0);
    expect(formal(stores)?.direction).toEqual(direction);
    stores.db.close();
  });

  test("R4 候选已保存后再次润色并跨库恢复：回填最新候选，零自动调用，过期候选不覆盖", async () => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const character = seedNovel(stores);
    const rootId = seedRoot(stores, character);
    stores.db.close();

    // 第一次生成 → 候选已存 → 停止
    resetLlm();
    generateObjectScript = [structuredClone(direction)];
    stores = buildStores(openDatabase(path));
    let channel = new FakeChannel([
      "根据描述生成",
      { action: "generate", description: "一段描述", form: structuredClone(draft) },
      null,
    ]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toBeInstanceOf(UserAbortedError);
    expect(plotChildren(stores, rootId)[0]!.checkpoint).toMatchObject({
      state: "review", operation: 1, form: direction,
    });
    stores.db.close();

    // 恢复后第二次润色（操作序号递增）→ 新候选 → 停止
    resetLlm();
    generateObjectScript = [{
      opening: polished.opening,
      trajectory: polished.trajectory,
      ending: polished.ending,
      keyFrames: [
        { index: 2, text: polished.keyFrames[1] },
        { index: 1, text: polished.keyFrames[0] },
      ],
    }];
    stores = buildStores(openDatabase(path));
    channel = new FakeChannel([
      { action: "polish", form: structuredClone(direction) },
      null,
    ]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toBeInstanceOf(UserAbortedError);
    expect(generateObjectCalls).toHaveLength(1);
    expect(channel.plotDirectionAsks[0]!.form).toEqual(direction);
    const checkpoint = plotChildren(stores, rootId)[0]!.checkpoint as { state: string; operation: number; candidate: unknown };
    expect(checkpoint).toMatchObject({ state: "review", operation: 2 });
    expect(checkpoint.candidate).toEqual(polished);
    stores.db.close();

    // 再恢复：回填第二次润色结果；提交值以作者最终表单为准
    resetLlm();
    stores = buildStores(openDatabase(path));
    channel = new FakeChannel([submit, null]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toBeInstanceOf(UserAbortedError);
    expect(channel.plotDirectionAsks[0]!.form).toEqual(polished);
    expect(generateObjectCalls).toHaveLength(0);
    expect(formal(stores)?.direction).toEqual(direction);
    stores.db.close();
  });
});

describe("R5–R6：compose / persist 事务边界", () => {
  test("R5 确认应答到达但 compose 未提交：恢复需再次确认，不写正式行", async () => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const character = seedNovel(stores);
    const rootId = seedRoot(stores, character);
    stores.db.close();

    // 拦截 compose 阶段结果写入：确认动作已发生，但阶段未提交
    resetLlm();
    stores = buildStores(openDatabase(path));
    const realUpdate = stores.instances.update.bind(stores.instances);
    let failed = false;
    stores.instances.update = (target, patch) => {
      if (!failed && patch.result && typeof patch.result === "object" && "compose" in patch.result) {
        failed = true;
        throw new Error("模拟：compose 未提交");
      }
      return realUpdate(target, patch);
    };
    let channel = new FakeChannel(["手动填写", submit]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toThrow("compose 未提交");
    expect(plotChildren(stores, rootId)[0]!.result).toMatchObject({ mode: "manual" });
    expect(formal(stores)).toBeNull();
    stores.db.close();

    // 恢复：检查点仍是编辑态 → 需要重新确认
    resetLlm();
    stores = buildStores(openDatabase(path));
    channel = new FakeChannel([submit, null]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toBeInstanceOf(UserAbortedError);
    expect(channel.calls.some((call) => call.method === "askSelect")).toBe(false);
    expect(channel.plotDirectionAsks).toHaveLength(1);
    expect(formal(stores)?.direction).toEqual(direction);
    expect(generateObjectCalls).toHaveLength(0);
    stores.db.close();
  });

  test("R5 compose 已提交但 persist 未开始：跨库恢复直接写库，无需再确认或调模型", async () => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const character = seedNovel(stores);
    const rootId = seedRoot(stores, character);
    stores.db.close();

    resetLlm();
    stores = buildStores(openDatabase(path));
    const realSave = stores.plotDirectionStore.saveOnce.bind(stores.plotDirectionStore);
    let failed = false;
    stores.plotDirectionStore.saveOnce = (novelId, value) => {
      if (!failed) {
        failed = true;
        throw new Error("模拟：正式记录写入失败");
      }
      return realSave(novelId, value);
    };
    let channel = new FakeChannel(["手动填写", submit]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toThrow("正式记录写入失败");
    expect(plotChildren(stores, rootId)[0]!.result).toMatchObject({ compose: direction });
    expect(formal(stores)).toBeNull();
    expect(stores.instances.require(rootId)).toMatchObject({ status: "failure", reason: "workflow error" });
    stores.db.close();

    // 恢复：不提问剧情，直接 persist（结果已缓存）
    resetLlm();
    stores = buildStores(openDatabase(path));
    channel = new FakeChannel([null]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toBeInstanceOf(UserAbortedError);
    expect(channel.plotDirectionAsks).toHaveLength(0);
    expect(channel.calls.map((call) => call.method)).toEqual(["askInt"]);
    expect(formal(stores)?.direction).toEqual(direction);
    expect(generateObjectCalls).toHaveLength(0);
    stores.db.close();
  });

  test("R6 正式 INSERT 后、阶段写入前抛错：整体回滚，重试恰好一行且零模型调用", async () => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const character = seedNovel(stores);
    const rootId = seedRoot(stores, character);
    stores.db.close();

    resetLlm();
    stores = buildStores(openDatabase(path));
    const realSave = stores.plotDirectionStore.saveOnce.bind(stores.plotDirectionStore);
    // 正式行已写入事务，随后抛错：与阶段推进同事务必须一起回滚
    stores.plotDirectionStore.saveOnce = (novelId, value) => {
      realSave(novelId, value);
      throw new Error("模拟：正式 INSERT 后阶段写入前失败");
    };
    let channel = new FakeChannel(["手动填写", submit]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toThrow("正式 INSERT 后阶段写入前失败");
    expect(formal(stores)).toBeNull();
    expect(stores.instances.require(rootId)).toMatchObject({ status: "failure", reason: "workflow error" });
    stores.db.close();

    resetLlm();
    stores = buildStores(openDatabase(path));
    channel = new FakeChannel([null]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toBeInstanceOf(UserAbortedError);
    expect(channel.plotDirectionAsks).toHaveLength(0);
    expect(stores.db.query("SELECT count(*) AS count FROM plot_directions").get()).toEqual({ count: 1 });
    expect(formal(stores)?.direction).toEqual(direction);
    expect(generateObjectCalls).toHaveLength(0);
    stores.db.close();
  });

  test("R6 阶段写入后、事务提交前抛错：正式行与阶段结果一起回滚", async () => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const character = seedNovel(stores);
    const rootId = seedRoot(stores, character);
    stores.db.close();

    resetLlm();
    stores = buildStores(openDatabase(path));
    const realUpdate = stores.instances.update.bind(stores.instances);
    let failed = false;
    // persist 结果已写入行内（同一外层事务），随后抛错模拟提交前故障
    stores.instances.update = (target, patch) => {
      if (!failed && patch.result && typeof patch.result === "object" && "persist" in patch.result) {
        failed = true;
        realUpdate(target, patch);
        throw new Error("模拟：事务提交前失败");
      }
      return realUpdate(target, patch);
    };
    let channel = new FakeChannel(["手动填写", submit]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toThrow("事务提交前失败");
    expect(channel.views.some((view) => view.kind === "plot-direction")).toBe(false);
    expect(formal(stores)).toBeNull();
    expect(plotChildren(stores, rootId)[0]!.result).toMatchObject({ compose: direction });
    expect((plotChildren(stores, rootId)[0]!.result as Record<string, unknown>).persist).toBeUndefined();
    stores.db.close();

    resetLlm();
    stores = buildStores(openDatabase(path));
    channel = new FakeChannel([null]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toBeInstanceOf(UserAbortedError);
    expect(stores.db.query("SELECT count(*) AS count FROM plot_directions").get()).toEqual({ count: 1 });
    expect(channel.views.filter((view) => view.kind === "plot-direction")).toHaveLength(1);
    expect(formal(stores)?.direction).toEqual(direction);
    expect(generateObjectCalls).toHaveLength(0);
    stores.db.close();
  });
});

describe("R7–R8：子交付、根消费与大纲边界", () => {
  test("R7 persist 已提交但子未完成：恢复补交付，正式行与创建时间不变，不重写不调模型", async () => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const character = seedNovel(stores);
    const rootId = seedRoot(stores, character);
    stores.db.close();

    resetLlm();
    stores = buildStores(openDatabase(path));
    const realComplete = stores.instances.complete.bind(stores.instances);
    stores.instances.complete = (target, result) => {
      if (stores.instances.require(target.id).kind === "plot-direction") {
        throw new Error("模拟：子交付中断");
      }
      return realComplete(target, result);
    };
    let channel = new FakeChannel(["手动填写", submit]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toThrow("子交付中断");
    const savedAt = formal(stores)?.createdAt;
    expect(savedAt).toBeDefined();
    // 交付失败沿失败链标记；补交付后恢复完成（不会重写正式行）
    expect(plotChildren(stores, rootId)[0]!.status).not.toBe("complete");
    expect(plotChildren(stores, rootId)[0]!.result).toMatchObject({ persist: { novelId: NOVEL_ID } });
    stores.db.close();

    resetLlm();
    stores = buildStores(openDatabase(path));
    channel = new FakeChannel([null]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toBeInstanceOf(UserAbortedError);
    expect(channel.plotDirectionAsks).toHaveLength(0);
    expect(plotChildren(stores, rootId)[0]!.status).toBe("complete");
    expect(formal(stores)?.createdAt).toBe(savedAt);
    expect(stores.db.query("SELECT count(*) AS count FROM plot_directions").get()).toEqual({ count: 1 });
    expect(generateObjectCalls).toHaveLength(0);
    stores.db.close();
  });

  test("R7 子已完成但根未消费：恢复复用原交付值，不新建子行", async () => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const character = seedNovel(stores);
    const rootId = seedDeliveredRoot(stores, character);
    const childId = seedPlotChild(stores, rootId, {
      result: { mode: "manual", compose: direction, persist: { novelId: NOVEL_ID } },
      complete: { mode: "manual", compose: direction, persist: { novelId: NOVEL_ID }, delivery: { novelId: NOVEL_ID } },
    });
    const savedAt = formal(stores)!.createdAt;
    stores.db.close();

    resetLlm();
    stores = buildStores(openDatabase(path));
    const channel = new FakeChannel([null]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toBeInstanceOf(UserAbortedError);
    expect(plotChildren(stores, rootId).map((child) => child.id)).toEqual([childId]);
    expect(stores.instances.require(rootId).result).toMatchObject({
      plot_direction: { novelId: NOVEL_ID },
    });
    expect(formal(stores)?.createdAt).toBe(savedAt);
    expect(channel.plotDirectionAsks).toHaveLength(0);
    expect(generateObjectCalls).toHaveLength(0);
    stores.db.close();
  });

  test("R7 根已消费但大纲子行未建：恢复直接进入大纲规模询问，不重问剧情", async () => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const character = seedNovel(stores);
    const rootId = seedDeliveredRoot(stores, character, {
      result: { ...priorResult(character), plot_direction: { novelId: NOVEL_ID } },
      stage: "outline",
    });
    const savedAt = formal(stores)!.createdAt;
    stores.db.close();

    resetLlm();
    stores = buildStores(openDatabase(path));
    const channel = new FakeChannel([5, null]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toBeInstanceOf(UserAbortedError);
    expect(channel.plotDirectionAsks).toHaveLength(0);
    expect(channel.calls.filter((call) => call.method === "askInt")).toHaveLength(2);
    expect(plotChildren(stores, rootId)).toHaveLength(0);
    expect(stores.instances.listChildren(rootId).some((child) => child.kind === "outline")).toBe(true);
    expect(formal(stores)?.createdAt).toBe(savedAt);
    expect(generateObjectCalls).toHaveLength(0);
    stores.db.close();
  });

  test("R8 大纲规模询问中断：恢复不重问剧情、不重写正式行", async () => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const character = seedNovel(stores);
    const rootId = seedDeliveredRoot(stores, character, {
      result: { ...priorResult(character), plot_direction: { novelId: NOVEL_ID } },
      stage: "outline",
    });
    seedOutlineChild(stores, rootId, {});
    const savedAt = formal(stores)!.createdAt;
    stores.db.close();

    resetLlm();
    stores = buildStores(openDatabase(path));
    const channel = new FakeChannel([5, null]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toBeInstanceOf(UserAbortedError);
    expect(channel.plotDirectionAsks).toHaveLength(0);
    expect(channel.calls.filter((call) => call.method === "askInt")).toHaveLength(2);
    expect(formal(stores)?.createdAt).toBe(savedAt);
    expect(generateObjectCalls).toHaveLength(0);
    stores.db.close();
  });

  test("R8 大纲模型处理中中断：恢复不重问剧情、不重写正式行，规模缓存保留", async () => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const character = seedNovel(stores);
    const rootId = seedDeliveredRoot(stores, character, {
      result: { ...priorResult(character), plot_direction: { novelId: NOVEL_ID } },
      stage: "outline",
    });
    seedOutlineChild(stores, rootId, { size: { actCount: 3, partCount: 1 } });
    const savedAt = formal(stores)!.createdAt;
    stores.db.close();

    resetLlm();
    textError = new Error("模拟大纲模型处理中断");
    stores = buildStores(openDatabase(path));
    const channel = new FakeChannel([]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toThrow("模拟大纲模型处理中断");
    expect(channel.plotDirectionAsks).toHaveLength(0);
    expect(channel.calls).toEqual([]);
    expect(formal(stores)?.createdAt).toBe(savedAt);
    const outlineChild = stores.instances.listChildren(rootId).find((child) => child.kind === "outline")!;
    expect(outlineChild.result).toMatchObject({ size: { actCount: 3, partCount: 1 } });
    expect((outlineChild.result as Record<string, unknown>).propose).toBeUndefined();
    expect(stores.instances.require(rootId)).toMatchObject({
      status: "failure", reason: "workflow error",
    });
    stores.db.close();
  });

  test("旧会话兼容：已有大纲子实例且无剧情子实例的根跳过剧情步骤", async () => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const character = seedNovel(stores);
    const rootId = seedRoot(stores, character, { stage: "outline" });
    seedOutlineChild(stores, rootId, {});
    stores.db.close();

    resetLlm();
    stores = buildStores(openDatabase(path));
    const channel = new FakeChannel([5, null]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toBeInstanceOf(UserAbortedError);
    expect(channel.plotDirectionAsks).toHaveLength(0);
    expect(plotChildren(stores, rootId)).toHaveLength(0);
    expect(formal(stores)).toBeNull();
    // 旧根按原路径继续：大纲规模照常询问，未补录剧情走向
    expect(channel.calls.filter((call) => call.method === "askInt")).toHaveLength(2);
    expect(stores.instances.require(rootId).stage).toBe("outline");
    expect(generateObjectCalls).toHaveLength(0);
    stores.db.close();
  });

  test("有剧情阶段交付凭据但缺正式行：报数据不一致，不拿检查点冒充", async () => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const character = seedNovel(stores);
    const rootId = seedRoot(stores, character, {
      stage: "outline",
      result: { ...priorResult(character), plot_direction: { novelId: NOVEL_ID } },
    });
    stores.db.close();

    resetLlm();
    stores = buildStores(openDatabase(path));
    const channel = new FakeChannel([]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: rootId }))
      .rejects.toThrow("数据不一致");
    expect(channel.plotDirectionAsks).toHaveLength(0);
    expect(plotChildren(stores, rootId)).toHaveLength(0);
    expect(formal(stores)).toBeNull();
    expect(stores.instances.require(rootId)).toMatchObject({
      status: "failure", reason: "workflow error",
    });
    expect(generateObjectCalls).toHaveLength(0);
    stores.db.close();
  });

  test("R8 提案已接纳：复用提案建树并完成收尾；完成根再次恢复直接返回 final", async () => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const character = seedNovel(stores);
    const rootId = seedDeliveredRoot(stores, character, {
      result: { ...priorResult(character), plot_direction: { novelId: NOVEL_ID } },
      stage: "outline",
    });
    seedOutlineChild(stores, rootId, {
      size: { actCount: 3, partCount: 1 },
      propose: structuredClone(acceptanceProposal),
    });
    const savedAt = formal(stores)!.createdAt;
    stores.db.close();

    resetLlm();
    stores = buildStores(openDatabase(path));
    let channel = new FakeChannel([]);
    const state = await createNovel({ ...createOptions(stores, channel), resumeRunId: rootId });
    expect(state.status).toBe("outlined");
    expect(channel.plotDirectionAsks).toHaveLength(0);
    expect(channel.calls).toEqual([]);
    expect(formal(stores)?.createdAt).toBe(savedAt);
    expect(stores.instances.require(rootId).status).toBe("complete");
    // 已接纳提案只建一棵当前版本树（1 部 + 3 幕）
    expect(stores.outlineStore.listOutlineNodes(NOVEL_ID, { currentOnly: true })).toHaveLength(4);
    expect(generateObjectCalls).toHaveLength(0);
    const outlineChildId = stores.instances.listChildren(rootId).find((child) => child.kind === "outline")!.id;
    stores.db.close();

    // 完成根再次恢复：直接返回缓存的 final，零提问、零写入
    resetLlm();
    stores = buildStores(openDatabase(path));
    channel = new FakeChannel([]);
    const again = await createNovel({ ...createOptions(stores, channel), resumeRunId: rootId });
    expect(again).toEqual(state);
    expect(channel.calls).toEqual([]);
    expect(formal(stores)?.createdAt).toBe(savedAt);
    expect(stores.instances.require(rootId).stage).toBe("outline");
    expect(stores.instances.require(outlineChildId).status).toBe("complete");
    stores.db.close();
  });
});

describe("R9–R10：失败分类、取消与并发接管", () => {
  test("R9 润色缺帧时活动失败，父子行均标记 llm error，重开后可取回原稿", async () => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const root = seedRoot(stores, seedNovel(stores));
    resetLlm();
    generateObjectScript = [{
      opening: "起始", trajectory: "走向", ending: "结局", keyFrames: [{ index: 1, text: "少一帧" }],
    }];
    let channel = new FakeChannel(["手动填写", { action: "polish", form: direction }]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: root }))
      .rejects.toThrow("关键帧数量不符");
    expect(channel.activities.filter((a) => a.name === "润色剧情走向").map((a) => a.status))
      .toEqual(["running", "failed"]);
    expect(stores.instances.require(root).reason).toBe("llm error");
    expect(plotChildren(stores, root)[0]!.reason).toBe("llm error");
    expect(formal(stores)).toBeNull();
    stores.db.close();

    resetLlm();
    stores = buildStores(openDatabase(path));
    channel = new FakeChannel([null]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: root }))
      .rejects.toBeInstanceOf(UserAbortedError);
    expect(channel.plotDirectionAsks[0]!.form).toEqual(direction);
    expect(generateObjectCalls).toHaveLength(0);
    stores.db.close();
  });

  test("R9 模型失败归 llm error；存储失败归 workflow error；取消保持 pending 且无 reason", async () => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const character = seedNovel(stores);
    const root = seedRoot(stores, character);
    stores.db.close();

    // 模型失败（llm error）
    resetLlm();
    const apiError = Object.assign(new Error("模型调用失败"), { name: "APICallError", statusCode: 500 });
    generateObjectScript = [apiError];
    stores = buildStores(openDatabase(path));
    let channel = new FakeChannel([
      "根据描述生成",
      { action: "generate", description: "一段描述", form: structuredClone(draft) },
    ]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: root }))
      .rejects.toThrow("模型调用失败");
    expect(stores.instances.require(root)).toMatchObject({ status: "failure", reason: "llm error" });
    expect(plotChildren(stores, root)[0]!.reason).toBe("llm error");
    expect(formal(stores)).toBeNull();
    stores.db.close();

    // 取消：从请求态返回编辑后停止 → pending + 无 reason + 锁已释放
    resetLlm();
    stores = buildStores(openDatabase(path));
    channel = new FakeChannel([{ action: "saveDraft", form: draft, description: "" }, null]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: root }))
      .rejects.toBeInstanceOf(UserAbortedError);
    expect(stores.instances.require(root)).toMatchObject({
      status: "pending", reason: null, ownerToken: null, ownerPid: null,
    });
    expect(formal(stores)).toBeNull();
    stores.db.close();

    // 存储失败（workflow error）：同一根恢复后走 persist，正式写入前抛错
    resetLlm();
    stores = buildStores(openDatabase(path));
    const realSave = stores.plotDirectionStore.saveOnce.bind(stores.plotDirectionStore);
    let saveFailed = false;
    stores.plotDirectionStore.saveOnce = (novelId, value) => {
      if (!saveFailed) {
        saveFailed = true;
        throw new Error("模拟存储故障");
      }
      return realSave(novelId, value);
    };
    channel = new FakeChannel([submit]);
    await expect(createNovel({ ...createOptions(stores, channel), resumeRunId: root }))
      .rejects.toThrow("模拟存储故障");
    expect(stores.instances.require(root)).toMatchObject({
      status: "failure", reason: "workflow error",
    });
    expect(plotChildren(stores, root)[0]!.result).toMatchObject({ compose: direction });
    expect(formal(stores)).toBeNull();
    stores.db.close();
  });

  test("R10 活根拒绝第二执行者；接管后旧 token 写入被拒", async () => {
    const path = await tempPath();
    let stores = buildStores(openDatabase(path));
    const character = seedNovel(stores);
    const rootId = seedRoot(stores, character);
    stores.db.close();

    resetLlm();
    stores = buildStores(openDatabase(path));
    const held = stores.instances.acquireRoot(rootId);
    await expect(createNovel({
      ...createOptions(stores, new FakeChannel([])),
      resumeRunId: rootId,
    })).rejects.toThrow("运行仍被活进程占用");
    expect(stores.instances.require(rootId).ownerToken).toBe(held.token);
    expect(plotChildren(stores, rootId)).toHaveLength(0);
    expect(formal(stores)).toBeNull();

    // 模拟原持有进程死亡：新进程接管后旧 token 失效
    stores.db.prepare("UPDATE workflow_instances SET owner_pid = ? WHERE id = ?").run(999999, rootId);
    const takeover = stores.instances.acquireRoot(rootId);
    expect(takeover.token).not.toBe(held.token);
    expect(() => stores.instances.update(held, { checkpoint: { stale: true } }))
      .toThrow("执行权已失效");
    expect(stores.instances.update(takeover, { checkpoint: { fresh: true } }).checkpoint).toEqual({ fresh: true });
    stores.instances.releaseRoot(rootId, takeover.token);
    stores.db.close();
  });
});

test("首次建树沿用已接纳的剧情快照，之后的编辑保留为当前版", async () => {
  const path = await tempPath();
  let stores = buildStores(openDatabase(path));
  const character = seedNovel(stores);
  const rootId = seedDeliveredRoot(stores, character, {
    result: { ...priorResult(character), plot_direction: { novelId: NOVEL_ID } }, stage: "outline",
  });
  seedOutlineChild(stores, rootId, {
    size: { actCount: 3, partCount: 1, plot: formal(stores) },
    propose: structuredClone(acceptanceProposal),
  });
  stores.plotDirectionStore.append({ novelId: NOVEL_ID, baseVersion: 1, expectedOutlineVersion: null,
    direction: { ...formal(stores)!.direction, ending: "去远方" }, acknowledged: true });
  stores.db.close();
  resetLlm();
  stores = buildStores(openDatabase(path));
  await createNovel({ ...createOptions(stores, new FakeChannel([])), resumeRunId: rootId });
  expect(stores.plotDirectionStore.source(NOVEL_ID, 1).plotVersion).toBe(1);
  expect(formal(stores)?.version).toBe(2);
  expect(generateObjectCalls).toHaveLength(0);
  stores.db.close();
});
