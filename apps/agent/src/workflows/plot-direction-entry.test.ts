import { afterAll, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import type { PlotDirection } from "@novel/shared";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase } from "../state/db";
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

/** 建一本已提交到冲突的书，并把 create 根停在剧情表单（方式已选 manual） */
function seedPlotStage(db: Database, mode: "manual" | "generate" = "manual"): string {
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
  instances.update({ id: child.id, token: token.token }, { result: { mode } });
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
