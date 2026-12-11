# 幕名 / 章名唯一性硬校验（缺陷 3a）设计规格

- 状态：已完成（2026-12-11）
- 关联：`apps/agent/src/workflows/PROGRESS.md` 缺陷 3a；优化 3（稳定标识）；缺陷 3b / 3c（角色名，暂缓）
- 实施计划：[2026-12-11-act-chapter-name-uniqueness.md](../plans/2026-12-11-act-chapter-name-uniqueness.md)

## 1. 背景与问题

### 1.1 3a 的触发链路（修复前）

大纲 Agent 的 `save_outline` 入参 schema（`saveOutlineInputSchemaFor`，`apps/agent/src/workflows/agents/outline-agent/index.ts:77-107`）校验部 / 幕数量、三组清单的内部去重与伏笔引用的幕顺序，但**不校验幕名唯一**。幕名全书唯一只靠 system prompt（同文件 26 行）。`actOrderIndex`（70-74 行）只有在伏笔引用了某个幕名时才要求该名字恰好匹配一处；没有被伏笔引用的重名幕可以通过校验并进入确认门。

大纲确认后，章节规划按幕名定位目标幕：

- `planActChapters` 的 context 阶段把库内 `act.node.name` 作为 `actName` 传给章节 Agent（`apps/agent/src/workflows/plan-act-chapters.ts:182`、`:216`）。
- `validateChapterForeshadowPlan` 在入口处用 `acts.filter((act) => act.name === input.actName)` 匹配目标幕，`length !== 1` 时返回「全书大纲中的目标幕必须真实且名字唯一，无法验证歧义引用」（`apps/agent/src/workflows/agents/chapter-agent/index.ts:119-120`）。

该错误作为 `save_chapters` 的工具返回值交回模型（同文件 270-271 行）。模型无法修改幕名，重试必然再次失败，最终步数耗尽，以 `ReactTerminalError`「章节 Agent 未能在 N 步内完成规划」失败。用户看到的错误与真实原因无关，唯一出路是整本重新生成大纲。

### 1.2 章名的同类隐患

同一幕内章名唯一同样只靠 prompt（`chapter-agent/index.ts:29`），`chapterPlanSchema` 与 `saveChaptersInputSchema` 都不校验。`validateChapterForeshadowPlan` 的 `uniqueChapterIndex`（122-124 行）是间接校验：只有伏笔绑定 / 新伏笔引用某个章名时才检查该名字是否唯一；如果本幕没有伏笔任务，重复章名完全不触发校验，重复章会原样入库。

章名是伏笔登场 / 回收绑定与正文文件路径的匹配键（`foreshadow-intake.ts:182`、`:221`、`:260`，`output/document-writer.ts`），重名会带来歧义绑定与路径冲突。

### 1.3 用户可见后果

- 重名幕通过大纲门后，章节规划在 Agent 循环内反复失败，最终报「步数耗尽」，真实原因被掩盖。
- 重名章在无伏笔引用时静默入库，后续伏笔绑定 / 回收细化可能按名字匹配到不确定的章。
- 现有恢复机制无法挽救：重试会重新进入同一个模型不可修复的错误。

## 2. 目标与非目标

### 2.1 目标

1. **新提交硬拒绝**：重名幕无法通过 `saveOutlineInputSchemaFor`；同幕重名章无法通过 `saveChaptersInputSchema`。错误对模型可修正（改名后重试），不进入确认门。
2. **存量数据给可读错误**：库内已有重名幕 / 同幕重名章时，章节规划入口直接给出指向真实原因的可读错误并中止，不进入 Agent 循环、不步数耗尽。
3. **覆盖新建与重生成**：大纲新建与 `regen-outline` 复用同一入参 schema，两条流程同时受控。
4. **不改绑定契约**：本次仍按名称绑定；稳定标识（优化 3）另行推进。

### 2.2 非目标

- 不处理角色名匹配（缺陷 3b / 3c）——按当前讨论暂缓。
- 不全面改用短键 / ID 绑定（优化 3）。
- 不增加数据库唯一约束。
- 不校验部名唯一。
- 不加固 `foreshadow-intake.ts:67` 的 `.find` 首个匹配。
- 不自动迁移存量重名章。
- 不改客户端界面。

## 3. 修复前的行为与根因

### 3.1 大纲入参

`saveOutlineInputSchemaFor(actCount, partCount)` 当前链路：

1. `outlineSchema.extend({ newCharacters, newForeshadows, newLocations })`；
2. 三个清单的内部去重 refine；
3. 伏笔埋设幕 / 回收幕必须真实且顺序合法的 refine（`actOrderIndex` 要求恰好一处匹配）；
4. 部 / 幕数量强校验。

缺少「幕名全书唯一」的独立校验。未被伏笔引用的重名幕不会触发 `actOrderIndex`，因此可以通过。

### 3.2 章节入参

`saveChaptersInputSchema`（`chapter-agent/index.ts:92-108`）是 `chapterPlanSchema.extend({...})`，只对 `newForeshadows`、`foreshadowBindings`、`foreshadowRecoverBindings`、`newLocations` 做内部去重。`chapterPlanSchema` 本身（`packages/shared/src/chapter.ts:9-40`）只校验逐章登场角色名不重复，不校验章名。

### 3.3 章节规划入口

`planActChapters` 的 context 阶段（`plan-act-chapters.ts:141-190`）已经做了一批前置校验：小说存在、幕节点存在且类型正确、梗概 / 情节点齐全、当前版本、部节点存在、本幕已有章节、世界观已确认。其中「本幕已有章节」已经读取了当前版本节点：

```ts
const hasChapters = outlineStore
  .listOutlineNodes(novelId, { currentOnly: true })
  .some((n) => n.node.parentId === act.id && n.node.type === "chapter");
```

这是天然的预检插入点：在进入 `plan` 阶段、启动 Agent 之前就能拿到全书当前版本的幕 / 章节点。

### 3.4 工具内抛错为什么不能解决

`save_chapters` 的 `execute` 运行在 SDK 的工具循环内。工具 `execute` 抛出的异常会被 SDK 包装成 `tool-error` 结果交回模型继续对话（`apps/agent/src/agents/react.ts:145-148`），并不会直接终止流程。因此即使把 `validateChapterForeshadowPlan` 的入口错误改成 `throw`，模型仍会看到错误并重试，直到步数耗尽——只是把「返回值」换成了「tool-error」，没有改变死局。

要得到用户可读的错误，必须在 **Agent 循环之外** 检查并抛出。context 阶段正好在循环外，且已经持有当前版本节点。

### 3.5 名称作为绑定键的下游

- `foreshadow-intake.ts:67`：`options.actNodes.find((a) => a.name === item.actName.trim())`——首个匹配，重名时可能绑到错误的幕。
- `foreshadow-intake.ts:85-87`：回收幕名要求恰好一处匹配，否则跳过。
- `foreshadow-refinement.ts:15-16`：回收幕名不唯一时抛「已确认的回收幕不存在或不唯一，无法安全细化」。
- `plan-act-chapters.ts:182`、`:216`：`actName` 作为章节 Agent 的目标幕标识。
- `document-writer.ts`：章名进入正文文件路径。

本次只修「新提交不再产生重名」与「存量重名在入口给可读错误」，不改这些下游的名称匹配逻辑；系统性替代见优化 3。

## 4. 设计

两类工具都先检查节点名称。空字符串由基础 schema 拒绝，纯空白和首尾带空白的名称由工具拒绝，保留名称内部的空格。只在去重时调用 `trim()` 仍会让带空格的原名进入数据库，导致伏笔入库时按去掉空白的引用找不到节点。模型应改正名称并同步更新引用后再提交。

### 4.1 大纲入参 schema：幕名全书唯一

文件：`apps/agent/src/workflows/agents/outline-agent/index.ts`

在 `saveOutlineInputSchemaFor` 的 `.extend({...})` 之后、伏笔幕顺序 refine 之前增加：

```ts
.refine(
  (o) => {
    const names = o.parts.flatMap((part) => part.acts.map((act) => act.name.trim()));
    return new Set(names).size === names.length;
  },
  "大纲中的幕名必须全书唯一（跨部也不得重名）",
)
```

要点：

- **放在伏笔 refine 之前**：重名时先看到「幕名必须唯一」，而不是「伏笔引用歧义」；两条都失败时错误信息也更直接。
- **`trim()` 比较**：`"第一幕"` 与 `"第一幕 "` 视为重名，避免用空白绕过。
- **全书范围**：跨部也不得重名，与 prompt 现有要求一致。
- `actOrderIndex` 保留作防御；在幕名唯一的前提下，它对合法引用总能唯一解析。
- `outlineSchemaFor`（同文件 60-67 行）是仅测试使用的计数辅助，不是工具入参，不改。
- `regen-outline` 通过 `createOutline` 复用同一 schema（`regen-outline.ts:142`），无需额外代码；新建流程同理（`create-novel.ts:431`）。

### 4.2 章节入参 schema：同幕章名唯一

文件：`apps/agent/src/workflows/agents/chapter-agent/index.ts`

在 `saveChaptersInputSchema = chapterPlanSchema.extend({...})` 之后追加：

```ts
.refine(
  (plan) => {
    const names = plan.chapters.map((chapter) => chapter.name.trim());
    return new Set(names).size === names.length;
  },
  { path: ["chapters"], message: "同一幕内章名不得重复" },
)
```

要点：

- **只校验本次规划（同一幕）**：不同幕之间允许重名，与 prompt 一致。
- **不改 shared `chapterPlanSchema`**：客户端确认视图用 shared schema 解析历史 plan；若在 shared 层加唯一性，存量重名章会导致整张卡片解析失败。入参 schema 是新提交的唯一闸门，历史数据仍可读。
- `validateChapterForeshadowPlan` 的 `uniqueChapterIndex` 保留作防御；新提交在 schema 层已经不会出现重名。

### 4.3 章节规划入口预检：存量重名数据给可读错误

文件：`apps/agent/src/workflows/plan-act-chapters.ts`

在 context 阶段把现有的 `listOutlineNodes(novelId, { currentOnly: true })` 提取为 `currentNodes`，在「本幕已有章节」检查之前调用一个纯函数（`duplicateOutlineNames`）：

```ts
const currentNodes = outlineStore.listOutlineNodes(novelId, { currentOnly: true });
const duplicates = duplicateOutlineNames(currentNodes);
if (duplicates.acts.length > 0 || duplicates.chapters.length > 0) {
  throw new Error(formatDuplicateOutlineNames(duplicates));
}
```

纯函数的行为：

- **幕**：取当前版本所有 `type === "act"` 节点的 `node.name.trim()`，全局统计，返回出现超过一次的名字。
- **章**：按 `node.parentId`（幕 ID）分组，只在同一幕内统计 `node.name.trim()` 的重复；不同幕之间的同名章不算重名。
- 返回结构建议：`{ acts: string[]; chapters: Array<{ actName: string; names: string[] }> }`，便于分别拼消息。

错误消息示例：

- 只有重名幕时提示 `全书大纲中存在重名幕「第一幕」。章节规划无法确定引用位置，请先修正名称或重新生成大纲。`
- 只有重名章时提示 `幕「第二幕」中存在重名章「雨夜」。章节规划无法确定引用位置，请先修正名称或重新生成大纲。`
- 两者都有：用「；」连接两段。

要点：

- **抛普通 `Error`，不是 `ReactTerminalError`**：普通错误经 `runWorkflow` 捕获后由 `classifyFailure` 归为 `workflow error`（`agents/workflow-context.ts:413-418`），不会被误标为 LLM 错误；客户端错误面板展示完整消息。
- **在 `channel.notify("章节规划 Agent 启动")` 之前**：用户不会先看到「Agent 启动」再报错。
- **全局预检，不只目标幕**：回收引用与 `foreshadow-refinement` 都按名字解析；重名在别处同样会让模型无法修复。错误信息列出所有重复项，避免用户只修一处又撞下一处。
- **预检放在 `hasChapters` 之前**：如果目标幕本身已有重名章，先报「重名章」这个根因；现有「本幕已有章节规划」用例使用的是唯一章名，不受影响。
- **纯函数可单测**：建议从 `plan-act-chapters.ts` 导出，或放到无 `ai` 依赖的纯模块；集成测试通过 `planActChapters` 覆盖入口行为。

### 4.4 为什么预检放在 context 阶段而不是工具内抛错

见 3.4。补充两点：

- context 阶段在 `runStage` 内，抛错后阶段不推进、无结果写入，异常向上传播到 `runWorkflow`；恢复时该阶段会重新执行，不会留下半成品。
- `planChapters` 内部保留 `validateChapterForeshadowPlan` 的入口校验作为最后防线；在正常链路下，context 预检已经用同一份当前版本数据拦截，工具内不会触发。

### 4.5 错误呈现与分类

- 普通 `Error` → `classifyFailure` → `workflow error` → headless `{type:"error", message}` → 客户端 `ChapterPlanFlow` 错误面板显示完整消息。
- 书库恢复卡当前只显示 `run.reason`（`workflow error`），完整原因在错误面板；本次不改客户端。
- 错误文案遵循「指出原因 + 给出下一步」：列出重名项，说明「修正名称或重新生成大纲」。

### 4.6 兼容性

- shared `chapterPlanSchema` 不改，客户端解析历史 plan 不受影响。
- shared `outlineSchema` 不改；唯一性只加在 agent 入参 schema。
- `regen-outline` 复用 `saveOutlineInputSchemaFor`，无需单独迁移。
- 不新增数据库约束，不做数据迁移；存量重名数据由入口预检兜住。
- 只保障新流程。已提交的 context 仍按缓存恢复，预检只在执行 context 时生效。旧版本已失败的运行不补检，已确认方案不重新提问。后续增加改名入口时需复用名称规则并评估运行缓存。
- `outlineSchemaFor` 是仅测试使用的计数辅助，保持不变。

## 5. 边界与错误处理

| 场景 | 行为 |
| --- | --- |
| 幕名仅空白差异（`第一幕` / `第一幕 `） | 视为重名，schema 拒绝 / 预检报错 |
| 章名仅空白差异 | 视为重名（同一幕内） |
| 空字符串、纯空白、首尾空白 | 新提交拒绝，包括没有重名、没有伏笔的情况 |
| 重名幕在旧版本、已归档 | `currentOnly: true` 只看当前版本，不报 |
| 不同幕之间的同名章 | 允许；预检按幕分组，不报 |
| 目标幕已有重名章 | 预检先报「重名章」；若章名唯一，仍走现有「已有章节规划」拒绝 |
| 目标幕名唯一、其他幕重名 | 全局预检仍拒绝；错误列出所有重名幕 |
| 多个重名项 | 错误消息列出全部（或至少全部重名名字） |
| 库内没有大纲编辑入口 | 错误提示「修正幕名 / 章名或重新生成大纲」；实际修复以重新生成为主 |
| 用户不改数据直接重试 | 同一可读错误再次出现；这是预期行为，不会进入 Agent 空转 |

## 6. 验收标准

1. `saveOutlineInputSchemaFor(4, 2).safeParse(...)` 对含重名幕（即使没有伏笔引用）的大纲失败，错误含「幕名必须全书唯一」；幕名唯一的大纲通过。
2. `saveChaptersInputSchema.safeParse(...)` 对同一幕内重名章失败，错误含「同一幕内章名不得重复」；章名唯一的规划通过。
3. 库内存在重名幕 / 同幕重名章时，`planActChapters` 在 context 阶段抛可读错误，`channel.notifies` 和 `channel.calls` 为空。清空后检查 `agentPrompts` 长度为 0，直接验证没有模型调用。
4. 现有 `outline-agent/index.test.ts:143-155` 的「未被伏笔引用的重名幕仍通过」断言改为「被拒绝」；其余现有测试不回归。
5. `bun run typecheck`、`bun run lint`、`bun run test` 全绿。
6. `apps/agent/src/workflows/PROGRESS.md`、`apps/agent/src/workflows/ARCHITECTURE.md`、`DECISIONS.md`、根 `PROGRESS.md` 与代码同步。

## 7. 验证方式

- **单元 / 集成测试**：
  - `outline-agent/index.test.ts`：bare duplicate act names rejected；foreshadow-referenced duplicate still rejected；blank and padded names rejected.
  - `chapter-agent/index.test.ts`：duplicate chapter names rejected。
  - `plan-act-chapters.test.ts`：duplicate act / duplicate chapter pre-check rejects with readable message, no notify, no model call.
- **命令**：
  - `bun test apps/agent/src/workflows/agents/outline-agent/index.test.ts apps/agent/src/workflows/agents/chapter-agent/index.test.ts apps/agent/src/workflows/plan-act-chapters.test.ts`
  - `bun run typecheck`
  - `bun run lint`
  - `bun run test`
- **人工 / 视觉**：无界面改动，不需要 Electron 视觉验证。
- **真实模型**：未验证「模型看到 schema 错误后改名重试」的实际成功率；schema / 预检路径是确定性的，模型侧行为作为已知限制记录。

## 8. 风险与取舍

- **现有断言变化**：`outline-agent/index.test.ts:153-155` 从「未被引用的重名幕通过」改为「被拒绝」，这是本次的预期行为，不是回归。
- **全局预检的取舍**：当前大纲中任何重名幕 / 同幕重名章都会阻断该小说的章节规划，即使目标幕本身唯一。选择全局是因为回收引用与细化也按名字解析；代价是用户可能需要先修掉别处的重名。若后续希望只拦目标幕，可收窄预检范围。
- **没有大纲事后编辑入口**：错误提示「修正名称或重新生成大纲」，实际修复以重新生成为主；这与缺陷 1a（事后编辑）相关，但本次不扩展。
- **名称仍是绑定键**：本次只保证新提交不产生重名、存量重名在入口可读失败；真正的系统性修复是优化 3（稳定短键 / ID 绑定）。
- **数据库无唯一约束**：其他写入方若绕过入参 schema 仍可能写入重名；入口预检是最后一道防线。
- **`trim()` 比较**：仅空格差异的名字视为重名；这是有意的，避免用空白绕过。
- **错误分类**：普通 `Error` 归为 `workflow error`，恢复卡只显示分类；完整消息在错误面板。

## 9. 不在范围

- 缺陷 3b / 3c：角色名近似匹配、同名角色静默复用。
- 优化 3：稳定短键 / 全面 ID 绑定。
- 数据库唯一约束。
- 部名唯一、正文文件路径冲突。
- `foreshadow-intake.ts:67` 的 `.find` 首个匹配加固。
- 存量重名章的自动迁移。
- 客户端界面改动。

## 10. 后续

1. 后续增加改名操作时，同步检查名称唯一性、伏笔引用和进行中的规划。
2. 单独评估优化 3：生成阶段由模型给幕 / 章分配短键，清单与绑定指令引用短键，入库时由代码解析为 ID；从根本上消除名称作关联键。
3. 角色名问题（3b / 3c）按当前讨论暂缓，后续用「已有角色 ID 引用 + 新角色显式声明 + 近似名硬拒绝」的方案单独处理。
4. 部名 / 文件路径冲突、数据库唯一约束按需另行评估。
