import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { terminateAgent } from "./terminate-agent";

test("停止先关闭 Agent 输入，等待异步清理后退出", async () => {
  const child = spawn(process.execPath, ["--eval", `
    process.on('SIGTERM', () => process.exit(9));
    process.stdin.on('end', () => setTimeout(() => process.exit(0), 30));
    process.stdin.resume();
    process.stdout.write('ready');
  `], { stdio: ["pipe", "pipe", "pipe"] });
  await once(child.stdout!, "data");
  try {
    await terminateAgent(child);
    expect(child.exitCode).toBe(0);
    // 重复停止已退出的子进程必须立即结束。
    await terminateAgent(child);
  } finally { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }
});
