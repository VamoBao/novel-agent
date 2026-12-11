# 幕名 / 章名唯一性硬校验（缺陷 3a）实施计划

- 状态：已完成（2026-12-11）
- 设计规格：[2026-12-11-act-chapter-name-uniqueness-design.md](../specs/2026-12-11-act-chapter-name-uniqueness-design.md)
- 关联：`apps/agent/src/workflows/PROGRESS.md` 缺陷 3a

## 审核补充（2026-12-11）

- [x] 两个工具都拒绝纯空白和带首尾空白的节点名称，保留内部空格。测试覆盖无伏笔时的非法名称，以及改名重提后只有合法方案进入确认门。
- [x] 每个预检拒绝用例先重置 `agentPrompts`，再断言模型调用、通知和交互次数都为零。`textScript` 仅提供脚本，空脚本仍可能调用模型。
- 维持当前版本全局预检与原有阶段缓存。只保障新流程，旧运行补检、数据迁移和改名入口不在本次范围。

## 完成判断条件

1. 重名幕无法通过 `saveOutlineInputSchemaFor`；同幕重名章无法通过 `saveChaptersInputSchema`。
2. 库内存在重名幕 / 同幕重名章时，`planActChapters` 在 context 阶段抛可读错误，不进入 Agent 循环（无模型调用、无「Agent 启动」notify）。
3. 现有测试按预期更新，无回归。
4. `bun run typecheck` / `bun run lint` / `bun run test` 全绿。
5. PROGRESS / ARCHITECTURE / DECISIONS 与代码同步。

## 任务 0：同步与准备

- [x] `git fetch` + `git status -sb` / `git rev-list --left-right --count @{u}...HEAD`：
  - 有更新且工作区干净 → `git pull --ff-only`；
  - 本地有未推送提交且远端也有新提交（分叉）→ 停下报告，不强行 pull；
  - 无 pull 权限 → 停下报告，由用户选择分支 / worktree。
- [x] 读根 `ARCHITECTURE.md`、`AGENTS.md`、`apps/agent/src/workflows/ARCHITECTURE.md` / `PROGRESS.md`、`docs/bug-fix-guide.md`、`docs/git-commit-guide.md`；错误文案涉及用户可见文本，顺带对照 `DESIGN.md` 的错误呈现约定。
- [x] 确认模块 `PROGRESS.md`「进行中」已有本任务登记。

## 任务 1：大纲入参幕名唯一

涉及文件：

- `apps/agent/src/workflows/agents/outline-agent/index.ts`
- `apps/agent/src/workflows/agents/outline-agent/index.test.ts`

步骤：

- [x] 在 `saveOutlineInputSchemaFor` 的 `.extend({...})` 之后、伏笔幕顺序 refine 之前插入：
  ```ts
  .refine(
    (o) => {
      const names = o.parts.flatMap((part) => part.acts.map((act) => act.name.trim()));
      return new Set(names).size === names.length;
    },
    "大纲中的幕名必须全书唯一（跨部也不得重名）",
  )
  ```
- [x] 不改 `actOrderIndex`、`outlineSchemaFor`、shared `outlineSchema`；`regen-outline` 复用同一 schema，无需改代码。
- [x] 测试：
  - [x] 把现有 `duplicate` fixture 提到 describe 作用域（或复制一份），改写 L143-155：保留「伏笔引用重名幕被拒绝」；把原来的「未被引用的重名幕仍通过」改为 `toThrow("幕名必须全书唯一")`。
  - [x] 新增「幕名全书唯一：未被伏笔引用的跨部重名也被拒绝」：`duplicate` + `newForeshadows: []`。
  - [x] 空白变体（`第一幕` / `第一幕 `）也被拒绝。

验证：

- [x] `bun test apps/agent/src/workflows/agents/outline-agent/index.test.ts`

## 任务 2：章节入参同幕章名唯一

涉及文件：

- `apps/agent/src/workflows/agents/chapter-agent/index.ts`
- `apps/agent/src/workflows/agents/chapter-agent/index.test.ts`

步骤：

- [x] 在 `saveChaptersInputSchema = chapterPlanSchema.extend({...})` 之后追加：
  ```ts
  .refine(
    (plan) => {
      const names = plan.chapters.map((chapter) => chapter.name.trim());
      return new Set(names).size === names.length;
    },
    { path: ["chapters"], message: "同一幕内章名不得重复" },
  )
  ```
- [x] 不改 shared `chapterPlanSchema`（客户端解析历史 plan 需要）；`validateChapterForeshadowPlan` 的 `uniqueChapterIndex` 保留作防御。
- [x] 测试：在 `describe("saveChaptersInputSchema")` 新增「同一幕内章名重复被拒绝」，用 `threeChapterPlan` / `planningBase` 构造重名章；覆盖空白变体。

验证：

- [x] `bun test apps/agent/src/workflows/agents/chapter-agent/index.test.ts`

## 任务 3：章节规划入口预检

涉及文件：

- `apps/agent/src/workflows/plan-act-chapters.ts`
- `apps/agent/src/workflows/plan-act-chapters.test.ts`

步骤：

- [x] 在 context 阶段把现有的 `listOutlineNodes(novelId, { currentOnly: true })` 提取为 `currentNodes`。
- [x] 增加并导出纯函数 `duplicateOutlineNames(nodes)`：
  - 幕：当前版本所有 `type === "act"` 节点的 `name.trim()` 全局统计，返回出现超过一次的名字；
  - 章：按 `parentId` 分组，只在同一幕内统计 `name.trim()` 的重复；
  - 返回 `{ acts: string[]; chapters: Array<{ actName: string; names: string[] }> }`。
- [x] 在「本幕已有章节」检查之前调用预检；有重复则抛普通 `Error`（不是 `ReactTerminalError`），消息列出重名项与「修正名称或重新生成大纲」。
- [x] 确认预检在 `channel.notify("章节规划 Agent 启动")` 之前执行。
- [x] 测试（`plan-act-chapters.test.ts`，放在现有前置拒绝用例附近）：
  - [x] 「库内幕名重复：前置拒绝并指出重名幕，不启动 Agent」：`seed()` 后用 `addOutlineNode` 加一个与 `actNodes[0].name` 同名、`sort: 99` 的幕；调用 `planActChapters`；断言 `rejects.toThrow("重名幕")`、`channel.notifies`、`channel.calls` 和 `agentPrompts` 长度均为 0。
  - [x] 「库内同幕章名重复：前置拒绝并指出重名章，不启动 Agent」：给 `actNodes[1]` 写入两个同名章（`saveChapters` 不校验重名；若实现拒绝则改用 `addOutlineNode` 构造 chapter 节点）；对 `actNodes[0]` 规划；断言 `rejects.toThrow("重名章")`、无 notify、无模型调用。

验证：

- [x] `bun test apps/agent/src/workflows/plan-act-chapters.test.ts`

## 任务 4：文档同步

- [x] `apps/agent/src/workflows/PROGRESS.md`：缺陷 3a 改为 `[x]`，状态「已解决（2026-12-11）」；补 `现状（修复）`、`验证`、`遗留`（名称仍是绑定键、数据库无唯一约束、优化 3 另行推进、未用真实模型验证改名重试）；移除「进行中」的本任务登记。
- [x] 根 `PROGRESS.md` L135：8 项缺陷中补「缺陷 3a 已于 2026-12-11 解决」；「重名幕可通过大纲门并卡死章节规划」改为已修复。
- [x] `apps/agent/src/workflows/ARCHITECTURE.md` L195：把「prompt 软约束，暂不增加 schema 约束」改为「入参 schema 硬校验 + 章节规划入口预检；名称仍是绑定键，数据库未加唯一约束，稳定标识见优化 3」；在单幕章节规划数据流（L143-150）补一句入口预检。
- [x] `DECISIONS.md`：新增 2026-12-11 条目，记录从「只加 prompt 约束」（2026-10-15）改为 schema 硬校验 + 入口预检的背景、备选（DB 唯一约束 / schema+预检 / 稳定短键）、结论与权衡。
- [x] shared / client ARCHITECTURE 不改：shared schema 未变；客户端错误面板已展示 `error` 文本。

## 任务 5：全量验证与提交

- [x] 定向：`bun test apps/agent/src/workflows/agents/outline-agent/index.test.ts apps/agent/src/workflows/agents/chapter-agent/index.test.ts apps/agent/src/workflows/plan-act-chapters.test.ts`
- [x] `bun run typecheck`
- [x] `bun run lint`
- [x] `bun run test`（当前基线 1013 pass / 90 files；新增用例后计数以实跑为准）
- [x] 原子提交（代码 + 测试 + 文档同一提交）：
  ```
  fix(workflows): 幕名/章名唯一性硬校验并对重名数据给出可读错误

  原因：saveOutlineInputSchemaFor 不校验幕名唯一，未被伏笔引用的重名幕可通过大纲门；
  章节规划按幕名定位目标幕，重名时模型无法修复，步数耗尽后以 ReactTerminalError 失败。
  同幕章名唯一同样只靠 prompt。

  修复：大纲入参增加幕名全书唯一 refine；章节入参增加同幕章名唯一 refine；
  planActChapters 的 context 阶段预检库内重名幕/同幕重名章并抛可读错误，不进入 Agent 循环。

  验证：新增/更新 outline-agent、chapter-agent、plan-act-chapters 用例；
  typecheck / lint / 全量测试通过。
  ```
- [x] 不推送，除非用户要求。
- [x] 提交后确认工作区干净；如需推送，先征得用户同意。

## 验证记录

| 项目 | 命令 / 方式 | 结果 |
| --- | --- | --- |
| 定向测试 | `bun test ...outline-agent/index.test.ts ...chapter-agent/index.test.ts ...plan-act-chapters.test.ts` | 57 项通过，3 个文件 |
| 类型检查 | `bun run typecheck` | 通过 |
| Lint | `bun run lint` | 通过 |
| 全量测试 | `bun run test` | 1022 项通过，90 个文件 |
| 存量重名预检 | 集成测试：重名幕 / 重名章 → 可读错误、无 notify、无模型调用 | 通过，覆盖多个冲突、归档及跨幕同名 |
| 新提交拒绝 | 单测：重名幕 / 重名章 schema 拒绝 | 通过，覆盖首尾空白、纯空白和改名后确认 |

首次全量测试在沙箱内无法监听本地临时端口。放开本地监听后重跑全量测试，CLI 连通性用例与其他用例全部通过。

## 回滚

- 单次原子提交，`git revert <commit>` 即可整体回滚。
- 无数据库迁移、无数据回填；schema refine 与入口预检都是加法，回滚后恢复旧行为。
- 若只想回滚入口预检而保留 schema 硬校验，可单独 revert 任务 3 的提交（若按任务拆分提交）；本计划默认单次原子提交。

## 不在范围

- 缺陷 3b / 3c（角色名匹配）——按当前讨论暂缓。
- 优化 3（稳定短键 / 全面 ID 绑定）。
- 数据库唯一约束。
- 部名唯一、正文文件路径冲突。
- `foreshadow-intake.ts:67` 的 `.find` 首个匹配加固。
- 存量重名章的自动迁移。
- 客户端界面改动。

## 风险提示

- 现有 `outline-agent/index.test.ts:153-155` 的断言会从「通过」变为「拒绝」，这是预期行为，不是回归。
- 全局预检会阻断当前大纲中任何重名幕 / 同幕重名章的章节规划；目前没有大纲事后编辑入口，实际修复以重新生成为主。
- 名称仍是绑定键，数据库没有唯一约束；真正的系统性修复是优化 3。
- `trim()` 比较会把仅空格差异的名字视为重名。
- 未用真实模型验证「看到 schema 错误后改名重试」的实际成功率。
