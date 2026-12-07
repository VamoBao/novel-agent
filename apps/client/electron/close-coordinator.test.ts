import { describe, expect, test } from "bun:test";
import {
  CLOSE_RESPONSE_TIMEOUT_MS,
  createCloseCoordinator,
  decideWindowClose,
  resolveCloseRequest,
} from "./close-coordinator";

describe("关窗协调（关闭窗口前先让渲染进程保存未保存的正文修改）", () => {
  test("首次关闭拦下并询问；时限内再次关闭只等待、不重复通知", () => {
    const coordinator = createCloseCoordinator();
    expect(decideWindowClose(coordinator, 1_000, true)).toBe("intercept");
    expect(coordinator.askedAt).toBe(1_000);
    expect(decideWindowClose(coordinator, 1_000 + CLOSE_RESPONSE_TIMEOUT_MS - 1, true)).toBe("wait");
    expect(coordinator.askedAt).toBe(1_000);
  });

  test("回报可以关闭：放行；回报留在应用内：保持打开且下次关闭重新询问", () => {
    const coordinator = createCloseCoordinator();
    decideWindowClose(coordinator, 0, true);
    resolveCloseRequest(coordinator, true);
    expect(decideWindowClose(coordinator, 50, true)).toBe("allow");

    const stayed = createCloseCoordinator();
    decideWindowClose(stayed, 0, true);
    resolveCloseRequest(stayed, false);
    // 仍在时限内，但上一次询问已结束：不是 wait 也不是放行，而是重新询问
    expect(decideWindowClose(stayed, 30, true)).toBe("intercept");
    expect(stayed.askedAt).toBe(30);
  });

  test("询问超时未回报（渲染进程卡死）：下一次关闭直接放行，保证应用关得掉", () => {
    const coordinator = createCloseCoordinator();
    decideWindowClose(coordinator, 2_000, true);
    expect(decideWindowClose(coordinator, 2_000 + CLOSE_RESPONSE_TIMEOUT_MS, true)).toBe("allow");
  });

  test("渲染进程已消失：无人可问，直接放行（即使有未决询问）", () => {
    expect(decideWindowClose(createCloseCoordinator(), 0, false)).toBe("allow");
    const pending = createCloseCoordinator();
    decideWindowClose(pending, 0, true);
    expect(decideWindowClose(pending, 10, false)).toBe("allow");
  });
});
