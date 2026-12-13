import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openDatabase } from "../state/db";
import { NovelStore } from "../state/novel-store";
import { WorkflowInstanceStore } from "../state/workflow-instance-store";

test.each(["create", "plan-chapters", "regen-outline"] as const)(
  "headless resume 恢复原运行并返回结果，不新建小说或工作流：%s", async (kind) => {
    const dir = await mkdtemp(join(tmpdir(), "novel-resume-entry-"));
    const dbPath = join(dir, "test.db");
    const db = openDatabase(dbPath);
    const novel = new NovelStore(db).createNovel({ name: "恢复入口测试" });
    const store = new WorkflowInstanceStore(db);
    const run = store.createRoot({
      kind, novelId: novel.id, targetId: kind === "plan-chapters" ? "act1" : undefined,
    });
    // 直接写入已完成根的最终交付值（等价于此前完成过一次真实运行）
    const final = kind === "create"
      ? { id: novel.id, status: "outlined", createdAt: novel.createdAt, updatedAt: novel.updatedAt }
      : { novelId: novel.id, actNodeId: "act1", actName: "幕", chapterCount: 1, version: 2, partCount: 1, actCount: 3 };
    store.complete(store.acquireRoot(run.id), { final });
    db.close();
    try {
      const proc = Bun.spawn([process.execPath, fileURLToPath(new URL("../headless.ts", import.meta.url)), "resume", run.id], {
        env: { ...process.env, NOVEL_DB_PATH: dbPath, NOVEL_OUTPUT_DIR: dir, AGENT_MODEL_API_KEY: "test" },
        stdin: "ignore", stdout: "pipe", stderr: "pipe",
      });
      const [out, err, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
      expect(err).toBe("");
      expect(exit).toBe(0);
      const messages = out.trim().split("\n").map((line) => JSON.parse(line));
      expect(messages).toContainEqual({ type: "workflow-run", runId: run.id, novelId: novel.id });
      expect(messages.at(-1)).toMatchObject({ type: "run_finished", novelId: novel.id });
      expect(messages.some((message) => message.type === "request")).toBe(false);
      if (kind === "create") {
        const cli = Bun.spawn([process.execPath, fileURLToPath(new URL("../index.ts", import.meta.url)), "resume", run.id], {
          env: { ...process.env, NOVEL_DB_PATH: dbPath, NOVEL_OUTPUT_DIR: dir, AGENT_MODEL_API_KEY: "test" },
          stdin: "ignore", stdout: "pipe", stderr: "pipe",
        });
        const [cliOut, cliErr, cliExit] = await Promise.all([
          new Response(cli.stdout).text(), new Response(cli.stderr).text(), cli.exited,
        ]);
        expect(cliErr).toBe("");
        expect(cliExit).toBe(0);
        expect(cliOut).toContain("恢复流程已完成");
      }
      const reopened = openDatabase(dbPath);
      expect(new NovelStore(reopened).listNovels()).toHaveLength(1);
      expect(reopened.query("SELECT count(*) AS count FROM workflow_instances").get()).toEqual({ count: 1 });
      reopened.close();
    } finally { await rm(dir, { recursive: true, force: true }); }
  },
);

test("headless 会话收尾后进程退出：宿主保持 stdin 管道打开时不驻留", async () => {
  const dir = await mkdtemp(join(tmpdir(), "novel-headless-exit-"));
  const dbPath = join(dir, "test.db");
  // stdin 用 pipe 且全程不关——对齐 Electron 宿主（单例持有子进程 stdin 不关）；
  // 修复前 stdin 的 data 监听保活事件循环，发完收尾消息后进程永久驻留
  const proc = Bun.spawn(
    [process.execPath, fileURLToPath(new URL("../headless.ts", import.meta.url)), "write-chapter", "missing-novel", "missing-chapter"],
    {
      env: { ...process.env, NOVEL_DB_PATH: dbPath, NOVEL_OUTPUT_DIR: dir, AGENT_MODEL_API_KEY: "test" },
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
    },
  );
  try {
    const stdinSink = proc.stdin; // 保持引用：父进程侧管道全程打开
    void stdinSink;
    const exit = await Promise.race([
      proc.exited,
      Bun.sleep(4000).then(() => "timeout" as const),
    ]);
    expect(exit).toBe(1);
    const [out, err] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(out).toContain("小说不存在");
    expect(err).toBe("");
  } finally {
    try { proc.kill(); } catch { /* 已退出时忽略 */ }
    await rm(dir, { recursive: true, force: true });
  }
}, 10000);

test("headless resume 缺失运行报可读错误", async () => {
  const proc = Bun.spawn([process.execPath, fileURLToPath(new URL("../headless.ts", import.meta.url)), "resume", "missing"], {
    env: { ...process.env, NOVEL_DB_PATH: ":memory:", AGENT_MODEL_API_KEY: "test" },
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
  });
  const [out, err, exit] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  expect(err).toBe("");
  expect(exit).toBe(1);
  expect(out).toContain("需要恢复的工作流不存在");
});

test.each(["cli-sigint", "headless-eof"] as const)("%s 在等待输入时停止并释放根锁", async (mode) => {
  if (mode === "cli-sigint" && process.platform === "win32") return;
  const dir = await mkdtemp(join(tmpdir(), "novel-stop-entry-"));
  const dbPath = join(dir, "test.db");
  const isCli = mode === "cli-sigint";
  const entry = isCli ? "../index.ts" : "../headless.ts";
  const proc = Bun.spawn([process.execPath, fileURLToPath(new URL(entry, import.meta.url))], {
    env: { ...process.env, NOVEL_DB_PATH: dbPath, NOVEL_OUTPUT_DIR: dir, AGENT_MODEL_API_KEY: "test" },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const stdout = proc.stdout.pipeThrough(new TextDecoderStream()).getReader();
  const stderr = new Response(proc.stderr).text();
  try {
    let output = "";
    const prompt = isCli ? "请输入小说名称" : '"type":"request"';
    while (!output.includes(prompt)) {
      const line = await stdout.read();
      if (line.done) throw new Error(`进程在提问前退出：${output}`);
      output += line.value;
    }
    if (isCli) proc.kill("SIGINT");
    else proc.stdin.end();
    const exit = await Promise.race([proc.exited, Bun.sleep(2000).then(() => "未退出")]);
    expect(exit).toBe(0);
    for (;;) {
      const line = await stdout.read();
      if (line.done) break;
      output += line.value;
    }
    expect(output).not.toContain('"fatal":true');
    expect(await stderr).toBe("");
    const db = openDatabase(dbPath);
    try {
      const store = new WorkflowInstanceStore(db);
      const roots = store.listPendingRoots();
      expect(roots).toHaveLength(1);
      expect(store.require(roots[0]!.id)).toMatchObject({
        status: "pending", reason: null, ownerToken: null, ownerPid: null,
      });
    } finally { db.close(); }
  } finally {
    if (proc.exitCode === null) proc.kill("SIGKILL");
    await proc.exited;
    await rm(dir, { recursive: true, force: true });
  }
});

test("重生成启动参数兼容旧入口，过期剧情在领取前拒绝且宿主无需关管道", async () => {
  const dir = await mkdtemp(join(tmpdir(), "plot-start-"));
  const dbPath = join(dir, "test.db");
  const db = openDatabase(dbPath);
  const novel = new NovelStore(db).createNovel({ name: "版本守卫" });
  const start = async (...args: string[]) => {
    const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../headless.ts"), "regen-outline", novel.id, ...args], {
      env: { ...process.env, NOVEL_DB_PATH: dbPath, AGENT_MODEL_API_KEY: "test" },
      stdin: "pipe", stdout: "pipe", stderr: "pipe",
    });
    try {
      expect(await Promise.race([proc.exited, Bun.sleep(4000).then(() => -1)])).toBe(1);
      return await new Response(proc.stdout).text();
    } finally {
      proc.kill();
    }
  };
  try {
    expect(await start(JSON.stringify({ plotVersion: 2, outlineVersion: null }))).toContain("版本已变更");
    expect(new WorkflowInstanceStore(db).listPendingRoots()).toHaveLength(0);
    expect(await start()).toContain("世界观未确认");
    expect(new WorkflowInstanceStore(db).listPendingRoots()).toHaveLength(1);
  } finally {
    db.close();
    Bun.gc(true);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}, 12000);
