import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentBinFileName } from "@novel/shared";
import { resolveAgentSpawnCommand, type AgentBinContext } from "./agent-bin";

/** 建一个含指定平台两枚二进制（空文件——解析器只验存在性）的临时 resources 目录；
 *  打包后 extraResources 扁平落 resources/bin/（win32 带 .exe） */
function fixtureResources(platform: NodeJS.Platform): string {
  const resources = mkdtempSync(join(tmpdir(), "novel-agent-bin-fixture-"));
  const dir = join(resources, "bin");
  mkdirSync(dir, { recursive: true });
  for (const entry of ["headless", "query"] as const) {
    writeFileSync(join(dir, agentBinFileName(entry, platform)), "");
  }
  return resources;
}

function contextOf(
  packaged: boolean,
  platform: NodeJS.Platform,
  arch: string,
  resourcesPath: string,
): AgentBinContext {
  return { packaged, platform, arch, resourcesPath, repoRoot: "/repo" };
}

/** 伪造一个含源码入口的仓库根（解析器只验入口存在性） */
function fixtureRepo(): string {
  const repo = mkdtempSync(join(tmpdir(), "novel-agent-repo-fixture-"));
  mkdirSync(join(repo, "apps", "agent", "src"), { recursive: true });
  for (const entry of ["headless", "query"] as const) {
    writeFileSync(join(repo, "apps", "agent", "src", `${entry}.ts`), "");
  }
  return repo;
}

function devContext(repoRoot: string): AgentBinContext {
  return { packaged: false, platform: "linux", arch: "x64", resourcesPath: "/res", repoRoot };
}

describe("resolveAgentSpawnCommand：dev 态（与历史行为一致）", () => {
  test("headless：bun run + 仓库相对入口 + cwd 仓库根", () => {
    const repo = fixtureRepo();
    try {
      expect(resolveAgentSpawnCommand("headless", devContext(repo))).toEqual({
        command: "bun",
        baseArgs: ["run", "apps/agent/src/headless.ts"],
        cwd: repo,
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("query：同形态、入口不同", () => {
    const repo = fixtureRepo();
    try {
      expect(resolveAgentSpawnCommand("query", devContext(repo))).toEqual({
        command: "bun",
        baseArgs: ["run", "apps/agent/src/query.ts"],
        cwd: repo,
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("cwd（推断出的仓库根）里没有源码入口：改用本仓库的入口绝对路径（cwd 仍取该根）", () => {
    // electron-vite 以 apps/client 为 cwd 启动时，app 路径的上两级只是 apps/，其中的
    // apps/agent 并不存在——历史实现会 spawn 出 Module not found 的查询子进程
    const repo = mkdtempSync(join(tmpdir(), "novel-agent-repo-empty-"));
    try {
      for (const entry of ["headless", "query"] as const) {
        const resolved = resolveAgentSpawnCommand(entry, devContext(repo));
        expect(resolved.command).toBe("bun");
        expect(resolved.cwd).toBe(repo);
        expect(resolved.baseArgs[0]).toBe("run");
        // 兜底入口指向本仓库真实源码（绝对路径，不随 cwd 解析）
        expect(resolved.baseArgs[1]).toMatch(/apps\/agent\/src\/(headless|query)\.ts$/);
        expect(resolved.baseArgs[1]!.startsWith("/")).toBe(true);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  test("dev 态不触碰 resourcesPath（其中无二进制也照常解析）", () => {
    const resolved = resolveAgentSpawnCommand("headless", contextOf(false, "darwin", "arm64", "/不存在"));
    expect(resolved.command).toBe("bun");
  });
});

describe("resolveAgentSpawnCommand：打包态（extraResources 扁平 bin/）", () => {
  const cases: ReadonlyArray<{ platform: NodeJS.Platform; arch: string }> = [
    { platform: "linux", arch: "x64" },
    { platform: "win32", arch: "x64" },
    { platform: "darwin", arch: "x64" },
    { platform: "darwin", arch: "arm64" },
  ];

  for (const { platform, arch } of cases) {
    test(`${platform}-${arch}：resources/bin/ 直取，cwd 为 bin 目录`, () => {
      const resources = fixtureResources(platform);
      try {
        for (const entry of ["headless", "query"] as const) {
          const name = agentBinFileName(entry, platform);
          if (platform === "win32") expect(name.endsWith(".exe")).toBe(true);
          const resolved = resolveAgentSpawnCommand(entry, contextOf(true, platform, arch, resources));
          expect(resolved).toEqual({
            command: join(resources, "bin", name),
            baseArgs: [],
            cwd: join(resources, "bin"),
          });
        }
      } finally {
        rmSync(resources, { recursive: true, force: true });
      }
    });
  }

  test("未映射平台组合（win32-arm64）：抛可读错误并列出已编译目标", () => {
    const resources = fixtureResources("win32");
    try {
      expect(() => resolveAgentSpawnCommand("headless", contextOf(true, "win32", "arm64", resources))).toThrow(
        /不支持的运行平台：win32-arm64/,
      );
    } finally {
      rmSync(resources, { recursive: true, force: true });
    }
  });

  test("二进制缺失：抛可读错误并带完整路径与补救提示", () => {
    const resources = mkdtempSync(join(tmpdir(), "novel-agent-bin-empty-"));
    try {
      const missing = join(resources, "bin", "novel-headless");
      expect(() => resolveAgentSpawnCommand("headless", contextOf(true, "linux", "x64", resources))).toThrow(
        new RegExp(`agent 二进制缺失.*${missing.replaceAll("/", "\\/")}`),
      );
    } finally {
      rmSync(resources, { recursive: true, force: true });
    }
  });
});
