import type { ChildProcess } from "node:child_process";

/** IPC stop 必须等旧子进程真正退出，再允许恢复进程占用工作流锁。 */
export async function terminateAgent(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      child.off("exit", finish);
      child.off("error", finish);
      resolve();
    };
    const timer = setTimeout(() => child.kill("SIGKILL"), 2000);
    child.once("exit", finish);
    child.once("error", finish);
    // stdin EOF 跨平台走 agent 的取消与释放锁路径。没有管道时才依赖信号。
    if (child.stdin?.writable) {
      child.stdin.once("error", () => { /* 关管道失败由超时回收兜底 */ });
      child.stdin.end();
    } else if (!child.stdin) {
      child.kill("SIGTERM");
    }
  });
}
