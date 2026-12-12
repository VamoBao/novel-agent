import { modelMessageSchema } from "ai";
import { afterAll, describe, expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
// store / channel 不依赖 'ai'，可静态导入；被测模块在 mock 注册后动态导入
import { openDatabase } from "../../../state/db";
import { NovelStore } from "../../../state/novel-store";
import { WorldviewStore } from "../../../state/worldview-store";
import { PlotDirectionStore } from "../../../state/plot-direction-store";
import { WorkflowInstanceStore } from "../../../state/workflow-instance-store";
import { WorkflowContext } from "../../../agents/workflow-context";
import { FakeChannel } from "../../../ui/fake-channel";
import { UserAbortedError } from "../../../ui/aborted";

/**
 * 剧情走向子实例集成测试：mock 'ai' 的 generateObject，交互经 FakeChannel。
 * 覆盖手动零调用、生成输入含四类设定、润色保护帧与约束、请求失败后的显式重试、
 * 缺失世界观时停止，以及检查点与正式记录边界。
 */

type GenerateObjectArgs = {
  model: unknown;
  system: string;
  prompt: string;
  schema: unknown;
};
let generateObjectCalls: GenerateObjectArgs[] = [];
let generateObjectScript: Array<unknown | Error> = [];

const sdkModelMessageSchema = modelMessageSchema;
mock.module("ai", () => ({
  modelMessageSchema: sdkModelMessageSchema,
  tool: (spec: unknown) => spec,
  generateText: async () => ({ text: "", steps: [], response: { messages: [] } }),
  generateObject: async (args: GenerateObjectArgs) => {
    generateObjectCalls.push(args);
    const next = generateObjectScript.shift();
    if (next === undefined) throw new Error("generateObject 脚本耗尽——出现计划外调用");
    if (next instanceof Error) throw next;
    return { object: next };
  },
  hasToolCall: () => () => false,
  stepCountIs: () => () => false,
}));

const { runPlotDirectionChild } = await import("./index");

const NOVEL_ID = "dddddddd-1111-7111-8111-222233334444";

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

const tempDirs: string[] = [];
afterAll(async () => {
  for (const dir of tempDirs) {
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows 句柄延迟释放：不阻塞测试
    }
  }
});

async function setup(options: { worldview?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "plot-agent-"));
  tempDirs.push(dir);
  const db = openDatabase(join(dir, "test.db"));
  const novelStore = new NovelStore(db);
  const novel = novelStore.createNovel({ id: NOVEL_ID, genre: "悬疑", audience: ["情感向悬疑读者"] });
  novelStore.updateNovel(NOVEL_ID, { coreConflict });
  const worldviewStore = new WorldviewStore(db);
  if (options.worldview !== false) worldviewStore.saveWorldview(NOVEL_ID, worldview);
  const plotDirectionStore = new PlotDirectionStore(db);
  const instances = new WorkflowInstanceStore(db);
  const root = instances.createRoot({ kind: "create", novelId: novel.id });
  const token = instances.acquireRoot(root.id);
  const child = instances.findOrCreateChild({
    parent: instances.require(root.id),
    parentStage: "plot_direction",
    callKey: "plot-direction",
    kind: "plot-direction",
  });
  const env = {
    db, novelStore, worldviewStore, plotDirectionStore, instances, root, child, token,
    channel: new FakeChannel([]),
  };
  const context = (): WorkflowContext =>
    new WorkflowContext(instances.require(child.id), instances, token, env.channel);
  return { ...env, context };
}

const agentOptions = (env: Awaited<ReturnType<typeof setup>>) => ({
  channel: env.channel,
  novelId: NOVEL_ID,
  novelStore: env.novelStore,
  worldviewStore: env.worldviewStore,
  plotDirectionStore: env.plotDirectionStore,
});

const submit = { action: "submit" as const, form: structuredClone(direction) };

describe("runPlotDirectionChild", () => {
  test("手动提交：剧情模型零调用，入库一次并展示只读成果", async () => {
    const env = await setup();
    generateObjectCalls = [];
    generateObjectScript = [];
    env.channel = new FakeChannel(["手动填写", submit]);
    const result = await runPlotDirectionChild(env.context(), agentOptions(env));
    expect(result).toEqual({ novelId: NOVEL_ID });
    expect(generateObjectCalls).toHaveLength(0);
    expect(env.plotDirectionStore.get(NOVEL_ID)?.direction).toEqual(direction);
    expect(env.channel.plotDirectionAsks).toHaveLength(1);
    expect(env.channel.plotDirectionAsks[0]!.actions).toContain("submit");
    expect(env.channel.views.at(-1)).toMatchObject({ kind: "plot-direction", direction });
    const persisted = env.instances.require(env.child.id);
    expect(persisted.status).toBe("pending");
    expect(persisted.result).toMatchObject({
      compose: direction,
      persist: { novelId: NOVEL_ID },
    });
    env.db.close();
  });

  test("暂存后切换方式：检查点保存草稿，重进不重问已选方式", async () => {
    const env = await setup();
    generateObjectCalls = [];
    const draft = { ...structuredClone(direction), trajectory: "" };
    env.channel = new FakeChannel([
      "手动填写",
      { action: "saveDraft", form: draft, description: "" },
      { action: "switchMode", mode: "generate" },
      submit,
    ]);
    await runPlotDirectionChild(env.context(), agentOptions(env));
    const asks = env.channel.plotDirectionAsks;
    expect(asks[0]!.form.keyFrames).toHaveLength(1);
    expect(asks[1]!.form.keyFrames).toHaveLength(2);
    expect(asks[2]!.mode).toBe("generate");
    expect(env.plotDirectionStore.get(NOVEL_ID)?.direction).toEqual(direction);
    env.db.close();
  });

  test("根据描述生成：请求含描述与四类设定，候选回填后可编辑提交", async () => {
    const env = await setup();
    generateObjectCalls = [];
    generateObjectScript = [structuredClone(direction)];
    env.channel = new FakeChannel([
      "根据描述生成",
      { action: "generate", description: "女儿在渡船停航前查明父亲救人的真相。", form: { opening: "", trajectory: "", ending: "", keyFrames: [""], constraints: [] } },
      submit,
    ]);
    await runPlotDirectionChild(env.context(), agentOptions(env));
    expect(generateObjectCalls).toHaveLength(1);
    const request = generateObjectCalls[0]!;
    expect(request.system).toContain("必须出现");
    expect(request.prompt).toContain("女儿在渡船停航前查明父亲救人的真相。");
    expect(request.prompt).toContain("悬疑");
    expect(request.prompt).toContain("情感向悬疑读者");
    expect(request.prompt).toContain(coreConflict.origin);
    expect(request.prompt).toContain(worldview.background.geography);
    expect(request.prompt).toContain("不可出现现代科技");
    // 回填候选进入下一次请求，最终保存作者提交值
    expect(env.channel.plotDirectionAsks[1]!.form).toEqual(direction);
    expect(env.plotDirectionStore.get(NOVEL_ID)?.direction).toEqual(direction);
    env.db.close();
  });

  test("重新生成使用未暂存的最新表单，恢复原稿也取这一次的输入", async () => {
    const env = await setup();
    const edited = { ...direction, ending: "女儿把船桨交给了学徒", keyFrames: ["认出老船工"] };
    generateObjectCalls = [];
    generateObjectScript = [direction, { ...direction, ending: "另一个结局" }];
    env.channel = new FakeChannel([
      "根据描述生成",
      { action: "generate", description: "渡口", form: { ...direction, ending: "" } },
      { action: "generate", description: "改写渡口故事", form: edited },
      { action: "restore" },
      { action: "submit", form: edited },
    ]);
    await runPlotDirectionChild(env.context(), agentOptions(env));
    expect(generateObjectCalls).toHaveLength(2);
    expect(generateObjectCalls[1]!.prompt).toContain(edited.ending);
    expect(generateObjectCalls[1]!.prompt).toContain(edited.keyFrames[0]!);
    expect(env.channel.plotDirectionAsks[2]!.original).toEqual(edited);
    expect(env.channel.plotDirectionAsks[3]!.form).toEqual(edited);
    expect(env.plotDirectionStore.get(NOVEL_ID)?.direction).toEqual(edited);
    env.db.close();
  });

  test("润色：以当次表单为准，守护帧顺序与数量，约束从原稿只读保留", async () => {
    const env = await setup();
    generateObjectCalls = [];
    generateObjectScript = [{
      opening: "润色后的起始。",
      trajectory: "润色后的走向。",
      ending: "润色后的结局。",
      keyFrames: [
        { index: 2, text: "润色后的第二帧。" },
        { index: 1, text: "润色后的第一帧。" },
      ],
    }];
    const polished = {
      ...structuredClone(direction),
      opening: "润色后的起始。",
      trajectory: "润色后的走向。",
      ending: "润色后的结局。",
      keyFrames: ["润色后的第一帧。", "润色后的第二帧。"],
    };
    env.channel = new FakeChannel([
      "手动填写",
      { action: "polish", form: structuredClone(direction) },
      { action: "submit", form: polished },
    ]);
    await runPlotDirectionChild(env.context(), agentOptions(env));
    expect(generateObjectCalls).toHaveLength(1);
    expect(generateObjectCalls[0]!.prompt).toContain(direction.keyFrames[0]!);
    expect(generateObjectCalls[0]!.prompt).toContain(direction.keyFrames[1]!);
    expect(generateObjectCalls[0]!.prompt).toContain(direction.constraints[0]!.text);
    expect(generateObjectCalls[0]!.prompt).toContain("must_not");
    expect(env.channel.plotDirectionAsks[1]!.form.keyFrames).toEqual([
      "润色后的第一帧。",
      "润色后的第二帧。",
    ]);
    expect(env.plotDirectionStore.get(NOVEL_ID)?.direction).toEqual({
      opening: "润色后的起始。",
      trajectory: "润色后的走向。",
      ending: "润色后的结局。",
      keyFrames: ["润色后的第一帧。", "润色后的第二帧。"],
      constraints: direction.constraints,
    });
    env.db.close();
  });

  test("润色候选结构不符（缺帧）拒绝整份，原稿保留且无正式行", async () => {
    const env = await setup();
    generateObjectScript = [{
      opening: "只有一帧",
      trajectory: "走向",
      ending: "结局",
      keyFrames: [{ index: 1, text: "只返回一帧" }],
    }];
    env.channel = new FakeChannel(["手动填写", { action: "polish", form: structuredClone(direction) }]);
    await expect(runPlotDirectionChild(env.context(), agentOptions(env))).rejects.toThrow("数量不符");
    expect(env.plotDirectionStore.get(NOVEL_ID)).toBeNull();
    // 检查点仍是请求态：可显式重试或返回编辑，不自动计入新请求
    const checkpoint = env.instances.require(env.child.id).checkpoint as { state: string; operation: number };
    expect(checkpoint).toMatchObject({ state: "requesting", operation: 1 });
    env.db.close();
  });

  test("模型失败后恢复：先给重试/返回编辑，显式重试只请求一次", async () => {
    const env = await setup();
    generateObjectCalls = [];
    generateObjectScript = [new Error("模拟模型失败"), structuredClone(direction)];
    env.channel = new FakeChannel(["根据描述生成", { action: "generate", description: "一段描述", form: structuredClone(direction) }]);
    await expect(runPlotDirectionChild(env.context(), agentOptions(env))).rejects.toThrow("模拟模型失败");
    expect(env.plotDirectionStore.get(NOVEL_ID)).toBeNull();
    expect(generateObjectCalls).toHaveLength(1);
    const checkpoint = env.instances.require(env.child.id).checkpoint as { state: string; operation: number };
    expect(checkpoint).toMatchObject({ state: "requesting", operation: 1 });

    // 重进：第一次提问只允许重试/返回编辑，不发生自动模型调用
    env.channel = new FakeChannel([{ action: "retry" }, submit]);
    await runPlotDirectionChild(env.context(), agentOptions(env));
    const asks = env.channel.plotDirectionAsks;
    expect(asks[0]!.actions).toEqual(["retry", "saveDraft", "switchMode"]);
    expect(asks[0]!.notice).toContain("上次请求没有保存结果");
    expect(generateObjectCalls).toHaveLength(2);
    expect(env.plotDirectionStore.get(NOVEL_ID)?.direction).toEqual(direction);
    env.db.close();
  });

  test("缺失世界观时停止生成并说明原因，模型零调用", async () => {
    const env = await setup({ worldview: false });
    generateObjectCalls = [];
    env.channel = new FakeChannel(["根据描述生成", { action: "generate", description: "一段描述", form: structuredClone(direction) }]);
    await expect(runPlotDirectionChild(env.context(), agentOptions(env))).rejects.toThrow("世界观尚未确认");
    expect(generateObjectCalls).toHaveLength(0);
    expect(env.plotDirectionStore.get(NOVEL_ID)).toBeNull();
    env.db.close();
  });

  test("取消提问保持 pending，不写正式行", async () => {
    const env = await setup();
    env.channel = new FakeChannel(["手动填写", null]);
    await expect(runPlotDirectionChild(env.context(), agentOptions(env))).rejects.toBeInstanceOf(UserAbortedError);
    expect(env.plotDirectionStore.get(NOVEL_ID)).toBeNull();
    expect(env.instances.require(env.child.id).status).toBe("pending");
    env.db.close();
  });

  test("方式已提交后停止：恢复不重问方式，最近草稿仍可继续", async () => {
    const env = await setup();
    env.channel = new FakeChannel(["手动填写", null]);
    await expect(runPlotDirectionChild(env.context(), agentOptions(env))).rejects.toBeInstanceOf(UserAbortedError);
    expect(env.instances.require(env.child.id).result).toMatchObject({ mode: "manual" });

    env.channel = new FakeChannel([submit]);
    await runPlotDirectionChild(env.context(), agentOptions(env));
    expect(env.channel.calls.some((call) => call.method === "askSelect")).toBe(false);
    expect(env.channel.plotDirectionAsks).toHaveLength(1);
    expect(env.plotDirectionStore.get(NOVEL_ID)?.direction).toEqual(direction);
    env.db.close();
  });

  test("候选已保存后停止：恢复回填候选、零模型调用，再确认才提交", async () => {
    const env = await setup();
    generateObjectCalls = [];
    generateObjectScript = [structuredClone(direction)];
    env.channel = new FakeChannel([
      "根据描述生成",
      { action: "generate", description: "一段描述", form: structuredClone(direction) },
      null,
    ]);
    await expect(runPlotDirectionChild(env.context(), agentOptions(env))).rejects.toBeInstanceOf(UserAbortedError);
    expect(generateObjectCalls).toHaveLength(1);
    expect(env.instances.require(env.child.id).checkpoint).toMatchObject({ state: "review", operation: 1 });
    expect(env.plotDirectionStore.get(NOVEL_ID)).toBeNull();

    generateObjectCalls = [];
    env.channel = new FakeChannel([submit]);
    await runPlotDirectionChild(env.context(), agentOptions(env));
    expect(generateObjectCalls).toHaveLength(0);
    expect(env.channel.plotDirectionAsks[0]!.form).toEqual(direction);
    expect(env.plotDirectionStore.get(NOVEL_ID)?.direction).toEqual(direction);
    env.db.close();
  });

  test("compose 已提交但 persist 失败：恢复直接写库，无需再确认或调模型", async () => {
    const env = await setup();
    const saveOnce = env.plotDirectionStore.saveOnce.bind(env.plotDirectionStore);
    let failed = false;
    env.plotDirectionStore.saveOnce = (novelId, value) => {
      if (!failed) {
        failed = true;
        throw new Error("模拟：正式记录写入失败");
      }
      return saveOnce(novelId, value);
    };
    env.channel = new FakeChannel(["手动填写", submit]);
    await expect(runPlotDirectionChild(env.context(), agentOptions(env))).rejects.toThrow("正式记录写入失败");
    expect(env.plotDirectionStore.get(NOVEL_ID)).toBeNull();
    expect(env.instances.require(env.child.id).result).toMatchObject({ compose: direction });

    env.channel = new FakeChannel([]);
    await runPlotDirectionChild(env.context(), agentOptions(env));
    expect(env.channel.calls).toEqual([]);
    expect(env.plotDirectionStore.get(NOVEL_ID)?.direction).toEqual(direction);
    expect(env.instances.require(env.child.id).result).toMatchObject({ persist: { novelId: NOVEL_ID } });
    env.db.close();
  });
});
