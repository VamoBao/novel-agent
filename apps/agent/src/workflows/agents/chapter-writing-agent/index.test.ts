import { modelMessageSchema, NoObjectGeneratedError, type ModelMessage } from "ai";
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LanguageModelV4 } from "@ai-sdk/provider";
// store / channel 不依赖 'ai'，可静态导入；被测模块（间接引 ai）须在 mock 注册后动态导入
import { openDatabase } from "../../../state/db";
import { NovelStore } from "../../../state/novel-store";
import { OutlineStore } from "../../../state/outline-store";
import { WorldviewStore } from "../../../state/worldview-store";
import { CharacterStore } from "../../../state/character-store";
import { DocumentStore } from "../../../state/document-store";
import { StyleReferenceStore } from "../../../state/style-reference-store";
import { ForeshadowStore } from "../../../state/foreshadow-store";
import { CharacterMigrationStore } from "../../../state/migration-store";
import { ChapterReviewStore } from "../../../state/chapter-review-store";
import { FakeChannel } from "../../../ui/fake-channel";
import { writeDocumentArtifact } from "../../../output/document-writer";
import { REVIEW_NEIGHBOR_PROSE_BUDGET } from "./chapter-context";
import type { Character, Worldview } from "@novel/shared";
import type { WriteProgressEvent } from "./index";

type GenerateTextArgs = {
  model: unknown;
  messages: ModelMessage[];
  tools?: Record<string, { execute: (args: unknown) => unknown }>;
};
type GenerateObjectArgs = { model: unknown; prompt: string; system?: string; schemaName: string; messages?: ModelMessage[] };
let generateTextCalls: GenerateTextArgs[] = [];
let generateTextResult = "";
let generateObjectCalls: GenerateObjectArgs[] = [];
let patchCalls: string[] = [];
let reviewScript: {
  basic?: unknown[];
  logic?: unknown[];
  style?: { score: number | null };
  error?: Error;
  /** 仅下一次 generateObject 抛出的错误（模拟结构化输出校验失败后恢复） */
  errorOnce?: Error;
} = {};
let repairScript: Array<(context: {
  issue: { targets: Array<{ targetId: string }> };
}) => unknown> = [];
let verificationScript: Array<boolean | Error | { passed: boolean; quotes: (string | { paragraph: number; quote: string })[] }> = [];
let interruptAfterRepair = false;

function replaceFirstTarget(text: string): typeof repairScript[number] {
  return ({ issue }) => ({ proposal: "patched", reason: "更正原文", edits: [{ targetId: issue.targets[0]!.targetId, text }] });
}

function unresolved() {
  return { proposal: "unresolved", reason: "暂时无法定位", edits: [] };
}

function writingMessage(index: number): string {
  const message = generateTextCalls[index]!.messages[0];
  if (typeof message?.content !== "string") throw new Error("写作请求缺少文本 user 消息");
  return message.content;
}

const sdkModelMessageSchema = modelMessageSchema;
mock.module("ai", () => ({
  modelMessageSchema: sdkModelMessageSchema,
  NoObjectGeneratedError,
  tool: (spec: unknown) => spec,
  stepCountIs: () => () => false,
  generateObject: async (args: GenerateObjectArgs) => {
    generateObjectCalls.push({ ...args, prompt: args.prompt ?? JSON.stringify(args.messages) });
    if (reviewScript.error) throw reviewScript.error;
    if (reviewScript.errorOnce) {
      const error = reviewScript.errorOnce;
      reviewScript.errorOnce = undefined;
      throw error;
    }
    if (args.schemaName === "chapter_style_score") {
      return { object: { score: reviewScript.style ? reviewScript.style.score : 90 } };
    }
    return { object: { issues: args.schemaName === "chapter_basic_review" ? reviewScript.basic ?? [] : reviewScript.logic ?? [] } };
  },
  generateText: async (args: GenerateTextArgs) => {
    generateTextCalls.push(args);
    const message = args.messages[0]?.content;
    if (args.tools?.submit_repair && typeof message === "string") {
      patchCalls.push(message);
      const context = JSON.parse(message);
      const proposal = repairScript.shift()?.(context) ?? {
        proposal: "patched", reason: "补全", edits: [{ targetId: context.issue.targets[0].targetId, text: "修订内容" }],
      };
      args.tools.submit_repair.execute(proposal);
      if (interruptAfterRepair) throw new Error("修复检查点后中断");
    } else if (args.tools?.verify && typeof message === "string") {
      const context = JSON.parse(message);
      const outcome = verificationScript.shift();
      if (outcome instanceof Error) throw outcome;
      const result = typeof outcome === "object" ? outcome : { passed: outcome ?? true,
        quotes: [{ paragraph: 1, quote: context.paragraphs[0].text.slice(0, 5) }] };
      args.tools.verify.execute({ ...result, reason: "复核结论" });
    }
    return { text: generateTextResult, steps: [], response: { messages: [] } };
  },
}));

const { writeChapter } = await import("./index");
// 回落目标：Agent 会话模型实例（providers 静态导入，不受 mock 'ai' 影响）
const { model: agentModel } = await import("../../../providers/agent-model");

const DUMMY_MODEL = { modelId: "dummy-writing-model" } as unknown as LanguageModelV4;

const NOVEL_ID = "eeeeeeee-4444-7444-8555-666677778888";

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

const PROSE = "　　灵脉断绝的第九十九年，少年在市集的角落里睁开了眼。\n\n　　他掌心里那枚碎片微微发烫。";

/** 写作模型与系统级写作偏好环境变量备份（未配置路径用例需要清空） */
const WRITING_ENV_KEYS = [
  "WRITING_MODEL_NAME",
  "WRITING_MODEL_API_KEY",
  "WRITING_MODEL_BASE_URL",
  "NOVEL_CHAPTER_LENGTH_MIN",
  "NOVEL_CHAPTER_LENGTH_MAX",
  "NOVEL_CHAPTER_REPAIR_ATTEMPTS",
] as const;
let savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  generateTextCalls = [];
  generateTextResult = PROSE;
  savedEnv = {};
  for (const key of WRITING_ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  // 校验循环脚本状态复位（缺省 = 一次通过；用例内按需覆盖）
  repairScript = [];
  verificationScript = [];
  interruptAfterRepair = false;
  patchCalls = [];
  generateObjectCalls = [];
  reviewScript = {};
});

afterEach(() => {
  for (const key of WRITING_ENV_KEYS) {
    const value = savedEnv[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
});

/** 建临时库：小说 + 世界观 + 角色 + 一部一幕两章，返回各 store 与节点 ID */
async function setupDb(options: { withWorldview?: boolean; unbound?: boolean } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "novel-write-"));
  const db = openDatabase(join(dir, "test.db"));
  const outputDir = join(dir, "output");
  const novelStore = new NovelStore(db);
  const outlineStore = new OutlineStore(db);
  const worldviewStore = new WorldviewStore(db);
  const characterStore = new CharacterStore(db);
  const documentStore = new DocumentStore(db);
  const foreshadowStore = new ForeshadowStore(db);
  const migrationStore = new CharacterMigrationStore(db);
  novelStore.createNovel({ id: NOVEL_ID, name: "灵脉拾遗" });
  if (options.withWorldview !== false) {
    worldviewStore.saveWorldview(NOVEL_ID, worldviewFixture);
  }
  const lead = characterStore.addCharacter(NOVEL_ID, characterFixture);
  const [, act] = outlineStore.saveOutlineTree(NOVEL_ID, [
    {
      name: "第一部",
      summary: "灵脉断绝，少年拾遗",
      acts: [{ name: "第一幕", summary: "市集风波", keyPlotPoints: ["拾得灵脉碎片", "宗门追查"] }],
    },
  ]);
  const chapters = outlineStore.saveChapters(NOVEL_ID, act!.id, [
    { name: "第一章", summary: "少年在市集拾得碎片" },
    { name: "第二章", summary: "宗门来人追查" },
    { name: "第三章", summary: "碎片来历初现" },
  ]);
  if (!options.unbound) outlineStore.setChapterCharacters(NOVEL_ID, act!.id, chapters.map((c, i) => ({
    chapterId: c.id, characters: [{ characterId: lead.id, role: "本章任务" + i }],
  })));
  return {
    db,
    novelStore,
    outlineStore,
    worldviewStore,
    characterStore,
    documentStore,
    foreshadowStore,
    migrationStore,
    styleReferenceStore: new StyleReferenceStore(db),
    outputDir,
    actNodeId: act!.id,
    chapterNodeId: chapters[0]!.id,
    secondChapterNodeId: chapters[1]!.id,
    thirdChapterNodeId: chapters[2]!.id,
    cleanup: async () => {
      db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

describe("writeChapter", () => {
  const cleanupAll: (() => Promise<void>)[] = [];
  afterAll(async () => {
    await Promise.all(cleanupAll.map((fn) => fn()));
  });

  test("校验通过后单轮 generateText 生成正文并入库绑定（prompt 含全部上下文）", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    const channel = new FakeChannel([]);
    generateTextCalls = [];
    generateTextResult = PROSE;

    const result = await writeChapter({
      channel,
      novelId: NOVEL_ID,
      model: DUMMY_MODEL,
      ...ctx,
    });

    // 正文按「小说名/部名/章名.md」层级落文件，内容为生成文本
    const artifact = join(ctx.outputDir, NOVEL_ID, "第一部", `第一章-${result.documentId}.md`);
    expect(existsSync(artifact)).toBe(true);
    expect(readFileSync(artifact, "utf8")).toBe(PROSE.trim());

    // LLM 只调用一轮 generateText；prompt 携带章名/概述/世界观/前后章衔接信息
    expect(generateTextCalls).toHaveLength(1);
    const prompt = writingMessage(0);
    expect(prompt).toContain("第一章");
    expect(prompt).toContain("少年在市集拾得碎片");
    expect(prompt).toContain("九州大陆，灵脉断绝");
    expect(prompt).toContain("林恒");
    expect(prompt).toContain("市集风波");
    expect(prompt).toContain("本章任务0");
    expect(prompt).not.toContain("本章任务1");
    expect(prompt).toContain("下一章");
    expect(prompt).toContain("宗门来人追查");
    expect(prompt).toContain("2000~3000 字");
    // 未采集叙事视角（历史小说形态）：prompt 无该行（现状回归）
    expect(prompt).not.toContain("叙事视角：");

    // 库内只登记元数据：file_path 相对路径 + 字数；章节点 documentId 回写 + 状态 completed
    const chapter = ctx.outlineStore.getOutlineNode(ctx.chapterNodeId)!;
    expect(chapter.node.documentId).toBe(result.documentId);
    expect(chapter.node.status).toBe("completed");
    expect(result.wordCount).toBe(38);
    const stored = ctx.documentStore.getDocumentByChapter(ctx.chapterNodeId)!;
    expect(stored.filePath).toBe(
      artifact,
    );

    // 通知：启动与保存路径统计
    expect(channel.notifies.some((n) => n.includes("正文生成中"))).toBeTrue();
    expect(channel.notifies.some((n) => n.includes("版已保存"))).toBeTrue();
  });

  test("登场角色按章绑定过滤：绑定章 prompt 只含绑定角色，未绑定章零模型调用", async () => {
    const ctx = await setupDb({ unbound: true });
    cleanupAll.push(ctx.cleanup);
    // 追加第二角色并把第一章绑定到主角一人（模拟章节规划确认后的回填绑定）
    ctx.characterStore.addCharacter(NOVEL_ID, {
      ...characterFixture,
      basicInfo: { name: "萧无咎" },
      core: { desire: "垄断灵脉", fear: "基业倾覆", narrativeRole: "反派" },
    });
    const lin = ctx.characterStore.listCharacters(NOVEL_ID)[0]!;
    ctx.outlineStore.setChapterCharacters(NOVEL_ID, ctx.actNodeId, [
      { chapterId: ctx.chapterNodeId, characters: [{ characterId: lin.id, role: "蒙面试探" }] },
    ]);

    // 绑定章：只注入本章阵容（林恒），另一角色不进 prompt，无回退通知
    generateTextCalls = [];
    generateTextResult = PROSE;
    const boundChannel = new FakeChannel([]);
    await writeChapter({ channel: boundChannel, novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx });
    const boundPrompt = writingMessage(0);
    expect(boundPrompt).toContain("林恒");
    expect(boundPrompt).not.toContain("萧无咎");
    expect(boundChannel.notifies.some((n) => n.includes("🎭 本章未绑定登场角色"))).toBeFalse();

    expect(writingMessage(0)).toContain("蒙面试探");
    generateTextCalls = [];
    await expect(writeChapter({
      channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx,
      chapterNodeId: ctx.secondChapterNodeId,
    })).rejects.toThrow("登场名单");
    expect(generateTextCalls).toHaveLength(0);
  });

  test("角色迁移计划注入 prompt 且与校验 ① 同源；通知统计角色变化计划", async () => {
    const ctx = await setupDb({ unbound: true });
    cleanupAll.push(ctx.cleanup);
    const character = ctx.characterStore.listCharacters(NOVEL_ID)[0]!;
    const draft = ctx.migrationStore.addMigration(NOVEL_ID, character.id, {
      migrateField: "core.desire",
      newValue: "守护同伴",
      startChapterId: ctx.chapterNodeId,
      endChapterId: ctx.secondChapterNodeId,
      trigger: "经历背叛",
      transitionGuidance: "由复仇转向守护",
    });
    ctx.migrationStore.confirmMigration(NOVEL_ID, draft.id);

    const secondCharacter = ctx.characterStore.addCharacter(NOVEL_ID, {
      ...characterFixture, basicInfo: { name: "柳三" },
    });
    const secondMigration = ctx.migrationStore.addMigration(NOVEL_ID, secondCharacter.id, {
      migrateField: "core.desire", newValue: "独自复仇",
      startChapterId: ctx.chapterNodeId, endChapterId: ctx.secondChapterNodeId,
      trigger: "失去信任", transitionGuidance: "放弃合作",
    });
    ctx.migrationStore.confirmMigration(NOVEL_ID, secondMigration.id);
    ctx.outlineStore.setChapterCharacters(NOVEL_ID, ctx.actNodeId, [
      { chapterId: ctx.chapterNodeId, characters: [character, secondCharacter].map(c => ({ characterId: c.id, role: "交涉" })) },
    ]);

    const channel = new FakeChannel([]);
    generateTextCalls = [];
    generateObjectCalls = [];
    generateTextResult = PROSE;

    await writeChapter({ channel, novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx });

    const prompt = writingMessage(0);
    expect(prompt).toContain("【登场角色状态（角色基准卡 + 已结束迁移后的状态）】");
    expect(prompt).toContain("【本章角色变化计划（创作计划，不是已经发生的事实）】");
    expect(prompt).toContain("进行中");
    expect(prompt).toContain("旧值「夺回灵脉」→ 目标「守护同伴」");
    expect(prompt).toContain("诱因：经历背叛");
    // 写作要求附条件条（角色变化计划优先于伏笔/文风，编号从 6 起）
    expect(prompt).toContain("6. 本章角色变化按【本章角色变化计划】推进");
    // 校验 ① 收到同源角色行
    const contentPrompt = generateObjectCalls.find((call) => call.schemaName === "chapter_logic_review")!.prompt;
    expect(contentPrompt).toContain("【本章角色变化计划");
    expect(contentPrompt).toContain("旧值「夺回灵脉」→ 目标「守护同伴」");
    const plans = prompt.split("\n").filter((line) => line.includes("→ 目标"));
    expect(plans).toHaveLength(2);
    expect(plans.find((line) => line.includes("林恒"))).toContain("守护同伴");
    expect(plans.find((line) => line.includes("柳三"))).toContain("独自复仇");
    for (const plan of plans) expect(contentPrompt).toContain(plan);
    expect(channel.notifies.some((line) => line.includes("本章角色变化计划：2 条"))).toBe(true);
  });

  test("补全角色字段与已结束历史同时进入写作和内容审校", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    const character = ctx.characterStore.listCharacters(NOVEL_ID)[0]!;
    ctx.migrationStore.saveMigration(NOVEL_ID, character.id, {
      action: "create", confirm: true, input: {
        migrateField: "core.desire", newValue: "守护同伴", startChapterId: ctx.chapterNodeId,
        endChapterId: ctx.chapterNodeId, trigger: "历史独有诱因", transitionGuidance: "历史独有过渡",
      },
    });
    generateTextCalls = [];
    generateObjectCalls = [];
    generateTextResult = PROSE;
    await writeChapter({ channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx, chapterNodeId: ctx.secondChapterNodeId });
    const prompt = writingMessage(0);
    const review = generateObjectCalls.find(call => call.schemaName === "chapter_logic_review")!.prompt;
    for (const expected of ["背景：青云市集的散修少年", "创作目的：承载打破宗门垄断的主线", "结局方向：打破垄断后归隐", "【已结束角色迁移历史", "林恒 · 渴望（计划区间已结束", "旧值「夺回灵脉」→ 目标「守护同伴」", "诱因：历史独有诱因", "过渡描述：历史独有过渡", "不代表正文已兑现"]) {
      expect(prompt).toContain(expected);
      expect(review).toContain(expected);
    }
  });

  test("无迁移时角色块只含基准卡与已结束状态（无计划块、无附加要求）", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    const channel = new FakeChannel([]);
    generateTextCalls = [];
    generateTextResult = PROSE;

    await writeChapter({ channel, novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx });

    const prompt = writingMessage(0);
    expect(prompt).toContain("【登场角色状态（角色基准卡 + 已结束迁移后的状态）】");
    expect(prompt).not.toContain("【本章角色变化计划");
    expect(prompt).not.toContain("本章角色变化按【本章角色变化计划】推进");
    expect(channel.notifies.some((line) => line.includes("本章角色变化计划"))).toBe(false);
  });

  test("写作偏好小说级覆盖：篇幅进 prompt 与通报，文风评分只记录不触发返修", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    // 小说级：篇幅 3000~4500；系统级（注入）：1500~2500
    ctx.novelStore.updateWritingPrefs(NOVEL_ID, {
      chapterLengthMin: 3000,
      chapterLengthMax: 4500,
    });
    ctx.styleReferenceStore.addStyleReference(NOVEL_ID, { name: "样本", content: "文风文本。" });
    generateTextCalls = [];
    generateObjectCalls = [];
    patchCalls = [];
    // 文风三维 90/80/80 → 平均 83 分：低于历史上任何合格线档位，但不再影响通过判定
    reviewScript = { style: { score: 83 } };

    const channel = new FakeChannel([]);
    const events: WriteProgressEvent[] = [];
    await writeChapter({
      channel,
      novelId: NOVEL_ID,
      model: DUMMY_MODEL,
      onProgress: (event) => events.push(event),
      systemWritingPrefs: { chapterLengthMin: 1500, chapterLengthMax: 2500 },
      ...ctx,
    });

    // 篇幅：小说级胜出，系统级不出现
    const prompt = writingMessage(0);
    expect(prompt).toContain("篇幅约 3000~4500 字");
    expect(prompt).not.toContain("1500~2500");
    // 文风：prompt 只要求打分记录，不含合格线表述
    const stylePrompt = generateObjectCalls.find((call) => call.schemaName === "chapter_style_score")!.prompt;
    expect(stylePrompt).toContain("文风文本。");
    expect(stylePrompt).not.toContain("分及以上为合格");
    // 83 分也一次通过：不进入第 2 轮修订
    expect(generateTextCalls).toHaveLength(1);
    expect(patchCalls).toHaveLength(0);
    // 进度事件不再携带阈值；覆盖通报只有篇幅一条
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((event) => !("stylePassScore" in event))).toBeTrue();
    expect(channel.notifies.some((n) => n.includes("📏 本小说篇幅偏好：约 3000~4500 字（覆盖系统设置）"))).toBeTrue();
    expect(channel.notifies.some((n) => n.includes("文风合格线"))).toBeFalse();
    // 评分落库：83 分写入 documents.style_score，供章卡展示
    expect(ctx.documentStore.getDocumentByChapter(ctx.chapterNodeId)!.styleScore).toBe(83);
  });

  test("文风评分落库：未启用参考文风或依据不足记 null", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    generateTextCalls = [];
    generateObjectCalls = [];

    // 未启用参考文风 → style.skipped → 记 null
    await writeChapter({
      channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL,
      systemWritingPrefs: { chapterLengthMin: 1200, chapterLengthMax: 1800 }, ...ctx,
    });
    expect(ctx.documentStore.getDocumentByChapter(ctx.chapterNodeId)!.styleScore).toBeNull();

    // 启用文风但三维依据不足（score=null）→ 记 null
    ctx.styleReferenceStore.addStyleReference(NOVEL_ID, { name: "样本", content: "文风文本。" });
    reviewScript = { style: { score: null } };
    await writeChapter({
      channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL,
      systemWritingPrefs: { chapterLengthMin: 1200, chapterLengthMax: 1800 }, ...ctx,
    });
    expect(ctx.documentStore.getDocumentByChapter(ctx.chapterNodeId)!.styleScore).toBeNull();
  });

  test("写作偏好系统级回落：小说未设置时用系统值，无覆盖通报；小说级半设篇幅防御性忽略", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    // 小说级篇幅未设 → 篇幅走系统级
    ctx.novelStore.updateWritingPrefs(NOVEL_ID, {
      chapterLengthMin: null,
      chapterLengthMax: null,
    });
    ctx.styleReferenceStore.addStyleReference(NOVEL_ID, { name: "样本", content: "文风文本。" });
    generateTextCalls = [];
    generateObjectCalls = [];
    generateTextResult = PROSE;

    const channel = new FakeChannel([]);
    await writeChapter({
      channel,
      novelId: NOVEL_ID,
      model: DUMMY_MODEL,
      systemWritingPrefs: { chapterLengthMin: 1200, chapterLengthMax: 1800 },
      ...ctx,
    });

    const prompt = writingMessage(0);
    expect(prompt).toContain("篇幅约 1200~1800 字");
    // 篇幅未设小说级 → 无覆盖通报（文风已无阈值可通报）
    expect(channel.notifies.some((n) => n.includes("本小说篇幅偏好"))).toBeFalse();

    // 库内半设篇幅（绕过 store 校验的手改形态）：该级篇幅整体忽略，回落系统级
    ctx.db
      .prepare(`UPDATE novels SET chapter_length_min = 9999 WHERE id = ?`)
      .run(NOVEL_ID);
    generateTextCalls = [];
    await writeChapter({
      channel: new FakeChannel([]),
      novelId: NOVEL_ID,
      model: DUMMY_MODEL,
      systemWritingPrefs: { chapterLengthMin: 1200, chapterLengthMax: 1800 },
      ...ctx,
    });
    expect(writingMessage(0)).toContain("篇幅约 1200~1800 字");
  });

  test("叙事视角注入：采集后随【小说】块进 prompt（全程保持），未采集零注入", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    ctx.novelStore.updateNovel(NOVEL_ID, { narrativePov: "第三人称限知" });
    generateTextCalls = [];
    generateTextResult = PROSE;

    await writeChapter({ channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx });

    const prompt = writingMessage(0);
    expect(prompt).toContain("叙事视角：第三人称限知");
    expect(prompt).toContain("正文叙述全程保持该视角");
    // 位于【小说】块内（书名 / 简介之后，世界观之前）
    const novelAt = prompt.indexOf("【小说】");
    const povAt = prompt.indexOf("叙事视角：");
    const worldviewAt = prompt.indexOf("【世界观】");
    expect(povAt).toBeGreaterThan(novelAt);
    expect(povAt).toBeLessThan(worldviewAt);
  });

  test("跨幕上一章衔接：前章正文可用时注入 prompt，超预算回退概述", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    // 追加第二幕与第四章（跨幕衔接）
    const act1 = ctx.outlineStore
      .listOutlineNodes(NOVEL_ID, { currentOnly: true })
      .find((n) => n.node.type === "act")!;
    const extraAct = ctx.outlineStore.addOutlineNode(NOVEL_ID, {
      type: "act",
      name: "第二幕",
      summary: "幕二梗概",
      keyPlotPoints: ["点二"],
      sort: 2,
      parentId: act1.node.parentId,
    });
    const [fourth] = ctx.outlineStore.saveChapters(NOVEL_ID, extraAct.id, [
      { name: "第四章", summary: "第四章概述" },
    ]);
    ctx.outlineStore.setChapterCharacters(NOVEL_ID, extraAct.id, [{
      chapterId: fourth!.id, characters: [{ characterId: ctx.characterStore.listCharacters(NOVEL_ID)[0]!.id, role: "寻找线索" }],
    }]);
    const thirdChapter = ctx.outlineStore.getOutlineNode(ctx.thirdChapterNodeId)!;
    const prose = "第三章的结尾：碎片映出旧日影像。";
    const relative = "eeeeeeee-4444-7444-8555-666677778888/第一部/第三章.md";
    writeDocumentArtifact(relative, prose, ctx.outputDir);
    ctx.documentStore.saveChapterDocument(NOVEL_ID, thirdChapter.id, relative, 16);

    const channel = new FakeChannel([]);
    generateTextCalls = [];
    generateTextResult = PROSE;
    await writeChapter({ channel, novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx, chapterNodeId: fourth!.id });
    let prompt = writingMessage(0);
    expect(prompt).toContain("【上一章（衔接其结尾，不要重复叙述）】");
    expect(prompt).toContain("第三章");
    expect(prompt).toContain(prose);

    // 超预算：整条降级为概述（不截断、不注入正文）
    const big = "字".repeat(8001);
    writeDocumentArtifact(relative, big, ctx.outputDir);
    generateTextCalls = [];
    await writeChapter({ channel, novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx, chapterNodeId: fourth!.id });
    prompt = writingMessage(0);
    expect(prompt).not.toContain(big);
    expect(prompt).toContain("第三章：碎片来历初现");
  });

  test("前置校验：小说不存在 / 章节不存在 / 非章节点 / 已有正文 / 世界观未确认均报可读错误", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    const base = { channel: new FakeChannel([]), model: DUMMY_MODEL, ...ctx } as const;

    // 小说不存在
    await expect(
      writeChapter({ ...base, novelId: "ffffffff-0000-7000-8000-000000000001", chapterNodeId: ctx.chapterNodeId }),
    ).rejects.toThrow("小说不存在，无法生成正文");

    // 章节节点不存在
    await expect(
      writeChapter({ ...base, novelId: NOVEL_ID, chapterNodeId: "ffffffff-0000-7000-8000-000000000002" }),
    ).rejects.toThrow("章节节点不存在或不属于该小说");

    // 非章节点（幕）
    await expect(
      writeChapter({ ...base, novelId: NOVEL_ID, chapterNodeId: ctx.actNodeId }),
    ).rejects.toThrow("不是章");

    // 已有正文不再拒绝：走重新生成路径（覆盖替换，见下方重生成用例）

    // 世界观未确认（另一章，避开上一用例的正文占用）
    const noWorldview = await setupDb({ withWorldview: false });
    cleanupAll.push(noWorldview.cleanup);
    await expect(
      writeChapter({
        channel: new FakeChannel([]),
        novelId: NOVEL_ID,
        model: DUMMY_MODEL,
        ...noWorldview,
      }),
    ).rejects.toThrow("世界观未确认");
  });

  test("写作模型未配置：回落 Agent 会话模型（OpenAI 兼容）仍完成生成与入库", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    generateTextCalls = [];
    generateTextResult = PROSE;

    const result = await writeChapter({
      channel: new FakeChannel([]),
      novelId: NOVEL_ID,
      ...ctx,
    });

    // 回落实例即 agent-model.ts 的 model；正文照常落文件入库
    expect(generateTextCalls).toHaveLength(1);
    expect(generateTextCalls[0]!.model).toBe(agentModel);
    expect(existsSync(ctx.documentStore.getDocument(result.documentId)!.filePath)).toBe(true);
    expect(result.documentId).toBeDefined();
  });

  test("同名旧正文保留，新版本路径使用正文 ID", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    generateTextCalls = [];
    generateTextResult = PROSE;

    // 预置同名文件（模拟上一版大纲的同名章正文残留）
    const legacy = join(ctx.outputDir, "eeeeeeee-4444-7444-8555-666677778888", "第一部", "第一章.md");
    await Bun.write(legacy, "旧版同名章的正文。");

    const result = await writeChapter({
      channel: new FakeChannel([]),
      novelId: NOVEL_ID,
      model: DUMMY_MODEL,
      ...ctx,
    });

    expect(readFileSync(legacy, "utf8")).toBe("旧版同名章的正文。");
    const newPath = ctx.documentStore.getDocument(result.documentId)!.filePath;
    expect(newPath.endsWith(`第一章-${result.documentId}.md`)).toBeTrue();
    expect(readFileSync(newPath, "utf8")).toBe(PROSE.trim());
  });

  test("库绑定失败：回滚删除已写文件，不留孤儿", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    generateTextCalls = [];
    generateTextResult = PROSE;

    ctx.documentStore.database.exec(`
      CREATE TRIGGER fail_document BEFORE INSERT ON documents BEGIN SELECT RAISE(ABORT, '模拟库写入失败'); END;
    `);

    await expect(
      writeChapter({
        channel: new FakeChannel([]),
        novelId: NOVEL_ID,
        model: DUMMY_MODEL,
        ...ctx,
      }),
    ).rejects.toThrow("模拟库写入失败");
    expect(existsSync(join(ctx.outputDir, "eeeeeeee-4444-7444-8555-666677778888", "第一部", "第一章.md"))).toBe(false);
    expect(ctx.documentStore.listDocuments(NOVEL_ID)).toHaveLength(0);
  });

  test("生成结果为空：抛可读错误且库中无残留", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    generateTextCalls = [];
    generateTextResult = "   ";

    await expect(
      writeChapter({
        channel: new FakeChannel([]),
        novelId: NOVEL_ID,
        model: DUMMY_MODEL,
        ...ctx,
      }),
    ).rejects.toThrow("空正文");
    expect(ctx.documentStore.listDocuments(NOVEL_ID)).toHaveLength(0);
    expect(ctx.outlineStore.getOutlineNode(ctx.chapterNodeId)!.node.documentId).toBeNull();
  });

  test("无启用文风：prompt 无【参考文风】段与模仿要求、零文风通知（现状回归）", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    generateTextCalls = [];
    generateTextResult = PROSE;

    // 库里有文风但全部停用——同样视为无启用文风
    ctx.styleReferenceStore.addStyleReference(NOVEL_ID, {
      name: "停用样本",
      content: "被停用的文风。",
      enabled: false,
    });

    const channel = new FakeChannel([]);
    await writeChapter({ channel, novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx });

    const prompt = writingMessage(0);
    expect(prompt).not.toContain("【参考文风】");
    expect(prompt).not.toContain("模仿参考文风");
    expect(prompt).not.toContain("被停用的文风");
    expect(channel.notifies.some((n) => n.includes("参考文风"))).toBeFalse();
  });

  test("启用文风注入：【参考文风】段落位于下一章块之后写作要求之前，附模仿要求与生效清单通知", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    generateTextCalls = [];
    generateTextResult = PROSE;

    ctx.styleReferenceStore.addStyleReference(NOVEL_ID, {
      name: "江南式打斗",
      content: "刀光一闪，血溅三步。",
    });
    ctx.styleReferenceStore.addStyleReference(NOVEL_ID, {
      name: "张爱玲腔",
      content: "生命是一袭华美的袍。",
    });

    const channel = new FakeChannel([]);
    await writeChapter({ channel, novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx });

    const prompt = writingMessage(0);
    // 两份样本全文与名字随段注入
    expect(prompt).toContain("【参考文风】");
    expect(prompt).toContain("（江南式打斗）");
    expect(prompt).toContain("刀光一闪，血溅三步。");
    expect(prompt).toContain("（张爱玲腔）");
    expect(prompt).toContain("生命是一袭华美的袍。");
    // 长样本放尾部：下一章衔接块之后、写作要求之前
    const styleAt = prompt.indexOf("【参考文风】");
    const nextAt = prompt.indexOf("【下一章");
    const reqAt = prompt.indexOf("写作要求：");
    expect(nextAt).toBeGreaterThan(-1);
    expect(styleAt).toBeGreaterThan(nextAt);
    expect(styleAt).toBeLessThan(reqAt);
    // 写作要求附模仿条（模仿风格但不抄袭情节与专有名词）
    expect(prompt).toContain("模仿参考文风");
    expect(prompt).toContain("不抄袭其具体情节与专有名词");
    // 生成前通报生效样本名单
    expect(channel.notifies.some((n) => n.includes("🖋️ 本次参考文风：江南式打斗、张爱玲腔"))).toBeTrue();
  });

  test("混合启用停用：只注入启用条目，通知名单不含停用样本", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    generateTextCalls = [];
    generateTextResult = PROSE;

    ctx.styleReferenceStore.addStyleReference(NOVEL_ID, {
      name: "启用样本",
      content: "启用的文风文本。",
      enabled: true,
    });
    ctx.styleReferenceStore.addStyleReference(NOVEL_ID, {
      name: "停用样本",
      content: "停用的文风文本。",
      enabled: false,
    });

    const channel = new FakeChannel([]);
    await writeChapter({ channel, novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx });

    const prompt = writingMessage(0);
    expect(prompt).toContain("（启用样本）");
    expect(prompt).toContain("启用的文风文本。");
    expect(prompt).not.toContain("（停用样本）");
    expect(prompt).not.toContain("停用的文风文本。");
    expect(channel.notifies.some((n) => n.includes("🖋️ 本次参考文风：启用样本"))).toBeTrue();
  });

  test("无绑定伏笔：prompt 无【本章伏笔】段与伏笔要求、无伏笔通知（现状回归）", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    generateTextCalls = [];
    generateTextResult = PROSE;

    const channel = new FakeChannel([]);
    await writeChapter({ channel, novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx });

    const prompt = writingMessage(0);
    expect(prompt).not.toContain("【本章伏笔】");
    expect(prompt).not.toContain("按注意度控制显隐程度");
    // 写作要求编号与既有形态一致（无附加条时「只输出正文文本」仍是第 6 条）
    expect(prompt).toContain("6. 只输出正文文本");
    expect(channel.notifies.some((n) => n.includes("本章伏笔"))).toBeFalse();
  });

  test("登场与同章种收注入：伏笔块位于下一章块之后参考文风之前，通知统计，要求附加条编号顺延", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    generateTextCalls = [];
    generateTextResult = PROSE;

    const lin = ctx.characterStore.listCharacters(NOVEL_ID)[0]!;
    ctx.foreshadowStore.addForeshadow(NOVEL_ID, {
      surfaceAction: "碎片刻着细如发丝的痕",
      hiddenTruth: "碎片是宗门失窃的镇脉之物",
      attentionLevel: 7,
      recoveryStatus: "unrecovered",
      appearChapterId: ctx.chapterNodeId,
      characterIds: [lin.id],
    });
    ctx.foreshadowStore.addForeshadow(NOVEL_ID, {
      surfaceAction: "宗门告示的墨迹未干",
      hiddenTruth: "告示出自宗门内鬼",
      attentionLevel: 5,
      recoveryStatus: "unrecovered",
      appearChapterId: ctx.chapterNodeId,
      recoverChapterIds: [ctx.chapterNodeId],
    });
    ctx.styleReferenceStore.addStyleReference(NOVEL_ID, { name: "样本", content: "文风文本。" });

    const channel = new FakeChannel([]);
    await writeChapter({ channel, novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx });

    const prompt = writingMessage(0);
    expect(prompt).toContain("【本章伏笔】");
    expect(prompt).toContain("一、本章登场");
    expect(prompt).toContain("碎片刻着细如发丝的痕");
    expect(prompt).toContain("服务角色：林恒");
    expect(prompt).toContain("二、本章回收");
    expect(prompt).toContain("登场于本章：");
    // 块位置：下一章块之后、参考文风之前（核心叙事上下文区，长样本文风仍留尾部）
    const foreshadowAt = prompt.indexOf("【本章伏笔】");
    const nextAt = prompt.indexOf("【下一章");
    const styleAt = prompt.indexOf("【参考文风】");
    const reqAt = prompt.indexOf("写作要求：");
    expect(nextAt).toBeGreaterThan(-1);
    expect(foreshadowAt).toBeGreaterThan(nextAt);
    expect(foreshadowAt).toBeLessThan(styleAt);
    expect(styleAt).toBeLessThan(reqAt);
    // 条件附加要求编号顺延：6=伏笔、7=文风、8=只输出正文文本
    expect(prompt).toContain("6. 本章如有登场伏笔");
    expect(prompt).toContain("7. 模仿参考文风");
    expect(prompt).toContain("8. 只输出正文文本");
    expect(channel.notifies.some((n) => n.includes("🔮 本章伏笔：登场 1 条、回收 1 条"))).toBeTrue();
  });

  test("回收伏笔登场章上下文：正文优先注入、未生成章概述兜底，通知带降级计数", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    generateTextCalls = [];
    generateTextResult = PROSE;

    // 登场章 = 第一章（写正文文件 + 登记元数据）；另一条伏笔登场章 = 第三章（未写正文）
    const prose = "　　少年把碎片藏进袖中，指腹擦过那道细如发丝的刻痕。\n\n　　宗门的告示贴在市集口，墨迹未干。";
    const rel = join("eeeeeeee-4444-7444-8555-666677778888", "第一部", "第一章.md");
    writeDocumentArtifact(rel, prose, ctx.outputDir);
    ctx.documentStore.saveChapterDocument(NOVEL_ID, ctx.chapterNodeId, rel, 52);
    ctx.foreshadowStore.addForeshadow(NOVEL_ID, {
      surfaceAction: "碎片刻有宗门印记",
      hiddenTruth: "碎片是宗门失窃的镇脉之物",
      attentionLevel: 6,
      recoveryStatus: "unrecovered",
      appearChapterId: ctx.chapterNodeId,
      recoverChapterIds: [ctx.secondChapterNodeId],
    });
    ctx.foreshadowStore.addForeshadow(NOVEL_ID, {
      surfaceAction: "告示墨迹未干",
      hiddenTruth: "告示出自内鬼",
      attentionLevel: 5,
      recoveryStatus: "unrecovered",
      appearChapterId: ctx.thirdChapterNodeId,
      recoverChapterIds: [ctx.secondChapterNodeId],
    });

    const channel = new FakeChannel([]);
    await writeChapter({
      channel,
      novelId: NOVEL_ID,
      model: DUMMY_MODEL,
      ...ctx,
      chapterNodeId: ctx.secondChapterNodeId,
    });

    const prompt = writingMessage(0);
    expect(prompt).toContain("登场于《第一章》");
    expect(prompt).toContain("登场章正文（呼应其细节，不要照抄）：");
    expect(prompt).toContain(prose);
    expect(prompt).toContain("登场章正文未生成——该章剧情概述：碎片来历初现");
    expect(prompt).not.toContain("一、本章登场");
    expect(
      channel.notifies.some((n) =>
        n.includes("🔮 本章伏笔：登场 0 条、回收 2 条（1 条登场章正文缺失或超预算，以概述代替）"),
      ),
    ).toBeTrue();
  });

  test("阶段回收章：写作与 eval 同源约束保留核心真相，不按数组末项判定最终回收", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    generateTextCalls = [];
    generateTextResult = "宗门追查碎片的刻痕，尚未说明它的全部用途。";
    ctx.foreshadowStore.addForeshadow(NOVEL_ID, {
      surfaceAction: "碎片刻痕", hiddenTruth: "碎片是密钥", attentionLevel: 6,
      recoveryStatus: "recovered", appearChapterId: ctx.chapterNodeId,
      recoverChapterIds: [ctx.thirdChapterNodeId, ctx.secondChapterNodeId],
    });
    await writeChapter({ channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL,
      ...ctx, chapterNodeId: ctx.secondChapterNodeId });
    const writing = writingMessage(0);
    const review = generateObjectCalls.find(call => call.schemaName === "chapter_logic_review")!.prompt;
    for (const prompt of [writing, review]) {
      expect(prompt).toContain("回收阶段：阶段回收");
      expect(prompt).toContain("最终回收章：《第三章》（全书第 3 章）");
      expect(prompt).toContain("不得提前完整揭露隐藏真相");
      expect(prompt).not.toContain("回收阶段：最终回收");
    }
    expect(review).toContain("不得提前完整揭露隐藏真相");
  });

  test("跨阶段同源问题只入队一次：基础阶段的文本错误与逻辑阶段的伏笔错误指向同一句时合并证据", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    const options = { channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx };
    generateTextResult = "老张笑着唤他师叔。\n\n碎片仍在袖中。";
    // 基础阶段：错称谓（text）。逻辑阶段：同一句与伏笔真相冲突（foreshadow-error），
    // 多带一条伏笔资料引用——两阶段证据不同但共享同一句原文，应只保留一条问题
    const same = { paragraph: 1, quote: "师叔" };
    const longer = { paragraph: 1, quote: "唤他师叔" };
    reviewScript = {
      basic: [{ kind: "text", description: "错称谓", guidance: "改为师傅", acceptance: "称谓为师傅",
        evidence: [same], references: [], repairType: "edit",
        targets: [{ ...same, operation: "replace" }] }],
      logic: [{ kind: "foreshadow-error", description: "称谓与真相冲突", guidance: "核对真相", acceptance: "不再称师叔",
        evidence: [longer], references: [{ key: "chapter", quote: "少年在市集拾得碎片" }], repairType: "edit",
        targets: [{ ...same, operation: "replace" }] }],
    };
    repairScript = [({ issue: item }) => ({ proposal: "patched", reason: "统一改称师傅",
      edits: [{ targetId: item.targets[0]!.targetId, text: "师傅" }] })];
    verificationScript = [true];
    await writeChapter(options);

    const review = new ChapterReviewStore(ctx.db);
    const [run] = review.latestForNovel(NOVEL_ID);
    const issues = review.issues(run!.id);
    // 同一句只排队一次：保留先入队的类别与指导，逻辑阶段的伏笔证据并入同一条
    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ kind: "text", description: "错称谓", attempts: 1, status: "fixed" });
    expect(issues[0]!.guidance).toContain("核对真相");
    expect(issues[0]!.acceptance).toContain("不再称师叔");
    expect(issues[0]!.evidence.filter(item => item.source === "reference").map(item => item.quote))
      .toEqual(["少年在市集拾得碎片"]);
    // 修复与验收各只跑一次（不占两套预算）
    expect(patchCalls).toHaveLength(1);
  });

  test("同段或同资料中的旁证不会合并不同的修改目标", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    generateTextResult = "林衡走入房间。旁人称他为师叔。";
    const name = { paragraph: 1, quote: "林衡" };
    const title = { paragraph: 1, quote: "师叔" };
    const scene = { paragraph: 1, quote: "走入房间" };
    const references = [{ key: "chapter", quote: "少年在市集拾得碎片" }];
    reviewScript = {
      basic: [{ kind: "text", description: "姓名拼错", guidance: "改名", acceptance: "姓名正确",
        evidence: [name, scene], references, repairType: "edit", targets: [{ ...name, operation: "replace" }] }],
      logic: [{ kind: "foreshadow-error", description: "亲属伏笔错误", guidance: "改称谓", acceptance: "称谓正确",
        evidence: [scene, title], references, repairType: "edit", targets: [{ ...title, operation: "replace" }] }],
    };
    repairScript = [replaceFirstTarget("林恒"), replaceFirstTarget("师傅")];
    const { documentId } = await writeChapter({ channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx });
    const [run] = new ChapterReviewStore(ctx.db).latestForNovel(NOVEL_ID);
    expect(run!.issues.map(issue => issue.description)).toEqual(["姓名拼错", "亲属伏笔错误"]);
    expect(readFileSync(ctx.documentStore.getDocument(documentId)!.filePath, "utf8")).toBe("林恒走入房间。旁人称他为师傅。");
  });

  test("同一轮初审重复报告相同位置和证据时，只修一次", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    const wrong = { paragraph: 1, quote: "灵脉" };
    const issue = { kind: "text", description: "错写", guidance: "更正", acceptance: "改妥", evidence: [wrong],
      references: [], repairType: "edit", targets: [{ ...wrong, operation: "replace" }] };
    reviewScript = { basic: [issue, issue] };
    repairScript = [replaceFirstTarget("灵泉")];
    await writeChapter({ channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx });
    const [run] = new ChapterReviewStore(ctx.db).latestForNovel(NOVEL_ID);
    expect(run!.issues.map(({ status, attempts }) => [status, attempts])).toEqual([["fixed", 1]]);
  });

  test("逻辑校验返回基础类问题时收录并继续，不中断校审", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    const quote = { paragraph: 1, quote: "少年在市集" };
    reviewScript = {
      logic: [{ kind: "text", description: "错写", guidance: "更正", acceptance: "改妥", evidence: [quote],
        references: [], repairType: "edit", targets: [{ ...quote, operation: "replace" }] }],
    };
    repairScript = [replaceFirstTarget("林恒")];
    const channel = new FakeChannel([]);
    await writeChapter({ channel, novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx });
    const [run] = new ChapterReviewStore(ctx.db).latestForNovel(NOVEL_ID);
    expect(run!.issues.map(({ kind, stage, status }) => [kind, stage, status])).toEqual([["text", "logic", "fixed"]]);
    expect(channel.notifies.some(message => message.includes("本阶段外的问题类别"))).toBeTrue();
  });

  test("结构化输出校验失败时按可解析条目继续校审", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    const first = { paragraph: 1, quote: "灵脉断绝" };
    const second = { paragraph: 1, quote: "少年在市集" };
    const issue = { kind: "contradiction", description: "前后矛盾", guidance: "统一设定", acceptance: "不再矛盾",
      evidence: [first, second], references: [], repairType: "edit", targets: [{ ...first, operation: "replace" }] };
    reviewScript.logic = [];
    reviewScript.errorOnce = new NoObjectGeneratedError({
      message: "结构化输出校验失败",
      text: JSON.stringify({ issues: [issue] }),
      response: { id: "response-1", modelId: "dummy-review-model", timestamp: new Date() },
      usage: {
        inputTokens: 1, outputTokens: 1, totalTokens: 2,
        inputTokenDetails: { noCacheTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
        outputTokenDetails: { textTokens: 1, reasoningTokens: 0 },
      },
      finishReason: "stop",
    });
    repairScript = [replaceFirstTarget("灵脉之力")];
    const channel = new FakeChannel([]);
    await writeChapter({ channel, novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx });
    const [run] = new ChapterReviewStore(ctx.db).latestForNovel(NOVEL_ID);
    expect(run!.issues.map(({ kind, status }) => [kind, status])).toEqual([["contradiction", "fixed"]]);
    expect(channel.notifies.some(message => message.includes("结构不符"))).toBeTrue();
  });

  test("证据无法核验的问题跳过并提示，不中断校审", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    reviewScript = {
      basic: [{ kind: "text", description: "错写", guidance: "更正", acceptance: "改妥",
        evidence: [{ paragraph: 1, quote: "正文中不存在的句子" }], references: [], repairType: "edit",
        targets: [{ paragraph: 1, quote: "正文中不存在的句子", operation: "replace" }] }],
    };
    const channel = new FakeChannel([]);
    await writeChapter({ channel, novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx });
    const [run] = new ChapterReviewStore(ctx.db).latestForNovel(NOVEL_ID);
    expect(run!.issues).toHaveLength(0);
    expect(channel.notifies.some(message => message.includes("证据无法核验"))).toBeTrue();
  });

  test.each(["新任务", "旧任务恢复"])("%s：两次初审的邻章正文均受预算约束", async (scenario) => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    const channel = new FakeChannel([]);
    const options = { channel, novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx };
    const quote = "少年在市集拾得碎片";
    const neighborProse = "雪山静立".repeat(1300) + quote;
    const path = "novel/第一部/第二章.md";
    writeDocumentArtifact(path, neighborProse, ctx.outputDir);
    const neighbor = ctx.documentStore.saveChapterDocument(NOVEL_ID, ctx.secondChapterNodeId, path, neighborProse.length);
    const originalParagraph = scenario === "新任务" ? 1 : 7;
    if (scenario === "旧任务恢复") {
      reviewScript.error = new Error("初审中断");
      await expect(writeChapter(options)).rejects.toThrow("初审中断");
      const queue = new ChapterReviewStore(ctx.db);
      const paused = queue.active(ctx.chapterNodeId)!;
      queue.saveRun({ ...paused, references: paused.references!.map(reference => reference.key === "next"
        ? { ...reference, content: `（原文第 ${originalParagraph} 段）${neighborProse}` } : reference) });
      reviewScript = {};
      generateObjectCalls = [];
    }

    await writeChapter(options);
    expect(generateObjectCalls.map(call => call.schemaName)).toEqual(["chapter_basic_review", "chapter_logic_review"]);
    for (const call of generateObjectCalls) {
      const message = call.messages?.[0]?.content;
      const part = Array.isArray(message) ? message[0] : undefined;
      if (!part || part.type !== "text") throw new Error("审校请求缺少资料");
      const references = JSON.parse(part.text) as { key: string; recordId: string; content: string }[];
      const next = references.find(reference => reference.key === "next")!;
      expect(next.recordId).toBe(neighbor.id);
      expect(next.content.length).toBeLessThanOrEqual(REVIEW_NEIGHBOR_PROSE_BUDGET);
      expect(next.content.startsWith(`（原文第 ${originalParagraph} 段节选）`)).toBeTrue();
      expect(next.content.includes(quote)).toBeTrue();
    }
  });

  test("两次校验共用初稿与剧情资料，空队列只评最终文风", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    ctx.novelStore.updateNovel(NOVEL_ID, { narrativePov: "第三人称限知", description: "争夺灵脉" });
    ctx.styleReferenceStore.addStyleReference(NOVEL_ID, { name: "样本", content: "文风文本。" });
    const events: WriteProgressEvent[] = [];
    await writeChapter({ channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL,
      reviewModel: DUMMY_MODEL, onProgress: event => events.push(event), ...ctx });
    expect(generateTextCalls).toHaveLength(1);
    expect(generateObjectCalls.map(call => call.schemaName)).toEqual(["chapter_basic_review", "chapter_logic_review", "chapter_style_score"]);
    for (const call of generateObjectCalls.slice(0, 2)) {
      expect(call.model).toBe(DUMMY_MODEL);
      for (const value of ["第三人称限知", "争夺灵脉", "市集风波", "林恒", PROSE.split("\n")[0]!.trim()]) {
        expect(call.prompt).toContain(value);
      }
      expect(call.prompt).not.toContain("文风文本。");
    }
    expect(events.map(event => event.phase)).toEqual(["drafting", "review-basic", "review-logic", "review-style", "saving"]);
    expect(ctx.documentStore.listDocuments(NOVEL_ID, true)).toHaveLength(1);
  });

  test("初稿已落盘时审校中断，从同一版本恢复且无需再生成", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    const options = { channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx };
    reviewScript.error = new Error("校验模型超时");
    await expect(writeChapter(options)).rejects.toThrow("校验模型超时");
    const draft = ctx.documentStore.getDocumentByChapter(ctx.chapterNodeId)!;
    expect(readFileSync(draft.filePath, "utf8")).toBe(PROSE.trim());
    expect(ctx.outlineStore.getOutlineNode(ctx.chapterNodeId)?.node.status).not.toBe("completed");
    reviewScript = {};
    const { documentId } = await writeChapter(options);
    expect(documentId).toBe(draft.id);
    expect(generateTextCalls).toHaveLength(1);
    expect(ctx.outlineStore.getOutlineNode(ctx.chapterNodeId)?.node.status).toBe("completed");
  });

  test("重生成中断保留前一当前版，续跑完成后仍能读取旧正文", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    const oldPath = join(ctx.outputDir, "旧正文.md");
    await Bun.write(oldPath, "旧正文");
    const existing = ctx.documentStore.saveChapterDocument(NOVEL_ID, ctx.chapterNodeId, oldPath, 3);
    const options = { channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx };
    reviewScript.error = new Error("审校中断");
    await expect(writeChapter(options)).rejects.toThrow("审校中断");
    expect(ctx.documentStore.getDocumentByChapter(ctx.chapterNodeId)?.id).toBe(existing.id);
    expect(ctx.documentStore.listDocuments(NOVEL_ID, true)).toHaveLength(2);
    reviewScript = {};
    const { documentId } = await writeChapter(options);
    expect(documentId).not.toBe(existing.id);
    expect(ctx.documentStore.getDocumentByChapter(ctx.chapterNodeId)?.id).toBe(documentId);
    expect(readFileSync(oldPath, "utf8")).toBe("旧正文");
    expect(generateTextCalls).toHaveLength(1);
  });

  test("后续轮次改动触及已通过项：触发复验并暴露复发", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    const options = { channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx };
    // 第 1 段含错称谓（问题 A）；第 2 段含人数矛盾（问题 B）。两问题分属不同段。
    generateTextResult = "老张误称他为师叔。\n\n四人进门。一人离开。\n\n三人落座。";
    const wrong = { paragraph: 1, quote: "师叔" };
    reviewScript = {
      basic: [{ kind: "text", description: "错称谓", guidance: "改成师傅", acceptance: "称谓为师傅",
        evidence: [wrong], references: [], repairType: "edit", targets: [{ ...wrong, operation: "replace" }] }],
      logic: [{ kind: "contradiction", description: "人数矛盾", guidance: "核对人数", acceptance: "人数前后可解释",
        evidence: [{ paragraph: 2, quote: "四人进门" }, { paragraph: 3, quote: "三人落座" }],
        references: [], repairType: "edit", targets: [{ paragraph: 3, quote: "三人落座", operation: "replace" }] }],
    };
    // 第一轮：A 正常改好并通过；B 改好但验收未通过（有剩余次数）→ 第二轮继续修
    repairScript = [
      ({ issue }) => ({ proposal: "patched", reason: "更正称谓", edits: [{ targetId: issue.targets[0]!.targetId, text: "师傅" }] }),
      ({ issue }) => ({ proposal: "patched", reason: "补一句解释", edits: [{ targetId: issue.targets[0]!.targetId, text: "三人落座，无人离开" }] }),
      // 第二轮修 B 时把称谓又写坏了（重新出现「师叔」）：A 已通过但被本轮改动触及
      ({ issue }) => ({ proposal: "patched", reason: "又写出旧称", edits: [{ targetId: issue.targets[0]!.targetId, text: "三人落座，称他师叔" }] }),
      // 复验推翻 A 后进入第三轮：作者式的「鉴伪」无法成立（第 1 段已改回师傅），
      // 说明无法自动修复，转入人工处理
      () => ({ proposal: "dismiss", reason: "第 1 段已改回师傅，正文另有他处出现旧称", edits: [] }),
    ];
    verificationScript = [true, false, true, false, true];
    const { documentId } = await writeChapter(options);
    const review = new ChapterReviewStore(ctx.db);
    const [run] = review.latestForNovel(NOVEL_ID);
    const issues = review.issues(run!.id);
    const text = readFileSync(ctx.documentStore.getDocument(documentId)!.filePath, "utf8");
    // A 的原句在第 2 轮补丁里被重新写坏：曾被判「已修复」的项必须被复验（不能停在 fixed）
    expect(text).toContain("师叔");
    const reappeared = issues.find(issue => issue.description === "错称谓")!;
    // 复验记录出现更高的复核轮次且结论为未通过（不是停留在首轮 fixed）
    const rechecks = reappeared.history.filter(attempt => attempt.outcome === "verificationFailed");
    expect(rechecks.length).toBeGreaterThan(0);
    expect(rechecks[0]!.recheck).toBeTrue();
    expect(Math.max(...rechecks.map(attempt => attempt.verifiedRound ?? 0))).toBeGreaterThan(1);
    // 复验追加记录：首轮「已通过」的原记录与理由、引文保持原样（不被后续结论覆盖）
    expect(reappeared.history[0]).toMatchObject({
      round: 1, proposal: "patched", outcome: "fixed", verifiedRound: 1,
    });
    expect(reappeared.history[0]!.changes).not.toHaveLength(0);
    expect(reappeared.history.filter(attempt => attempt.round === 1)).toHaveLength(1);
  });

  test("每轮保存整版，超限问题随人工提交或放弃保留各版独立状态", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    const options = { channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx };
    generateTextResult = "老张误称他为师叔。\n\n四人进门。一人离开。\n\n三人落座。";
    ctx.foreshadowStore.addForeshadow(NOVEL_ID, {
      surfaceAction: "握住钥匙", hiddenTruth: "钥匙打开暗门", attentionLevel: 3,
      recoveryStatus: "recovered", appearChapterId: ctx.chapterNodeId, recoverChapterIds: [ctx.chapterNodeId],
    });
    const wrong = { paragraph: 1, quote: "师叔" };
    reviewScript = {
      basic: [{ kind: "text", description: "错称谓", guidance: "改成师傅", acceptance: "称谓为师傅",
        evidence: [wrong], references: [], repairType: "edit", targets: [{ ...wrong, operation: "replace" }] }],
      logic: [
        { kind: "contradiction", description: "人数矛盾", guidance: "核对人数", acceptance: "人数前后可解释",
          evidence: [{ paragraph: 2, quote: "四人进门" }, { paragraph: 3, quote: "三人落座" }],
          references: [], repairType: "edit", targets: [] },
        { kind: "foreshadow-missing", description: "伏笔未回收", guidance: "揭示钥匙用途", acceptance: "钥匙打开暗门",
          evidence: [], references: [{ key: "foreshadows", quote: "钥匙打开暗门" }], repairType: "insert",
          targets: [] },
      ],
    };
    // 第一轮：A 改好、B 鉴伪为不成立；C 三次定位都失败（执行重试不耗业务尝试，达上限转人工）
    repairScript = [
      ({ issue }) => ({ proposal: "patched", reason: "更正称谓", edits: [{ targetId: issue.targets[0]!.targetId, text: "师傅" }] }),
      () => ({ proposal: "dismiss", reason: "一人离开。", edits: [] }),
      ...Array.from({ length: 6 }, () => () => ({ proposal: "unresolved", reason: "未找到适当插入位置", edits: [] })),
    ];
    // 首次验收（A）中断，恢复后继续验收
    verificationScript = [new Error("验收中断"), true, true];
    await expect(writeChapter(options)).rejects.toThrow("验收中断");
    const review = new ChapterReviewStore(ctx.db);
    const pending = review.active(ctx.chapterNodeId)!;
    expect(pending.stage).toBe("verify");
    // 中断时 A/B 均已提交（待验收或鉴伪待验收），C 定位失败不计业务尝试、保持 pending
    expect(review.issues(pending.id).map(issue => issue.status)).toEqual(["awaitingVerification", "awaitingVerification", "pending"]);
    expect(ctx.documentStore.listDocuments(NOVEL_ID, true)).toHaveLength(1);
    const { documentId } = await writeChapter(options);
    const versions = ctx.documentStore.listDocuments(NOVEL_ID, true);
    // 每完成一次阶段 4 结算一版（含定位失败后返回修复的轮次）
    expect(versions.length).toBeGreaterThanOrEqual(2);
    expect(versions.map(version => version.revision)).toEqual(versions.map((_, index) => index + 1));
    expect(versions.filter(version => version.isCurrent).map(version => version.id)).toEqual([documentId]);
    // 连续三次定位失败只在执行重试层计数：业务尝试仍为 0，转人工并保留真实原因
    expect(review.issues(pending.id).map(issue => [issue.status, issue.attempts])).toEqual([
      ["fixed", 1], ["dismissed", 1], ["closed", 0],
    ]);
    expect(review.issues(pending.id)[2]?.reason).toContain("无法定位");
    // 原初稿保留可回溯，最终稿是修好的正文
    expect(readFileSync(versions[0]!.filePath, "utf8")).toContain("师叔");
    expect(readFileSync(versions.at(-1)!.filePath, "utf8")).toContain("师傅");
    expect(generateObjectCalls.map(call => call.schemaName)).toEqual(["chapter_basic_review", "chapter_logic_review"]);

    // 关闭项随该轮结算版本进入版本问题快照（过程卡「待人工处理」据此展示）
    const closed = review.documentIssues(documentId)[0];
    expect(closed).toMatchObject({ status: "closed" });
    expect(closed?.closedRevision).toBe(versions.at(-1)!.revision);

    const identity = { novelId: NOVEL_ID, baseId: documentId, sessionId: crypto.randomUUID() };
    const staged = ctx.documentStore.editRevision({ ...identity, action: "stage", text: "作者暂存。" }, ctx.outputDir)!;
    expect(staged.revision).toBe(versions.at(-1)!.revision + 1);
    ctx.documentStore.editRevision({ ...identity, action: "discard" }, ctx.outputDir);
    expect(ctx.documentStore.getDocument(staged.id)).toBeUndefined();
    expect(ctx.documentStore.getDocumentByChapter(ctx.chapterNodeId)?.id).toBe(documentId);

    const next = { ...identity, sessionId: crypto.randomUUID() };
    const committed = ctx.documentStore.editRevision({ ...next, action: "stage", text: "钥匙打开暗门。" }, ctx.outputDir)!;
    expect(committed.revision).toBe(6);
    ctx.documentStore.editRevision({ ...next, action: "commit", revisionId: committed.id, fixedIds: [closed!.id] }, ctx.outputDir);
    expect(ctx.documentStore.getDocumentByChapter(ctx.chapterNodeId)?.id).toBe(committed.id);
    expect(review.documentIssues(committed.id)[0]?.status).toBe("fixed");
    expect(review.documentIssues(documentId)[0]?.status).toBe("closed");
    ctx.documentStore.readHistory({ novelId: NOVEL_ID, chapterId: ctx.chapterNodeId,
      documentId, expectedCurrent: committed.id }, ctx.outputDir);
    expect(ctx.documentStore.getDocumentByChapter(ctx.chapterNodeId)?.id).toBe(documentId);
    expect(review.documentIssues(documentId)[0]?.status).toBe("closed");
  });

  test("验收阶段工作稿已被移走：回退最近完整版本继续结算，不再反复失败锁章", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    const options = { channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx };
    const wrong = { paragraph: 1, quote: "灵脉" };
    reviewScript = {
      basic: [{ kind: "text", description: "错写", guidance: "改写", acceptance: "改妥",
        evidence: [wrong], references: [], repairType: "edit", targets: [{ ...wrong, operation: "replace" }] }],
    };
    repairScript = [replaceFirstTarget("灵脉之力"), replaceFirstTarget("灵脉之力")];
    // 第一次在验收阶段中断，留下工作稿检查点
    verificationScript = [new Error("验收中断")];
    await expect(writeChapter(options)).rejects.toThrow("验收中断");
    const review = new ChapterReviewStore(ctx.db);
    const withWork = review.active(ctx.chapterNodeId)!;
    expect(withWork.stage).toBe("verify");
    expect(withWork.workPath).toBeDefined();
    // 模拟检查点被外部移走：后续恢复不再因文件不可读而反复失败
    rmSync(withWork.workPath!, { force: true });
    const channel = new FakeChannel([]);
    const { documentId } = await writeChapter({ ...options, channel });
    // 回退到最近完整版本继续结算并完成：任务收尾、正文可读、章卡解锁
    expect(review.active(ctx.chapterNodeId)).toBeUndefined();
    expect(ctx.documentStore.getDocumentByChapter(ctx.chapterNodeId)?.id).toBe(documentId);
    expect(channel.notifies.some(n => n.includes("校审工作稿已不可读"))).toBeTrue();
    expect(ctx.outlineStore.getOutlineNode(ctx.chapterNodeId)?.node.status).toBe("completed");
    const [issue] = review.issues(withWork.id);
    expect(issue).toMatchObject({ status: "fixed", attempts: 1 });
    expect(issue!.history).toHaveLength(1);
    expect(readFileSync(ctx.documentStore.getDocument(documentId)!.filePath, "utf8")).toContain("灵脉之力断绝");
  });

  test("修复阶段工作稿丢失后重做位置偏移的补丁并解锁章节", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    generateTextResult = "错名甲与错名乙";
    reviewScript = { basic: ["错名甲", "错名乙"].map(quote => ({ kind: "text", description: quote,
      guidance: "改名", acceptance: "正名", evidence: [{ paragraph: 1, quote }], references: [], repairType: "edit",
      targets: [{ paragraph: 1, quote, operation: "replace" }],
    })) };
    repairScript = [replaceFirstTarget("甲的正确姓名"), () => { throw new Error("第二项修复中断"); },
      replaceFirstTarget("甲的正确姓名"), replaceFirstTarget("乙的正确姓名")];
    const options = { channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx };
    await expect(writeChapter(options)).rejects.toThrow("第二项修复中断");
    const review = new ChapterReviewStore(ctx.db);
    const run = review.active(ctx.chapterNodeId)!;
    expect(run.stage).toBe("repair");
    rmSync(run.workPath!);
    const { documentId } = await writeChapter(options);
    expect(readFileSync(ctx.documentStore.getDocument(documentId)!.filePath, "utf8")).toBe("甲的正确姓名与乙的正确姓名");
    expect(review.issues(run.id).map(({ status, attempts }) => [status, attempts])).toEqual([["fixed", 1], ["fixed", 1]]);
    expect(review.active(ctx.chapterNodeId)).toBeUndefined();
  });

  test("验收中断后丢失旧格式工作稿时，已通过的未提交修改也重新修复", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    generateTextResult = "他是师叔。\n\n钥匙是红色。";
    reviewScript = { basic: ["师叔", "红色"].map((quote, index) => ({ kind: "text", description: quote,
      guidance: "改写", acceptance: "改妥", evidence: [{ paragraph: index + 1, quote }], references: [], repairType: "edit",
      targets: [{ paragraph: index + 1, quote, operation: "replace" }],
    })) };
    repairScript = [replaceFirstTarget("师傅"), replaceFirstTarget("金色"), replaceFirstTarget("师傅"), replaceFirstTarget("金色")];
    verificationScript = [true, new Error("第二项验收中断")];
    const options = { channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx };
    await expect(writeChapter(options)).rejects.toThrow("第二项验收中断");
    const review = new ChapterReviewStore(ctx.db);
    const run = review.active(ctx.chapterNodeId)!;
    expect(review.issues(run.id).map(issue => issue.status)).toEqual(["fixed", "awaitingVerification"]);
    ctx.db.query("UPDATE chapter_review_runs SET state = json_remove(state, '$.checkpoint') WHERE id = ?").run(run.id);
    rmSync(run.workPath!);
    const { documentId } = await writeChapter(options);
    expect(readFileSync(ctx.documentStore.getDocument(documentId)!.filePath, "utf8")).toBe("他是师傅。\n\n钥匙是金色。");
    expect(review.issues(run.id).map(({ status, attempts, history }) => [status, attempts, history.length]))
      .toEqual([["fixed", 1, 1], ["fixed", 1, 1]]);
  });

  test("恢复旧任务的已提交版本时，目标段其他位置的相同字词不能证明改文已落盘", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    generateTextResult = "灯是红色。钥匙是蓝色。\n\n错名乙开门。\n\n错名丙关窗。";
    reviewScript = { basic: ["蓝色", "错名乙", "错名丙"].map((quote, index) => ({ kind: "text", description: quote,
      guidance: "改写", acceptance: "改妥", evidence: [{ paragraph: index + 1, quote }], references: [], repairType: "edit",
      targets: [{ paragraph: index + 1, quote, operation: "replace" }],
    })) };
    repairScript = [unresolved, replaceFirstTarget("乙的正确姓名"), unresolved, replaceFirstTarget("红色"),
      replaceFirstTarget("丙的正确姓名"), replaceFirstTarget("红色"), replaceFirstTarget("丙的正确姓名")];
    verificationScript = [
      { passed: true, quotes: [{ paragraph: 2, quote: "乙的正确姓名开门" }] },
      { passed: true, quotes: [{ paragraph: 1, quote: "钥匙是红色" }] },
      new Error("第三项验收中断"),
    ];
    const options = { channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx };
    await expect(writeChapter(options)).rejects.toThrow("第三项验收中断");
    const review = new ChapterReviewStore(ctx.db);
    const run = review.active(ctx.chapterNodeId)!;
    expect(run.round).toBe(1);
    expect(run.documentId).not.toBe(run.initialId);
    ctx.db.query("UPDATE chapter_review_runs SET state = json_remove(state, '$.checkpoint') WHERE id = ?").run(run.id);
    for (const issue of review.issues(run.id)) {
      const history = issue.history.map(({ citations: _citations, changedParagraphIds: _positions, verifiedStep: _step, ...attempt }) => attempt);
      review.saveIssue({ ...issue, executionAttempts: undefined, history });
    }
    const prior = review.issues(run.id)[1]!;
    rmSync(run.workPath!);
    const { documentId } = await writeChapter(options);
    expect(readFileSync(ctx.documentStore.getDocument(documentId)!.filePath, "utf8"))
      .toBe("灯是红色。钥匙是红色。\n\n乙的正确姓名开门。\n\n丙的正确姓名关窗。");
    const issues = review.issues(run.id);
    expect(issues.map(({ status, attempts }) => [status, attempts])).toEqual([["fixed", 1], ["fixed", 1], ["fixed", 1]]);
    expect(issues[1]!.history).toEqual(prior.history);
  });

  test("最后一次定位失败已落库时，中断恢复不再调用修复模型", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    process.env.NOVEL_CHAPTER_REPAIR_ATTEMPTS = "1";
    const wrong = { paragraph: 1, quote: "灵脉" };
    reviewScript = { basic: [{ kind: "text", description: "错写", guidance: "改写", acceptance: "改妥",
      evidence: [wrong], references: [], repairType: "edit", targets: [{ ...wrong, operation: "replace" }],
    }] };
    repairScript = [unresolved, unresolved];
    interruptAfterRepair = true;
    const options = { channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx };
    await expect(writeChapter(options)).rejects.toThrow("修复检查点后中断");
    interruptAfterRepair = false;
    const { documentId } = await writeChapter(options);
    const [run] = new ChapterReviewStore(ctx.db).latestForNovel(NOVEL_ID);
    expect(run!.issues[0]).toMatchObject({ attempts: 0, status: "closed", reason: expect.stringContaining("1 次") });
    expect(run!.issues[0]!.history).toHaveLength(1);
    expect(patchCalls).toHaveLength(1);
    expect(readFileSync(ctx.documentStore.getDocument(documentId)!.filePath, "utf8")).toBe(PROSE.trim());
  });

  test("修复模型在提交前中断时也受执行重试上限约束", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    process.env.NOVEL_CHAPTER_REPAIR_ATTEMPTS = "1";
    const wrong = { paragraph: 1, quote: "灵脉" };
    reviewScript = { basic: [{ kind: "text", description: "错写", guidance: "改写", acceptance: "改妥",
      evidence: [wrong], references: [], repairType: "edit", targets: [{ ...wrong, operation: "replace" }],
    }] };
    repairScript = [() => { throw new Error("尚未提交即中断"); }];
    const options = { channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx };
    await expect(writeChapter(options)).rejects.toThrow("尚未提交即中断");
    await writeChapter(options);
    const [run] = new ChapterReviewStore(ctx.db).latestForNovel(NOVEL_ID);
    expect(run!.issues[0]).toMatchObject({ attempts: 0, status: "closed", history: [] });
    expect(patchCalls).toHaveLength(1);
  });

  test("同一业务轮的定位重试改动后，以通过时的段落证据复验重复短引", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    generateTextResult = "他腰间挂着旧钥匙。\n\n柜中仍有红钥匙，倒出两把。\n\n柜中只有一把钥匙。\n\n她回想柜中仍有红钥匙。";
    const oldKey = { paragraph: 1, quote: "挂着旧钥匙" };
    const count = { paragraph: 2, quote: "红钥匙，倒出两把" };
    reviewScript = {
      basic: [{ kind: "setting", description: "红钥匙所在位置", guidance: "去掉腰间钥匙", acceptance: "红钥匙在柜中",
        evidence: [oldKey], references: [], repairType: "edit", targets: [{ ...oldKey, operation: "replace" }] }],
      logic: [{ kind: "contradiction", description: "钥匙数量矛盾", guidance: "统一数量", acceptance: "数量一致",
        evidence: [count, { paragraph: 3, quote: "柜中只有一把钥匙" }], references: [], repairType: "edit",
        targets: [{ ...count, operation: "replace" }] }],
    };
    repairScript = [replaceFirstTarget("挂着空绳"), unresolved, replaceFirstTarget("蓝钥匙，倒出一把"),
      () => ({ proposal: "dismiss", reason: "无法自动修复", edits: [] })];
    verificationScript = [
      { passed: true, quotes: [{ paragraph: 2, quote: "柜中仍有红钥匙" }] },
      { passed: true, quotes: [{ paragraph: 2, quote: "柜中仍有蓝钥匙" }] },
      { passed: false, quotes: [{ paragraph: 2, quote: "柜中仍有蓝钥匙" }] },
      { passed: false, quotes: [{ paragraph: 2, quote: "柜中仍有蓝钥匙" }] },
    ];
    process.env.NOVEL_CHAPTER_REPAIR_ATTEMPTS = "2";
    await writeChapter({ channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx });
    const [run] = new ChapterReviewStore(ctx.db).latestForNovel(NOVEL_ID);
    const issue = run!.issues[0]!;
    expect(issue.status).toBe("closed");
    expect(issue.history).toMatchObject([
      { round: 1, outcome: "fixed", quotes: ["柜中仍有红钥匙"] },
      { round: 1, outcome: "verificationFailed", recheck: true, quotes: ["柜中仍有蓝钥匙"] },
      { outcome: "verificationFailed", proposal: "dismiss" },
    ]);
  });

  test("验收不能用跨段重复的无定位引文宣告通过", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    generateTextResult = "甲持有旧剑。\n\n旧剑不在甲手上。";
    const wrong = { paragraph: 2, quote: "不在" };
    reviewScript = { basic: [{ kind: "text", description: "旧剑位置错误", guidance: "改写", acceptance: "归甲",
      evidence: [wrong], references: [], repairType: "edit", targets: [{ ...wrong, operation: "replace" }],
    }] };
    repairScript = [replaceFirstTarget("仍在")];
    verificationScript = [{ passed: true, quotes: ["旧剑"] }];
    const options = { channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx };
    await expect(writeChapter(options)).rejects.toThrow("请引用当前稿件");
    const review = new ChapterReviewStore(ctx.db);
    const run = review.active(ctx.chapterNodeId)!;
    expect(review.issues(run.id)[0]?.status).toBe("awaitingVerification");
    verificationScript = [{ passed: true, quotes: [{ paragraph: 2, quote: "旧剑仍在甲手上" }] }];
    await writeChapter(options);
    expect(review.issues(run.id)[0]?.status).toBe("fixed");
  });

  test("放弃校审：任务置不活动解锁章卡，已落盘版本与问题清单保留", async () => {
    const ctx = await setupDb();
    cleanupAll.push(ctx.cleanup);
    reviewScript.error = new Error("校验模型超时");
    await expect(writeChapter({
      channel: new FakeChannel([]), novelId: NOVEL_ID, model: DUMMY_MODEL, ...ctx,
    })).rejects.toThrow("校验模型超时");
    const review = new ChapterReviewStore(ctx.db);
    const run = review.active(ctx.chapterNodeId)!;
    const draft = ctx.documentStore.getDocument(run.initialId)!;

    ctx.db.transaction(() => review.abandon(ctx.chapterNodeId, run.id)).immediate();
    // 任务不再活动：章卡按历史查看，编辑 / 重试入口解锁
    expect(review.active(ctx.chapterNodeId)).toBeUndefined();
    expect(ctx.documentStore.getDocumentByChapter(ctx.chapterNodeId)?.id).toBe(draft.id);
    expect(review.latestForNovel(NOVEL_ID).map(item => item.id)).toEqual([run.id]);
    // 放弃后编辑保存不再被校审写锁拒绝
    const saved = ctx.documentStore.updateDocumentContent(NOVEL_ID, draft.id, "作者接手改写。", ctx.outputDir);
    expect(ctx.documentStore.getDocumentByChapter(ctx.chapterNodeId)?.id).toBe(saved.id);
  });

});
