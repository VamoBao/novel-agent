import { afterAll, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type { PlotDirection } from "@novel/shared";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase } from "../state/db";
import { DocumentStore } from "../state/document-store";
import { ForeshadowStore } from "../state/foreshadow-store";
import { LocationStore } from "../state/location-store";
import { OutlineStore } from "../state/outline-store";
import { NovelStore } from "../state/novel-store";
import { WorldviewStore } from "../state/worldview-store";
import { CharacterStore } from "../state/character-store";
import { PlotDirectionStore } from "../state/plot-direction-store";
import { WorkflowInstanceStore } from "../state/workflow-instance-store";

/**
 * T6 入口复验：真实 CLI（管道 stdin）与 headless 协议进程各跑一次
 * 「剧情走向手动填写 → 直接提交」。两者都从已提交到冲突的 create 根恢复，
 * 断言书库只保留同一条根恢复入口、正式记录恰好一行；后续大纲规模提问用
 * 输入结束（EOF）主动取消，避免触发真实模型。
 */

const NOVEL_ID = "eeeeeeee-1111-7111-8111-222233334444";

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
  for (const dir of tempDirs.splice(0)) {
    try {
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows 句柄延迟释放：不阻塞测试
    }
  }
});

async function tempPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "plot-entry-"));
  tempDirs.push(dir);
  return join(dir, "test.db");
}

/** 建一本已提交到冲突的书，按需停在剧情初选或表单。 */
function seedPlotStage(db: Database, mode: "manual" | "generate" | null = "manual"): string {
  const novelStore = new NovelStore(db);
  novelStore.createNovel({
    id: NOVEL_ID,
    name: "走向入口测试",
    genre: "悬疑",
    audience: ["情感向悬疑读者"],
  });
  novelStore.updateNovel(NOVEL_ID, { coreConflict });
  new WorldviewStore(db).saveWorldview(NOVEL_ID, worldview);
  const character = new CharacterStore(db).addCharacter(NOVEL_ID, {
    basicInfo: { name: "林恒" },
    core: { desire: "查明父亲失踪真相", fear: "辜负父亲", narrativeRole: "主角" },
    background: "渡口长大的女儿",
    creationPurpose: "承载主线",
    endingDirection: "接过船桨",
  }).character;

  const instances = new WorkflowInstanceStore(db);
  const root = instances.createRoot({ kind: "create", novelId: NOVEL_ID });
  const token = instances.acquireRoot(root.id);
  instances.update(token, {
    stage: "plot_direction",
    result: {
      name: { novelName: "走向入口测试" },
      type: "悬疑",
      pov: "第三人称限知",
      audience: ["情感向悬疑读者"],
      worldview,
      character: [character],
      conflict: coreConflict,
    },
  });
  const child = instances.findOrCreateChild({
    parent: instances.require(root.id),
    parentStage: "plot_direction",
    callKey: "plot-direction",
    kind: "plot-direction",
  });
  if (mode) instances.update({ id: child.id, token: token.token }, { result: { mode } });
  instances.releaseRoot(root.id, token.token);
  return root.id;
}

function assertPersisted(
  db: Database,
  rootId: string,
  expected: PlotDirection = direction,
): void {
  const plotDirectionStore = new PlotDirectionStore(db);
  expect(plotDirectionStore.get(NOVEL_ID)?.direction).toEqual(expected);
  expect(
    db.query("SELECT count(*) AS count FROM plot_directions WHERE novel_id = ?")
      .get(NOVEL_ID),
  ).toEqual({ count: 1 });

  const instances = new WorkflowInstanceStore(db);
  const root = instances.require(rootId);
  expect(root.status).not.toBe("complete");
  expect(root.reason).toBeNull();
  expect(root.ownerToken).toBeNull();
  const pending = instances.listPendingRoots(NOVEL_ID);
  expect(pending).toHaveLength(1);
  expect(pending[0]!.id).toBe(rootId);
  expect(instances.listChildren(rootId).filter((child) => child.kind === "plot-direction")).toHaveLength(1);
}

/** 按行读取 headless stdout，收集全部协议消息供断言 */
function messageReader(stream: ReadableStream<Uint8Array>) {
  const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  const messages: Array<Record<string, unknown>> = [];
  const nextMessage = async (): Promise<Record<string, unknown>> => {
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        const line = buffer.slice(0, newline).trim();
        buffer = buffer.slice(newline + 1);
        if (line.length === 0) continue;
        const parsed = JSON.parse(line) as Record<string, unknown>;
        messages.push(parsed);
        return parsed;
      }
      const chunk = await reader.read();
      if (chunk.done) throw new Error("headless stdout 提前关闭");
      buffer += chunk.value;
    }
  };
  return { nextMessage, messages };
}

function spawnHeadless(dbPath: string, rootId: string, env: Record<string, string> = {}) {
  return Bun.spawn(
    [process.execPath, fileURLToPath(new URL("../headless.ts", import.meta.url)), "resume", rootId],
    {
      env: {
        ...process.env,
        NOVEL_DB_PATH: dbPath,
        NOVEL_OUTPUT_DIR: dirname(dbPath),
        AGENT_MODEL_API_KEY: "test",
        ...env,
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
}

test("CLI 初选跳过，headless 恢复只询问大纲规模", async () => {
  const dbPath = await tempPath();
  const db = openDatabase(dbPath);
  const rootId = seedPlotStage(db, null);
  db.close();
  const cli = Bun.spawn([process.execPath, join(import.meta.dir, "../index.ts"), "resume", rootId], {
    env: { ...process.env, NOVEL_DB_PATH: dbPath, NOVEL_OUTPUT_DIR: dirname(dbPath), AGENT_MODEL_API_KEY: "test" },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  cli.stdin.write("3\n");
  cli.stdin.end();
  const out = await new Response(cli.stdout).text();
  expect(await cli.exited).toBe(0);
  expect(out).toContain("3. 跳过");
  expect(out).toContain("剧情走向已跳过");
  expect(out).toContain("幕数");
  expect(out).not.toContain("剧情走向已确认");

  const proc = spawnHeadless(dbPath, rootId);
  const { nextMessage, messages } = messageReader(proc.stdout);
  try {
    let frame = await nextMessage();
    while (frame.type !== "request") frame = await nextMessage();
    expect(frame.ask).toMatchObject({ type: "int" });
    expect(messages).toContainEqual({ type: "notify", text: "剧情走向已跳过" });
    expect(messages.some(message => JSON.stringify(message).includes('"kind":"plot-direction"'))).toBe(false);
    proc.stdin.end();
    expect(await proc.exited).toBe(0);
  } finally { proc.kill(); }
  const reopened = openDatabase(dbPath);
  try {
    expect(new PlotDirectionStore(reopened).get(NOVEL_ID)).toBeNull();
    expect(new WorkflowInstanceStore(reopened).require(rootId).result).toMatchObject({
      plot_direction: { novelId: NOVEL_ID, skipped: true },
    });
  } finally { reopened.close(); }
}, 20000);

test("headless 跳过后生成并按反馈修改大纲，两次模型请求均省略剧情走向", async () => {
  const dbPath = await tempPath();
  const db = openDatabase(dbPath);
  const rootId = seedPlotStage(db, null);
  db.close();
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      requests.push(await request.text());
      const proposal = {
        title: "走向入口测试", logline: "女儿调查父亲的下落", theme: "告别",
        parts: [{ name: "渡口", summary: "调查", acts: [1, 2, 3].map(i => ({
          name: "雾港" + i, summary: "寻找线索", keyPlotPoints: ["追查"],
        })) }],
        newCharacters: [], newForeshadows: [], newLocations: [],
      };
      return Response.json({
        id: "chatcmpl-test", object: "chat.completion", created: 1, model: "plot-test-model",
        choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [{
          id: "call_" + requests.length, type: "function",
          function: { name: "save_outline", arguments: JSON.stringify(proposal) },
        }] }, finish_reason: "tool_calls" }],
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
      });
    },
  });
  const proc = spawnHeadless(dbPath, rootId, {
    AGENT_MODEL_NAME: "plot-test-model", AGENT_MODEL_PROVIDER: "openai",
    AGENT_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`,
  });
  const { nextMessage, messages } = messageReader(proc.stdout);
  try {
    const answers = ["跳过", 3, 1, false, "调整调查顺序", true];
    for (;;) {
      const frame = await nextMessage();
      if (frame.type === "run_finished") break;
      if (frame.type === "error") throw new Error(String(frame.message));
      if (frame.type !== "request") continue;
      if (answers[0] === "跳过") {
        expect(frame.ask).toMatchObject({ type: "select", options: ["手动填写", "根据描述生成", "跳过"] });
      }
      expect(answers.length).toBeGreaterThan(0);
      proc.stdin.write(JSON.stringify({ type: "response", id: frame.id, answer: answers.shift() }) + "\n");
    }
    expect(answers).toHaveLength(0);
    expect(await proc.exited).toBe(0);
    expect(messages).toContainEqual({ type: "notify", text: "剧情走向已跳过" });
    expect(requests).toHaveLength(2);
    for (const request of requests) {
      expect(request).not.toMatch(/plotDirection|剧情走向|绝对不能出现|已跳过/);
      expect(request).toContain(coreConflict.origin);
      expect(request).toContain("林恒");
    }
    expect(requests[1]).toContain("调整调查顺序");
    const reopened = openDatabase(dbPath);
    try {
      const plots = new PlotDirectionStore(reopened);
      expect(plots.get(NOVEL_ID)).toBeNull();
      expect(plots.source(NOVEL_ID, 1)).toEqual({ origin: "none", plotVersion: null });
    } finally { reopened.close(); }
  } finally {
    proc.kill();
    server.stop(true);
  }
}, 20000);

test("CLI 手填直接提交：真实进程经管道 stdin 完成剧情走向并入库", async () => {
  const dbPath = await tempPath();
  const db = openDatabase(dbPath);
  const rootId = seedPlotStage(db);
  db.close();

  const script = [
    "1", // 编辑起始
    direction.opening,
    "7", // 切换填写方式
    "2", // 根据描述生成
    "n", // 取消丢弃，继续编辑同一份表单
    "2", // 编辑整体走向
    direction.trajectory,
    "3", // 编辑结局
    direction.ending,
    "4", // 管理关键帧
    "2", // 编辑关键帧
    "1", // 第 1 帧
    direction.keyFrames[0]!,
    "1", // 添加关键帧
    direction.keyFrames[1]!,
    "6", // 返回
    "5", // 管理约束限制
    "1", // 添加约束
    "2", // 绝对不能出现
    direction.constraints[0]!.text,
    "1", "1", "查明真相", // 第二条为必须出现
    "4", "2", // 上移第二条
    "6", // 返回
    "9", // 确认提交
  ];
  const proc = Bun.spawn(
    [process.execPath, fileURLToPath(new URL("../index.ts", import.meta.url)), "resume", rootId],
    {
      env: {
        ...process.env,
        NOVEL_DB_PATH: dbPath,
        NOVEL_OUTPUT_DIR: dirname(dbPath),
        AGENT_MODEL_API_KEY: "test",
      },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  proc.stdin.write(`${script.join("\n")}\n`);
  proc.stdin.end();
  const timeout = Bun.sleep(15000).then(() => "timeout" as const);
  const exit = await Promise.race([proc.exited, timeout]);
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  expect(exit).not.toBe("timeout");
  expect(exit).toBe(0);
  expect(err).toBe("");
  expect(out).toContain("✅ 剧情走向已确认（只读）");
  expect(out).toContain("切换填写方式会丢弃未暂存的修改");
  expect(out).toContain(direction.opening);
  expect(out).not.toContain("❌");

  const reopened = openDatabase(dbPath);
  try {
    assertPersisted(reopened, rootId, {
      ...direction,
      constraints: [{ kind: "must", text: "查明真相" }, ...direction.constraints],
    });
  } finally {
    reopened.close();
  }
}, 20000);

test("headless 协议入口：手填提交后书库只保留同一条根恢复入口", async () => {
  const dbPath = await tempPath();
  const db = openDatabase(dbPath);
  const rootId = seedPlotStage(db);
  db.close();

  const proc = spawnHeadless(dbPath, rootId);
  const { nextMessage, messages } = messageReader(proc.stdout);

  // 剧情表单请求：手填直接提交
  let request = await nextMessage();
  while (!(request.type === "request" && (request.ask as { type?: string }).type === "plot-direction")) {
    request = await nextMessage();
  }
  expect((request.ask as { actions?: string[] }).actions).toContain("submit");
  proc.stdin.write(`${JSON.stringify({
    type: "response",
    id: request.id,
    answer: { action: "submit", form: direction },
  })}\n`);

  // 下一步应进入大纲规模询问；此时结束输入（EOF）主动取消，避免真实模型
  request = await nextMessage();
  while (!(request.type === "request" && (request.ask as { type?: string }).type === "int")) {
    request = await nextMessage();
  }
  proc.stdin.end();
  const timeout = Bun.sleep(15000).then(() => "timeout" as const);
  const exit = await Promise.race([proc.exited, timeout]);
  const err = await new Response(proc.stderr).text();
  expect(exit).not.toBe("timeout");
  expect(exit).toBe(0);
  expect(err).toBe("");
  expect(messages).toContainEqual({
    type: "view",
    view: { kind: "plot-direction", direction },
  });
  expect(messages.some((message) => message.type === "error")).toBe(false);
  const finished = messages.find((message) => message.type === "run_finished");
  expect(finished).toBeUndefined(); // EOF 取消发生在剧情入库后、大纲生成前

  const reopened = openDatabase(dbPath);
  try {
    assertPersisted(reopened, rootId);
  } finally {
    reopened.close();
  }
}, 20000);

test("headless 脚本化生成后改写：模型候选回填，作者改写提交入库", async () => {
  const dbPath = await tempPath();
  const db = openDatabase(dbPath);
  const rootId = seedPlotStage(db, "generate");
  db.close();

  let modelRequests = 0;
  let requestBody: Record<string, unknown> | undefined;
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      requestBody = await request.json() as Record<string, unknown>;
      modelRequests += 1;
      return Response.json({
        id: "chatcmpl-plot",
        object: "chat.completion",
        created: 1,
        model: "plot-test-model",
        choices: [
          {
            index: 0,
            message: { role: "assistant", content: JSON.stringify(direction) },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
      });
    },
  });

  const modified = {
    ...structuredClone(direction),
    ending: "女儿把船桨交给学徒，离开渡口。",
  };
  try {
    const proc = spawnHeadless(dbPath, rootId, {
      AGENT_MODEL_PROVIDER: "openai",
      AGENT_MODEL_NAME: "plot-test-model",
      AGENT_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1`,
      AGENT_MODEL_API_KEY: "test",
    });
    const { nextMessage, messages } = messageReader(proc.stdout);

    // 表单请求：按描述生成
    let request = await nextMessage();
    while (!(request.type === "request" && (request.ask as { type?: string }).type === "plot-direction")) {
      request = await nextMessage();
    }
    expect((request.ask as { actions?: string[] }).actions).toContain("generate");
    const description = "女儿在渡船停航前查明父亲救人的真相，最后接过船桨。";
    proc.stdin.write(`${JSON.stringify({
      type: "response",
      id: request.id,
      answer: { action: "generate", description, form: { opening: "", trajectory: "", ending: "", keyFrames: [""], constraints: [] } },
    })}\n`);

    // 模型候选回填后，作者改写结局再提交
    request = await nextMessage();
    while (!(request.type === "request" && (request.ask as { type?: string }).type === "plot-direction")) {
      request = await nextMessage();
    }
    expect((request.ask as { form?: unknown }).form).toEqual(direction);
    proc.stdin.write(`${JSON.stringify({
      type: "response",
      id: request.id,
      answer: { action: "submit", form: modified },
    })}\n`);

    request = await nextMessage();
    while (!(request.type === "request" && (request.ask as { type?: string }).type === "int")) {
      request = await nextMessage();
    }
    proc.stdin.end();
    const timeout = Bun.sleep(15000).then(() => "timeout" as const);
    const exit = await Promise.race([proc.exited, timeout]);
    const err = await new Response(proc.stderr).text();
    expect(exit).not.toBe("timeout");
    expect(exit).toBe(0);
    // 真实 SDK 会向 stderr 打 generateObject 弃用警告；只断言没有协议级致命错误
    expect(err).not.toContain("NOVEL_AGENT_FATAL");

    // 生成请求含作者描述与同书四类设定
    expect(modelRequests).toBe(1);
    expect(requestBody).toBeDefined();
    const bodyText = JSON.stringify(requestBody);
    expect(bodyText).toContain(description);
    expect(bodyText).toContain("悬疑");
    expect(bodyText).toContain("情感向悬疑读者");
    expect(bodyText).toContain(coreConflict.origin);
    expect(bodyText).toContain(worldview.background.geography);
    // 作者最终改写值入库，而不是候选原值
    expect(messages).toContainEqual({
      type: "view",
      view: { kind: "plot-direction", direction: modified },
    });

    const reopened = openDatabase(dbPath);
    try {
      assertPersisted(reopened, rootId, modified);
    } finally {
      reopened.close();
    }
  } finally {
    server.stop(true);
  }
}, 30000);

test.each(["propose", "save_tree", "locations", "foreshadows", "final", "stale_feedback"] as const)(
  "重生成真实入口：%s 边界保护原大纲和正文", async stage => {
    const path = await tempPath();
    let db = openDatabase(path);
    const create = seedPlotStage(db);
    const characterId = new CharacterStore(db).listCharacters(NOVEL_ID)[0]!.id;
    const instances = new WorkflowInstanceStore(db);
    instances.complete(instances.acquireRoot(create));
    const plots = new PlotDirectionStore(db);
    plots.saveOnce(NOVEL_ID, direction);
    const outlines = new OutlineStore(db);
    const parts = [{ name: "渡口", summary: "调查", acts: [1, 2, 3].map(i => ({
      name: "雾港" + i, summary: "寻找线索", keyPlotPoints: ["追查"],
    })) }];
    const old = outlines.saveOutlineTree(NOVEL_ID, parts);
    plots.bind(NOVEL_ID, 1, { origin: "generated", plotVersion: 1 });
    const [chapter] = outlines.saveChapters(NOVEL_ID, old[1]!.id, [{ name: "首航", summary: "旧章" }]);
    const file = join(dirname(path), "old.md");
    await Bun.write(file, "归档正文");
    const doc = new DocumentStore(db).saveChapterDocument(NOVEL_ID, chapter!.id, file, 4);
    const changed = { ...direction, ending: "学徒接手渡船，女儿离开。" };
    plots.append({ novelId: NOVEL_ID, expectedOutlineVersion: 1, baseVersion: 1, direction: changed, acknowledged: true });
    db.exec(`CREATE TRIGGER interrupt_plot BEFORE UPDATE ON workflow_instances
      WHEN NEW.kind='${stage === "final" ? "regen-outline" : "outline"}'
      AND json_extract(NEW.result,'$.${stage}') IS NOT NULL
      AND json_extract(OLD.result,'$.${stage}') IS NULL
      BEGIN SELECT RAISE(ABORT,'模拟交付中断'); END`);
    db.close();
    const requests: string[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1", port: 0,
      async fetch(request) {
        requests.push(await request.text());
        if (stage === "propose" && requests.length === 1) {
          return Response.json({ error: { message: "首轮模型中断" } }, { status: 400 });
        }
        const proposal = { title: "末班渡船", logline: "女儿交船", theme: "告别", parts,
          newCharacters: [],
          newLocations: [{ name: "雨夜码头", description: "学徒接手渡船的地方" }],
          newForeshadows: [{
            surfaceAction: "学徒藏起旧船票", hiddenTruth: "船票来自末班渡船",
            attentionLevel: 4, characterRefs: [{ kind: "existing", characterId }],
            actName: "雾港1", recoverActNames: ["雾港3"],
          }],
        };
        return Response.json({
          id: "chatcmpl-test", object: "chat.completion", created: 1, model: "plot-test-model",
          choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [{
            id: "call_" + requests.length, type: "function",
            function: { name: "save_outline", arguments: JSON.stringify(proposal) },
          }] }, finish_reason: "tool_calls" }],
          usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
        });
      },
    });
    const run = async (args: string[], answers: (number | boolean | string | null | (() => string))[]) => {
      const child = Bun.spawn([process.execPath, join(import.meta.dir, "../headless.ts"), ...args], {
        env: { ...process.env, NOVEL_DB_PATH: path, NOVEL_OUTPUT_DIR: dirname(path), AGENT_MODEL_API_KEY: "test",
          AGENT_MODEL_NAME: "plot-test-model", AGENT_MODEL_PROVIDER: "openai",
          AGENT_MODEL_BASE_URL: `http://127.0.0.1:${server.port}/v1` },
        stdin: "pipe", stdout: "pipe", stderr: "pipe",
      });
      const { nextMessage } = messageReader(child.stdout);
      try {
        while (true) {
          const frame = await nextMessage();
          if (frame.type === "request") {
            expect(answers.length).toBeGreaterThan(0);
            const next = answers.shift();
            const answer = typeof next === "function" ? next() : next;
            if (answer === null) {
              child.stdin.end();
              expect(await child.exited).toBe(0);
              return { type: "interrupted", message: "用户停止" };
            }
            child.stdin.write(JSON.stringify({ type: "response", id: frame.id, answer }) + "\n");
          }
          if (frame.type === "error" || frame.type === "run_finished") {
            expect(await child.exited).toBe(frame.type === "error" ? 1 : 0);
            expect(answers).toHaveLength(0);
            return frame;
          }
        }
      } finally { child.kill(); }
    };
    try {
      const start = ["regen-outline", NOVEL_ID, JSON.stringify({ plotVersion: 2, outlineVersion: 1 })];
      if (stage === "stale_feedback") {
        const failed = await run(start, [3, 1, false, () => {
          const concurrent = PlotDirectionStore.open(path);
          try {
            concurrent.append({ novelId: NOVEL_ID, expectedOutlineVersion: 1, baseVersion: 2,
              direction: { ...changed, ending: "女儿保留渡船。" }, acknowledged: true });
          } finally { concurrent.close(); }
          return "把交船放到最后一幕";
        }]);
        expect(failed.type).toBe("error");
        expect(failed.message).toContain("剧情走向已更新");
        expect(requests).toHaveLength(1);
        db = openDatabase(path);
        expect(new PlotDirectionStore(db).outlineVersion(NOVEL_ID)).toBe(1);
        expect(new DocumentStore(db).getDocumentByChapter(chapter!.id)?.id).toBe(doc.id);
        return;
      }
      // 分别在首次模型响应前、工具等待确认时、反馈工具结果持久化后中断。
      const feedbackSaved = stage !== "propose" && stage !== "save_tree";
      const first = await run(start, stage === "propose" ? [3, 1] : stage === "save_tree"
        ? [3, 1, null] : [3, 1, false, "把交船放到最后一幕", null]);
      expect(first.type).toBe(stage === "propose" ? "error" : "interrupted");
      expect(requests.length).toBe(feedbackSaved ? 2 : 1);
      db = openDatabase(path);
      expect(new PlotDirectionStore(db).outlineVersion(NOVEL_ID)).toBe(1);
      const [pending] = new WorkflowInstanceStore(db).listPendingRoots(NOVEL_ID);
      expect(pending?.status).toBe(stage === "propose" ? "failure" : "pending");
      db.close();
      const failed = await run(["resume", pending!.id], feedbackSaved ? [true] : [false, "把交船放到最后一幕", true]);
      expect(failed.message).toContain("模拟交付中断");
      expect(requests).toHaveLength(3);
      for (const text of [changed.ending, "雾港与内河航道", "林恒", "情感向悬疑读者", coreConflict.origin]) {
        expect(requests[0]).toContain(text);
      }
      expect(requests[2]).toContain("把交船放到最后一幕");
      db = openDatabase(path);
      const [root] = new WorkflowInstanceStore(db).listPendingRoots(NOVEL_ID);
      expect(root).toMatchObject({ kind: "regen-outline", status: "failure", reason: "workflow error" });
      const swapped = stage === "locations" || stage === "foreshadows" || stage === "final";
      expect(new PlotDirectionStore(db).outlineVersion(NOVEL_ID)).toBe(swapped ? 2 : 1);
      expect(new LocationStore(db).listLocations(NOVEL_ID)).toHaveLength(stage === "foreshadows" || stage === "final" ? 1 : 0);
      expect(new ForeshadowStore(db).listForeshadows(NOVEL_ID)).toHaveLength(stage === "final" ? 1 : 0);
      db.exec("DROP TRIGGER interrupt_plot");
      db.close();
      for (let i = 0; i < 2; i++) {
        expect((await run(["resume", root!.id], [])).type).toBe("run_finished");
      }
      expect(requests).toHaveLength(3);
      db = openDatabase(path);
      const after = new PlotDirectionStore(db);
      expect(after.outlineVersion(NOVEL_ID)).toBe(2);
      expect(after.source(NOVEL_ID, 1).plotVersion).toBe(1);
      expect(after.source(NOVEL_ID, 2).plotVersion).toBe(2);
      expect(new LocationStore(db).listLocations(NOVEL_ID)).toHaveLength(1);
      expect(new ForeshadowStore(db).listForeshadows(NOVEL_ID)).toHaveLength(1);
      expect(new OutlineStore(db).getOutlineNode(chapter!.id)?.node.isCurrentVersion).toBe(false);
      expect(new DocumentStore(db).getDocumentByChapter(chapter!.id)?.id).toBe(doc.id);
      expect(await Bun.file(file).text()).toBe("归档正文");
    } finally { server.stop(true); db.close(); }
  }, 20000,
);
