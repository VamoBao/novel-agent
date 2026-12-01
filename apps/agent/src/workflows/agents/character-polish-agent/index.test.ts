import { modelMessageSchema } from "ai";
import { afterAll, describe, expect, mock, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
// store / channel 不依赖 'ai'，可静态导入；被测模块（间接引 ai）须在 mock 注册后动态导入
import { openDatabase } from "../../../state/db";
import { NovelStore } from "../../../state/novel-store";
import { WorldviewStore } from "../../../state/worldview-store";
import { CharacterStore } from "../../../state/character-store";
import { WorkflowInstanceStore } from "../../../state/workflow-instance-store";
import { FakeChannel } from "../../../ui/fake-channel";
import { UserAbortedError } from "../../../ui/aborted";
import type { Character, Worldview } from "@novel/shared";

/**
 * polishCharacter 集成测试：mock 掉 'ai' 模块（generateObject 按脚本返回润色结果），
 * 交互经 FakeChannel 记录；持久化落在临时目录 SQLite 上——
 * 前置校验路径（小说 / 角色存在与归属 / 世界观）不依赖 LLM。
 */

type GenerateObjectArgs = { model: unknown; schema: unknown; prompt: string };
let generateObjectCalls: GenerateObjectArgs[] = [];
let generateObjectResult: Character | undefined;
/** 非空时 generateObject 直接抛该错误（模拟用户中断前的模型调用失败） */
let generateObjectFailure: Error | undefined;

const sdkModelMessageSchema = modelMessageSchema;
mock.module("ai", () => ({
  modelMessageSchema: sdkModelMessageSchema,
  tool: (spec: unknown) => spec,
  generateText: async () => {
    throw new Error("润色工作流不应调用 generateText");
  },
  generateObject: async (args: GenerateObjectArgs) => {
    generateObjectCalls.push(args);
    if (generateObjectFailure) throw generateObjectFailure;
    return { object: generateObjectResult };
  },
}));

const { polishCharacter } = await import("./index");

const NOVEL_ID = "eeeeeeee-4444-7444-8555-666677778888";
const OTHER_NOVEL_ID = "eeeeeeee-4444-7444-8555-666677778889";

const worldviewFixture: Worldview = {
  background: { geography: "九州大陆，灵脉断绝" },
  taboos: ["不可出现现代科技"],
};

const formFixture = {
  basicInfo: { name: "林恒" },
  core: { desire: "夺回灵脉", fear: "辜负同伴", narrativeRole: "主角" },
  background: "青云市集的散修少年",
  creationPurpose: "承载打破宗门垄断的主线",
  endingDirection: "打破垄断后归隐",
} satisfies Character;

const polishedFixture = {
  basicInfo: { name: "林恒", gender: "男", appearance: "身形清瘦，眉目坚毅" },
  core: { desire: "夺回灵脉", fear: "辜负同伴", narrativeRole: "主角" },
  background: "青云市集的散修少年，幼年目睹灵脉枯竭，立誓寻回失落的本源。",
  personality: "坚韧寡言，认定之事九死不悔。",
  characterGoal: "集齐灵脉碎片，重续九州地脉。",
  creationPurpose: "承载打破宗门垄断的主线",
  trajectory: "市集杂役 → 灵脉拾遗人 → 地脉重塑者",
  endingDirection: "打破垄断后归隐",
  relationships: "与药铺掌柜为忘年交",
} satisfies Character;

test.each(["openai", "deepseek", "claude"])("%s 真实 SDK 润色全字段角色卡，严格 schema 合法且原基准不变", async (provider) => {
  // 独立进程使用真实 AI SDK / 工作流 / SQLite，只替换 HTTP 边界。
  const probe = `
    import { openDatabase } from './src/state/db';
    import { NovelStore } from './src/state/novel-store';
    import { WorldviewStore } from './src/state/worldview-store';
    import { CharacterStore } from './src/state/character-store';
    import { FakeChannel } from './src/ui/fake-channel';
    import { polishCharacter } from './src/workflows/agents/character-polish-agent';
    globalThis.AI_SDK_LOG_WARNINGS = false;
    const polished = JSON.parse(process.env.POLISH_RESULT);
    const form = JSON.parse(process.env.POLISH_FORM);
    const requests = [];
    const db = openDatabase(':memory:');
    const novelStore = new NovelStore(db);
    const worldviewStore = new WorldviewStore(db);
    const characterStore = new CharacterStore(db);
    novelStore.createNovel({ id: 'polish-sdk' });
    worldviewStore.saveWorldview('polish-sdk', { background: { geography: '九州大陆' }, taboos: ['不可出现现代科技'] });
    const seed = characterStore.addCharacter('polish-sdk', form);
    const before = characterStore.getCharacter(seed.id);
    const schemaErrors = (schema, path = 'root') => {
      const errors = [];
      if (schema.properties) {
        for (const [key, value] of Object.entries(schema.properties)) {
          if (!schema.required?.includes(key)) errors.push(path + '.' + key + ' 未列入 required');
          errors.push(...schemaErrors(value, path + '.' + key));
        }
        if (schema.additionalProperties !== false) errors.push(path + ' 需禁用 additionalProperties');
      }
      return errors;
    };
    globalThis.fetch = async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push({ url: String(url), format: body.response_format?.type, strict: body.response_format?.json_schema?.strict });
      if (body.response_format?.json_schema?.strict) {
        const errors = schemaErrors(body.response_format.json_schema.schema);
        if (errors.length) return Response.json({ error: { message: errors.join(';'), type: 'invalid_request_error' } }, { status: 400 });
      }
      if (String(url).endsWith('/messages')) {
        return Response.json({
          id: 'msg-1', type: 'message', role: 'assistant', model: body.model, stop_sequence: null,
          content: [{ type: 'text', text: JSON.stringify(polished) }], stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      }
      return Response.json({
        id: 'chat-1', object: 'chat.completion', created: 1, model: body.model,
        choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: JSON.stringify(polished) } }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
    };
    try {
      const result = await polishCharacter({
        channel: new FakeChannel([]), novelId: 'polish-sdk', characterId: seed.id, form,
        novelStore, worldviewStore, characterStore,
      });
      process.stdout.write(JSON.stringify({
        result: result.character, requests, before,
        after: characterStore.getCharacter(seed.id), count: characterStore.listCharacters('polish-sdk').length,
      }));
    } finally { db.close(); }
  `;
  const proc = Bun.spawn([process.execPath, "--eval", probe], {
    cwd: fileURLToPath(new URL("../../../..", import.meta.url)),
    env: {
      ...process.env, AGENT_MODEL_PROVIDER: provider, AGENT_MODEL_API_KEY: "test-polish-key",
      AGENT_MODEL_NAME: provider === "claude" ? "claude-sonnet-5" : "test-model",
      AGENT_MODEL_BASE_URL: provider === "claude" ? "https://anthropic-test.example/v1" : "https://chat-test.example/v1",
      POLISH_RESULT: JSON.stringify(polishedFixture), POLISH_FORM: JSON.stringify(formFixture),
    }, stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  expect(stderr).toBe("");
  expect(exit).toBe(0);
  const result = JSON.parse(stdout) as {
    result: Character; requests: Array<{ url: string; format?: string; strict?: boolean }>; before: unknown; after: unknown; count: number;
  };
  expect(result.result).toEqual(polishedFixture);
  expect(result.requests).toHaveLength(1);
  if (provider === "openai") {
    expect(result.requests[0]!.format).toBe("json_schema");
    expect(result.requests[0]!.strict).toBe(true);
  }
  expect(result.requests[0]!.url).toBe(provider === "claude"
    ? "https://anthropic-test.example/v1/messages" : "https://chat-test.example/v1/chat/completions");
  expect(result.after).toEqual(result.before);
  expect(result.count).toBe(1);
});

/** 建临时库：小说 + 世界观（+ 按需角色），返回各 store 与临时目录清理闭包 */
async function setupDb(options: {
  withWorldview?: boolean;
  withCharacter?: boolean;
  secondNovel?: boolean;
}) {
  const dir = await mkdtemp(join(tmpdir(), "novel-polish-"));
  const db = openDatabase(join(dir, "test.db"));
  const novelStore = new NovelStore(db);
  const worldviewStore = new WorldviewStore(db);
  const characterStore = new CharacterStore(db);
  novelStore.createNovel({ id: NOVEL_ID });
  if (options.withWorldview) {
    worldviewStore.saveWorldview(NOVEL_ID, worldviewFixture);
  }
  if (options.withCharacter) {
    characterStore.addCharacter(NOVEL_ID, formFixture);
  }
  if (options.secondNovel) {
    novelStore.createNovel({ id: OTHER_NOVEL_ID });
  }
  const seededCharacterId = options.withCharacter
    ? characterStore.listCharacters(NOVEL_ID)[0]!.id
    : undefined;
  return {
    novelStore,
    worldviewStore,
    characterStore,
    seededCharacterId,
    cleanup: async () => {
      db.close();
      // Windows 上 Bun 的 SQLite 句柄要到 GC 才释放：回收后重试删除，否则临时目录 EBUSY
      for (let attempt = 1; ; attempt += 1) {
        try { await rm(dir, { recursive: true, force: true }); return; }
        catch (error) {
          if (attempt >= 10) throw error;
          Bun.gc(true);
          await Bun.sleep(30);
        }
      }
    },
  };
}

describe("polishCharacter", () => {
  const cleanupAll: (() => Promise<void>)[] = [];
  afterAll(async () => {
    await Promise.all(cleanupAll.map((fn) => fn()));
  });

  test("编辑流：校验通过后单轮 generateObject 全字段润色（prompt 含表单与世界观），结果回传不入库", async () => {
    const ctx = await setupDb({ withWorldview: true, withCharacter: true });
    cleanupAll.push(ctx.cleanup);
    const channel = new FakeChannel([]);
    generateObjectCalls = [];
    generateObjectResult = polishedFixture;

    const result = await polishCharacter({
      channel,
      novelId: NOVEL_ID,
      characterId: ctx.seededCharacterId,
      form: formFixture,
      ...ctx,
    });

    // LLM 只调用一轮 generateObject；prompt 携带表单种子与世界观依据
    expect(generateObjectCalls).toHaveLength(1);
    const prompt = generateObjectCalls[0]!.prompt;
    expect(prompt).toContain("林恒");
    expect(prompt).toContain("青云市集的散修少年");
    expect(prompt).toContain("九州大陆，灵脉断绝");
    expect(prompt).toContain("全字段润色");

    // 返回值 = 润色后的角色卡；库中角色数不变（润色不自动入库）
    expect(result.novelId).toBe(NOVEL_ID);
    expect(result.character).toEqual(polishedFixture);
    expect(ctx.characterStore.listCharacters(NOVEL_ID)).toHaveLength(1);
    // 通知：启动与完成提示
    expect(channel.notifies.some((n) => n.includes("润色中"))).toBeTrue();
    expect(channel.notifies.some((n) => n.includes("尚未入库"))).toBeTrue();
  });

  test("新建流：不传 characterId 直接以表单为种子润色", async () => {
    const ctx = await setupDb({ withWorldview: true });
    cleanupAll.push(ctx.cleanup);
    const channel = new FakeChannel([]);
    generateObjectCalls = [];
    generateObjectResult = polishedFixture;

    const result = await polishCharacter({ channel, novelId: NOVEL_ID, form: formFixture, ...ctx });
    expect(result.character.basicInfo.name).toBe("林恒");
    expect(ctx.characterStore.listCharacters(NOVEL_ID)).toHaveLength(0);
  });

  test("前置校验：小说不存在 / 世界观未确认 / 角色不存在与异小说均报可读错误", async () => {
    const noWorldview = await setupDb({ withCharacter: true, secondNovel: true });
    cleanupAll.push(noWorldview.cleanup);

    // 小说不存在
    await expect(
      polishCharacter({
        channel: new FakeChannel([]),
        novelId: "ffffffff-0000-7000-8000-000000000001",
        form: formFixture,
        ...noWorldview,
      }),
    ).rejects.toThrow("小说不存在，无法润色角色");

    // 世界观未确认
    await expect(
      polishCharacter({ channel: new FakeChannel([]), novelId: NOVEL_ID, form: formFixture, ...noWorldview }),
    ).rejects.toThrow("世界观未确认");

    // 角色不存在（编辑流传入库中不存在的 ID）
    const withWorldview = await setupDb({ withWorldview: true });
    cleanupAll.push(withWorldview.cleanup);
    await expect(
      polishCharacter({
        channel: new FakeChannel([]),
        novelId: NOVEL_ID,
        characterId: "ffffffff-0000-7000-8000-000000000002",
        form: formFixture,
        ...withWorldview,
      }),
    ).rejects.toThrow("角色不存在，无法润色");

    // 异小说（novel → 角色归属 → 世界观的校验顺序：归属校验先于世界观检查抛出）
    const seed = noWorldview.characterStore.listCharacters(NOVEL_ID)[0]!.id;
    await expect(
      polishCharacter({
        channel: new FakeChannel([]),
        novelId: OTHER_NOVEL_ID,
        characterId: seed,
        form: formFixture,
        ...noWorldview,
      }),
    ).rejects.toThrow("角色不属于该小说，无法润色");
  });
});

const extraCleanup: (() => Promise<void>)[] = [];
afterAll(async () => {
  await Promise.all(extraCleanup.map((fn) => fn()));
});

test("同一小说连续两次润色各自新建请求：模型各调用一次，结果随种子变化", async () => {
  const ctx = await setupDb({ withWorldview: true });
  extraCleanup.push(ctx.cleanup);
  generateObjectCalls = [];
  generateObjectResult = polishedFixtureFor("甲当归");
  const first = await polishCharacter({
    channel: new FakeChannel([]), novelId: NOVEL_ID, form: formFixTureSeed("甲当归"), ...ctx,
  });
  // 第二次：换了表单种子，必须重新调用模型而不是复用上一次完成根
  const secondForm = polishedFixtureFor("乙不成");
  generateObjectResult = secondForm;
  const second = await polishCharacter({
    channel: new FakeChannel([]), novelId: NOVEL_ID, form: formFixTureSeed("乙不成"), ...ctx,
  });
  expect(generateObjectCalls).toHaveLength(2);
  expect(generateObjectCalls[1]!.prompt).toContain("乙不成");
  expect(first.character.basicInfo.name).toBe("甲当归");
  // 结果跟随第二次的种子，不再返回第一次的结果
  expect(second.character.basicInfo.name).toBe("乙不成");
  expect(second.character).toEqual(secondForm);
});

test("中断后以新表单再点润色：新建根、结果基于新表单，旧根不被改写", async () => {
  const ctx = await setupDb({ withWorldview: true });
  extraCleanup.push(ctx.cleanup);
  generateObjectCalls = [];
  generateObjectResult = polishedFixtureFor("乙不成");

  // 第一次：模型调用前中断（等价用户点停止 / 关闭窗口），根保持 pending
  generateObjectFailure = new UserAbortedError();
  let firstRunId = "";
  await polishCharacter({
    channel: new FakeChannel([]), novelId: NOVEL_ID, form: formFixTureSeed("甲当归"),
    onRun: (run) => { firstRunId = run.id; }, ...ctx,
  }).catch(() => undefined);
  const store = new WorkflowInstanceStore(ctx.novelStore.database);
  expect(store.require(firstRunId).status).toBe("pending");

  // 第二次：换了表单，必须得到新根，而不是接续上面那个 pending 根
  generateObjectFailure = undefined;
  let secondRunId = "";
  const second = await polishCharacter({
    channel: new FakeChannel([]), novelId: NOVEL_ID, form: formFixTureSeed("乙不成"),
    onRun: (run) => { secondRunId = run.id; }, ...ctx,
  });
  expect(secondRunId).not.toBe(firstRunId);
  expect(generateObjectCalls.at(-1)!.prompt).toContain("乙不成");
  expect(second.character.basicInfo.name).toBe("乙不成");

  // 旧根保留自己的种子表单，没有被第二次请求刷掉
  const firstStages = (store.require(firstRunId).result ?? {}) as {
    validate_form?: { seedForm?: { basicInfo?: { name?: string } } };
  };
  expect(firstStages.validate_form?.seedForm?.basicInfo?.name).toBe("甲当归");
  expect(store.require(secondRunId).status).toBe("complete");
});

test("恢复：种子表单已随 validate_form 阶段持久化，缺失客户端表单也能续跑", async () => {
  const ctx = await setupDb({ withWorldview: true });
  extraCleanup.push(ctx.cleanup);
  generateObjectCalls = [];
  generateObjectResult = polishedFixture;
  let runId = "";
  await polishCharacter({
    channel: new FakeChannel([]), novelId: NOVEL_ID, form: formFixTureSeed("甲当归"),
    onRun: (run) => { runId = run.id; }, ...ctx,
  });
  // 运行行上留有种子表单（恢复不依赖客户端重传）
  const stored = (new WorkflowInstanceStore(ctx.novelStore.database).require(runId).result ?? {}) as {
    validate_form?: { seedForm?: unknown };
  };
  expect(stored.validate_form?.seedForm).toMatchObject({ basicInfo: { name: "甲当归" } });
});

/** 以角色名为种子的最小表单（必填齐备，可过 characterSchema） */
function formFixTureSeed(name: string) {
  return {
    basicInfo: { name },
    core: { desire: `渴望-${name}`, fear: `恐惧-${name}`, narrativeRole: "主角" },
    background: `背景-${name}`,
    creationPurpose: `创作目的-${name}`,
    endingDirection: `结局方向-${name}`,
  };
}

/** 完整润色结果（与种子同名，便于断言「结果跟随种子」） */
function polishedFixtureFor(name: string) {
  return {
    basicInfo: { name, gender: "男", appearance: "身形清瘦" },
    core: { desire: `渴望-${name}`, fear: `恐惧-${name}`, narrativeRole: "主角" },
    background: `背景-${name}`, personality: "坚韧", characterGoal: `目标-${name}`,
    creationPurpose: `创作目的-${name}`, trajectory: "轨迹", endingDirection: `结局方向-${name}`,
    relationships: "无",
  };
}
