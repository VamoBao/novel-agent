# workflows 模块架构

> 业务编排层：多步骤流程、模型与工具组合所在层，是依赖图的最高层（仅被应用入口 `apps/agent/src/index.ts` 导入）。
> 根架构索引见 [../../../../ARCHITECTURE.md](../../../../ARCHITECTURE.md)；Agent 运行时分层见 [../ARCHITECTURE.md](../../ARCHITECTURE.md)。本文件描述模块内部的文件职责、协作协议与数据流。

## 文件职责

### Workflow 与 Agent 循环分层恢复（schema v26 已实施）

根流程、业务子流程和 ReAct 循环各持有运行 ID，父节点按「当前阶段 + 调用位置」查回子节点。每个阶段定义可重复进入的输入、已接纳的结果和业务写入边界；确定性写入必须与阶段推进同事务（`runStageTx` 或 `runStage` 的 `commit`）。每次 ReAct 调用是一个 `react-loop` 子实例，消息与接纳凭据落在该行：提示词未变时续跑，变了换新上下文。阶段枚举、状态机与中断示例见下文，执行状态见[模块进度](PROGRESS.md)；历史设计提案与审核修复记录见 Git 历史。

### 正文五阶段校审与修订版本

`writeChapter` 继续组装写作上下文，生成和续跑统一调用 `revision-review.ts`。该流程使用 v30 的独立校审任务与问题持久化。两次初审对照同一初稿及资料快照，后续阶段读取最新工作稿。两次初审的 schema 与规则按阶段收窄（基础：文本、设定；逻辑：事实、逻辑矛盾、伏笔错误、伏笔未兑现），越界或结构化输出失败时按可解析条目收录并 notify 提示，证据无法核验的条目跳过——单条越界不再中断整章校审。修复和验收分别调用复用的 `runReactAgent`。程序在工具返回时核对锚点、授权范围和验收证据，持久化尝试及工作稿指针，恢复按已记录结果继续。

协议 v7 更新章内进度。正文编辑经 `edit-document-revision` 提交暂存、恢复、放弃和提升请求；章卡按当前版本显示正文与待人工处理项，通过 `document-history` 查看或切回整版。

`DocumentStore` 分配修订号并登记文件。首次生成直接展示初稿，重生成在完成时切换当前版本。每轮验收落一份完整稿并绑定达到修复上限的问题。作者暂存保留当前版，保存修订时同事务提交正文、章节点绑定和作者问题标记——提交时读基版**当前**作者状态，避免暂存后改过的状态被旧快照覆盖。样本存在时，仅对最终版独立评分。历史保存入口 `updateDocumentContent` 与作者修订提交共用同一事务语义（新建人工修订版 + 提升为当前 + 校审写锁），旧的原地覆盖路径已退役。

校审每次保存完整正文时，同事务保存段落索引与问题检查点。修复或验收阶段读不到工作稿时恢复该检查点，回滚未结算补丁对应的业务尝试和结论。执行重试在发出模型请求前记账，用尽后结算为待人工处理。初审去重核对可编辑位置与原文证据的重叠区间，并保留两阶段的指导与验收条件。验收引文带段落归属，复验按实际补丁与引文判断，并独立追加历史记录。

校审任务详情返回 SQLite 中的活动状态。章卡可放弃当前查看的未运行任务，查询命令在同一事务内校验任务 ID 和进程占用，再解除校审写锁。版本与问题记录保留，放弃后的任务行拒绝新进度写入。作者提交暂存时在写锁内以基版最新草稿或定稿状态更新暂存版状态。

两次初审和验收对新组装资料与恢复快照执行同一邻章正文预算。每个邻章正文最多 4,000 字符，包含段序标签与分隔符。超长段从相关词密集的区间取连续原文，无相关词时保留首尾片段。

### 历史实现 · 正文联合审校与段落修订

2026-11-26 接入章节正文生成与重生成。

| 责任位置 | 职责 |
| --- | --- |
| chapter-patch.ts | 从原文建立带版本的段落视图，核对短引、授权目标与修改前原文，生成候选正文及段号映射 |
| chapter-review.ts | 每稿调用一次校审模型，区分三类证据来源，验证结构与原文，计算分项和总判定，复核前一稿的验收条件 |
| chapter-writing-agent/index.ts | 持有已接纳稿/报告与待复核候选；写作模型负责初稿与定点修订；处理两次尝试预算、回退、进度与最终保存 |
| shared/review.ts、protocol.ts 与 headless | 报告携带稿号、问题、短引与通过依据；内部偏移和补丁留在 agent。协议 v4 增加联合审校阶段和处理说明，应用与 agent 同步握手 |
| client 的 chapter-writing 过程卡 | 联合审校期间只显示一次运行状态，返回后展开三项。每条证据展示当轮段号与短引；尝试序号、被退回候选、最终保存的稿号分别标识 |

数据流为初稿 → 带段号的全文联合审校 → 问题证据与可写段 → 局部补丁 → 内存合并 → 整章复核 → 接纳或回退。仅最终选定正文进入现有文件/SQLite 保存路径，候选、引用和段号仅在本次会话使用。缓存断点位于稳定资料末尾，程序控制未修改区字面一致。设计规格与任务验收记录见 Git 历史。

### 现有文件布局

`agents/` 每个 Agent 独占同名目录，入口为 `index.ts`，专属辅助模块与对应测试放在该目录。章节规划（chapter-agent）和正文写作（chapter-writing-agent）职责分开；角色收集（character-agent）和表单润色（character-polish-agent）也分别组织。顶层只保留跨 Agent 的流程编排和公共模块。

```text
apps/agent/src/workflows/
├── index.ts                         # 对外出口，保留 writeChapter / polishCharacter 等函数契约
├── create-novel.ts                  # 新建小说：参数收集、大纲确认入库与收尾
├── plan-act-chapters.ts             # 单幕规划编排：读库、缓存、建章与确认产物入库
├── regen-outline.ts                 # 大纲重生成、版本切换与收尾
├── resume-workflow.ts               # 按根运行 ID 分发到四类编排（不做缓存，断点由实例表承载）；润色返回结果供调用方重发
├── foreshadow-intake.ts             # 大纲/章节规划共用：伏笔入库、角色解析、登场/回收绑定
├── foreshadow-plan.ts               # 伏笔入库/正文上下文共用：幕序、计划解析与安全恢复判断
├── location-intake.ts               # 新建/重生成/章节规划共用：地点去重与确定性入库
├── *.test.ts                        # 顶层编排与公共入库逻辑的测试
└── agents/
    ├── loop-runner.ts               # 业务 Agent 的 ReAct 循环驱动：已接纳先交付、提示词未变则续跑
    ├── worldview-agent/
    │   ├── index.ts                 # 世界观多轮收集、确认门与按反馈修订（submit_worldview / revise_worldview）
    │   └── revision.ts              # 纯函数：反馈短句、批量修改、消息重建与确认视图
    ├── character-agent/
    │   ├── index.ts                 # 角色逐字段收集/确认与最终组装
    │   └── index.test.ts
    ├── outline-agent/
    │   ├── index.ts                 # 大纲生成、角色/地点查询与清单连带确认
    │   └── index.test.ts
    ├── auto-character-agent/
    │   ├── index.ts                 # 根据确认清单自动建角色卡；共享角色去重/逐章清单派生
    │   └── index.test.ts
    ├── chapter-agent/
    │   ├── index.ts                 # 章节规划、登场名单与伏笔计划校验/确认
    │   ├── chapter-cast-intake.ts    # 规划确认及角色建卡后，绑定各章登场角色 ID
    │   ├── foreshadow-refinement.ts  # 恢复时仅细化原空章回收幕，选择真实章并再次确认
    │   ├── index.test.ts
    │   ├── chapter-cast-intake.test.ts
    │   └── foreshadow-refinement.test.ts
    ├── chapter-writing-agent/
    │   ├── index.ts                 # writeChapter：上下文→写作→审校/修订→落盘入库/覆盖
    │   ├── chapter-context.ts       # 本章角色基准/迁移计划、树版本与跨幕前后章上下文
    │   ├── foreshadow-context.ts    # 正文伏笔卡片、登场章正文预算与阶段/最终回收提示
    │   ├── chapter-review.ts        # 一次联合审校、证据验证和通过判定
    │   ├── chapter-patch.ts         # 无损段落索引、结构化补丁和变更映射
    │   ├── index.test.ts
    │   ├── sdk.test.ts              # 独立进程真实 SDK/SQLite，替换 HTTP 边界
    │   ├── chapter-context.test.ts
    │   ├── foreshadow-context.test.ts
    │   └── chapter-review.test.ts
    └── character-polish-agent/
        ├── index.ts                 # polishCharacter：表单+世界观单轮润色，不自动入库
        └── index.test.ts
```

> 命名辨析：本目录 `agents/` 是业务 subAgent；兄弟层 `src/agents/react.ts` 是跨模块复用的通用 ReAct 运行器（底层设施），二者不是同一层。

## 文件归属依据（2026-11-09）

| 文件 | 功能与实际服务范围 | 归属 |
| --- | --- | --- |
| `chapter-cast-intake.ts` | 仅由 planActChapters 在章节规划确认、角色建卡后回填各章登场角色 | `agents/chapter-agent/` |
| `foreshadow-refinement.ts` | 仅用于章节规划恢复，依赖同一 Agent 的规划类型与伏笔校验，补齐原回收幕的真实章选择 | `agents/chapter-agent/` |
| 原 `write-chapter.ts` | 独立正文模型调用，初稿→联合审校→最多两次局部修订→写文件与入库/覆盖 | `agents/chapter-writing-agent/index.ts` |
| `chapter-context.ts` | 仅供正文写作链路：角色基准与迁移阶段、版本/章序解析、前后章预算回退 | `agents/chapter-writing-agent/` |
| `foreshadow-context.ts` | 仅供正文写作和其内容审校：伏笔登场/回收卡片、历史正文与回收阶段提示 | `agents/chapter-writing-agent/` |
| `chapter-review.ts` | 仅供正文写作循环：内容、文风与自洽联合审校、阈值判定与复核 | `agents/chapter-writing-agent/` |
| 原 `polish-character.ts` | 独立角色表单润色入口；不调用角色逐字段收集 Agent，不直接改基准卡 | `agents/character-polish-agent/index.ts` |
| `foreshadow-intake.ts` | 新建小说、大纲重生成、章节规划共用，章节登场角色绑定也复用其名字解析 | 顶层公共模块 |
| `foreshadow-plan.ts` | 伏笔入库和正文伏笔上下文共用，支持跨幕计划与安全恢复 | 顶层公共模块 |
| `location-intake.ts` | 新建小说、大纲重生成、章节规划共用地点去重/入库 | 顶层公共模块 |
| `resume-workflow.ts` | 按根运行 ID 分发到四类编排；不接受调用方另指定目标 | 顶层基础编排 |
| `create-novel.ts` / `plan-act-chapters.ts` / `regen-outline.ts` | 组合 Agent、状态库及公共入库步骤，负责跨组件业务事务 | 顶层业务编排 |

迁移同时移动原测试、修正子进程 eval 内导入和基于 import.meta.url 的 cwd，`workflows/index.ts` 对外导出名及 headless 模式保持。公共伏笔/地点模块不归入某一个 Agent，避免其他流程依赖无关 Agent 的内部实现。

## 依赖边界

- `create-novel.ts` → `ai`（generateObject）、`providers/`（model）、`ui/`（UiChannel：全部提问 / 确认 / 展示的唯一出口）、`@novel/shared`（schemas）、`state/`（types / id / memory-store / novel-store / character-store / worldview-store / outline-store / foreshadow-store / location-store）、本模块 `agents/`（createOutline + auto-character-agent 的 autoCreateCharacters / filterNewCharacters）、`foreshadow-intake.ts`（plantOutlineForeshadows 大纲伏笔挂幕入库）与 `location-intake.ts`（filterNewLocations + plantNewLocations 新增地点确定性入库，置于角色自动入库之前）——大纲只入库不落文件（theme 随确认回填 novels 行），不依赖 `output/`
- `plan-act-chapters.ts` → `ui/`（UiChannel 注入）、`state/`（novel-store——theme / narrativePov 自 novels 行读取 / outline-store / worldview-store / character-store / foreshadow-store——`listUnboundByAct` 回传本幕未绑伏笔——location-store——list_locations 工具与地点入库）、`@novel/shared`（Outline 类型——自动创建的伪 Outline 上下文）、本模块 `agents/`（planChapters + auto-character-agent 的 autoCreateCharacters / filterNewCharacters / collectChapterCharacters）、`agents/chapter-agent/chapter-cast-intake.ts`（bindChapterCasts 各章登场名单名字→ID 回填绑定）、`foreshadow-intake.ts`（plantChapterForeshadows 新伏笔入库与既有未绑伏笔绑定登场章）与 `location-intake.ts`（章节规划新增地点确定性入库）——不直接触碰 `ai` / `providers/`（模型调用都在章节 Agent 内）；store 可注入（缺省默认 SQLite store，测试替换）
- `regen-outline.ts` → `ui/`（UiChannel 注入）、`state/`（novel-store / worldview-store / character-store / outline-store / foreshadow-store / location-store）、本模块 `agents/`（createOutline + auto-character-agent 的 autoCreateCharacters / filterNewCharacters）、`foreshadow-intake.ts`（plantOutlineForeshadows 新版大纲伏笔挂接新版幕入库）与 `location-intake.ts`（新版大纲新增地点确定性入库，地点只增不改）——不直接触碰 `ai` / `providers/`；store 可注入（缺省默认 SQLite store，测试替换）
- `agents/character-polish-agent/index.ts` → `providers/`（model——单轮 generateObject，无 ReAct Agent）、`ui/`（UiChannel 注入）、`state/`（novel-store / worldview-store / character-store）；store 可注入（缺省默认 SQLite store，测试替换）
- `agents/chapter-writing-agent/index.ts` → `ai`（generateText 初稿 / generateObject 段落补丁）、`providers/`（writing-model getWritingModel——写作模型，非 Agent 会话模型；review-model getReviewModel——校审模型缺省实例，REVIEW_MODEL_* 三项齐全启用独立校审、未配齐回落 agent-model model；writing-prefs resolveSystemWritingPrefs——系统级写作偏好环境变量读取，Options.systemWritingPrefs 可注入替身）、`@novel/shared`（resolveChapterLength / resolveStylePassScore 生效值解析纯函数）、`ui/`（UiChannel 注入）、`state/`（novel-store / outline-store / worldview-store / character-store / document-store / style-reference-store / foreshadow-store / migration-store）、`output/`（document-writer 正文落盘与登场章/上一章正文读取 + outline-writer OUTPUT_DIR）、本模块 `agents/chapter-writing-agent/foreshadow-context.ts`（本章伏笔 prompt 块）、`agents/chapter-writing-agent/chapter-context.ts`（角色状态与迁移阶段 + 跨幕前后章）与 `agents/chapter-writing-agent/chapter-review.ts`（联合审校 + 判定 + 审校与补丁共用的资料组装）；model / reviewModel / onProgress / outputDir / systemWritingPrefs 与各 store 可注入（缺省 getWritingModel() + review-model getReviewModel() + 不回调 + NOVEL_OUTPUT_DIR + resolveSystemWritingPrefs() + 默认 SQLite store，测试替换）
- `agents/chapter-writing-agent/chapter-review.ts` → `ai`（generateObject / ModelMessage）、`zod`、`@novel/shared`（问题字段与对外 ReviewReport）；一次 `generateObject`（`reviewSchema`，schemaName `chapter_joint_review`）同时返回 content / consistency 问题列表与 style 段，不再有分阶段 schema 或多次请求。Claude 资料块显式 cacheControl；评分/类别经代码守卫再转换为既有报告。小说/部/幕、角色/迁移与写作同源，LanguageModelV4 / onProgress 注入，无 channel / store 依赖。
- `agents/chapter-writing-agent/chapter-context.ts` → `@novel/shared`（character-migration 的字段读写与 applyCharacterField、CHARACTER_FIELD_SPECS、outline-order 的 buildChapterOrder）、`state/`（character-store / migration-store / outline-store / document-store——类型导入）、`output/`（document-writer readDocumentArtifact 读上一章正文）；纯函数、零 LLM、不经 UiChannel，不入 index.ts 出口
- `agents/chapter-writing-agent/foreshadow-context.ts` → `state/`（outline-store / character-store / document-store / foreshadow-store——类型导入）、`output/`（document-writer readDocumentArtifact 读登场章正文）、公共 `foreshadow-plan.ts`（recoveryActIds 兼容读取回收幕）、同目录 `chapter-context.ts`（resolveChapterTreePosition 目标章所属树版本与全局章序——最终回收判定、回收组排序与既往回收章筛选）；纯函数、零 LLM、不经 UiChannel
- `agents/{worldview,character,outline,chapter,auto-character}-agent/index.ts` → `ai`（tool）、`zod`、`src/agents/`（runReactAgent）、`tools/`（ask-user 工厂，经注入的 channel 提问）、`ui/`（UiChannel 注入：确认门携带结构化视图）、`@novel/shared`（schemas）、`state/types`（仅 outline-agent 需要 NovelParams 类型）、`state/character-store`（outline-agent 与 chapter-agent 的 list_characters 角色库查询、auto-character-agent 的 save_character 入库依赖，可注入、缺省默认 SQLite store）
- 下层不得反向依赖本模块；`createCharacter` 目前仅供模块内编排使用，未入 `index.ts` 出口
- `CreateNovelOptions` 注入 `channel`（必填）与 `store / characterStore / worldviewStore / novelStore / outlineStore / foreshadowStore`，store 缺省用内存 state store + 各默认 SQLite store（测试与未来换实现不改编排代码）
- `PlanActChaptersOptions` 注入 `channel`（必填）+ `novelId / actNodeId` 与 `novelStore / outlineStore / worldviewStore / characterStore / foreshadowStore`（缺省默认 SQLite store）
- `RegenOutlineOptions` 注入 `channel`（必填）+ `novelId` 与五个 store（缺省默认 SQLite store）

## 主工作流数据流（createNovel）

1. **ID 与初始化**：调用 Agent 前确定小说 ID、建立 novels 行和持久化运行记录；恢复按缓存步骤重建内存 state。已完成运行直接返回缓存结果，已有 outlined 状态仍须补完 pending 运行收尾
2. **命名（可选）**：`channel.askText`（optional），跳过则大纲确认后以大纲标题回填
3. **novels 名称回填**：行已在第一条提问前建立，用户命名（如有）在此单独保存，先于角色/世界观入库
4. **【1/4】创作条件**。顺次收集类型、叙事视角、受众多选与补充，随后提交汇总确认。作者修改类型时重新分析受众，修改受众时复用当前类型的候选。
5. **【2/4】世界观**。收集自由描述并多轮确认；`submit_worldview` 携带视图请作者确认，拒绝时经 `revise_worldview` 按反馈逐字段修订（短句序号核对、禁忌序号加原文校验），确认后入库。
6. **【3/4】角色**。逐卡确认后增量入库，至少一名角色的叙事定位含「主角」。姓名字段和整卡确认前都读取本书角色库查重，重名时由作者为新卡另取姓名，详见[同名角色与恢复](#同名角色与恢复)。
7. **【4/4】核心冲突**。模型整理作者输入，展示由来、影响与理想解决结果。作者可重新输入，确认后入库。
8. **state 落 params**。读取库内创作条件和当前角色卡，与大纲工具 `list_characters` 同源，更新状态为 gathering。
10. **幕数与部数**：`askInt` 幕数（3-20，回车默认 5）→ `askInt` 部数（1~幕数，回车默认 1）
11. **大纲**：`createOutline(params, { novelTitle, actCount, partCount, novelId, characterStore, locationStore }, channel)`（大纲 Agent 配 `list_characters` 角色库查询工具与 `list_locations` 地点库查询工具；save_outline 结构化入参附 newCharacters 新增角色清单、newForeshadows 伏笔清单与 newLocations 新增地点清单——项内名字 / 表面行为 / 名字不得重复，随大纲进确认门连带确认）→ `channel.present(outline full)` 两级完整展示 → `saveOutlineTree` 整树事务入库（部根节点 / 幕子节点，version=1/当前/planned，梗概与关键情节点随节点入列——供写作期按幕内容生成章节大纲）→ state 收尾与回填（status → outlined；`novelStore.updateNovel`——未命名时 name = outline.title，description = outline.logline，theme = outline.theme ?? null）→ **新增地点确定性入库**（置于角色自动入库之前——毫秒级同步代码先行即「与角色同批次」，不并行避免 notify 交错）：`filterNewLocations` 兜底 diff（剔除库内已有名 / 去重 / 空名剔除，空清单跳过）→ `plantNewLocations`（`location-intake.ts`）逐条 addLocation（name + description）并 notify「✨ 地点已入库：…」+ 汇报名单 → **新增角色自动入库**：`filterNewCharacters` 兜底 diff（trim 全等剔除库内已有名、清单内同名去重保留首个、空名剔除——不信任模型的「新增」判定），空清单跳过（零 LLM 调用），非空经 `autoCreateCharacters` 依据世界观与大纲自动填充角色卡逐张入库（notify 通报进度与名单）。auto 块置于收尾回填之后；其抛错时主运行仍标为失败，恢复复用已确认大纲、剔除已入库角色并继续伏笔收尾；随后**伏笔清单挂幕入库**（置于角色自动入库之后——伏笔清单可能引用本轮自动入库的新角色，服务角色 ID 需角色先入库）：非空时 `plantOutlineForeshadows`（`foreshadow-intake.ts`）确定性创建（幕名→当前版本幕节点、回收幕名→回收幕节点（漂移不阻塞伏笔入库仅留空警告）、服务角色名→角色 ID，未匹配逐条跳过并 notify `⚠️ 伏笔跳过…` 警告不阻塞其余条目），notify「✨ 本次大纲伏笔已入库 N 处（M 处因幕名/角色名未匹配跳过）」，空清单跳过
12. **收尾**：notify 引导从书库幕节点「规划本幕章节」手动发起——大纲确认后会话即结束（run_finished），不自动规划章节（2026-09-25 起，决策见根 DECISIONS）

## 单幕章节规划数据流（planActChapters）

客户端幕节点卡「规划本幕章节」入口（headless `plan-chapters <novelId> <actNodeId>` 模式）触发的独立会话，与 createNovel 共用章节 Agent 与入库函数：

1. **前置校验**（可读错误，协议入口转 fatal error）：`novelStore.getNovel` → 幕节点存在 / 同小说 / 类型 act → 幕 summary 与 keyPlotPoints 非空（旧数据缺内容拒绝）→ `getOutlineNode(parentId)` 得所属部 → 在 context 阶段扫描当前版本全书重名幕和各幕内重名章，有歧义时在 Agent 启动前列出冲突并中止 → 首次规划要求无 chapter 子节点，恢复已有运行则验证已缓存的章节点及原大纲版本（不重新建章）→ `worldviewStore.getWorldview` 有记录（世界观已确认——自动创建新角色需要世界观依据，前置拒绝避免「确认入库后才发现无法自动创建」的中间态，对齐 regen-outline / write-chapter 校验惯例）
2. **上下文组装（全取自库）**：novels.name / description（书名 / logline）+ 部名 / 部梗概 + 幕名 / 幕梗概 / 情节点 + 角色库已有角色行（名 + 叙事定位，随 `planChapters` 第三参注入——与 list_characters 工具同源）+ 本幕「未绑登场章」的伏笔清单行（`foreshadow-store.listUnboundByAct`，随第三参 `unboundForeshadows` 注入、prompt 以「序号. 表面行为——隐藏真相」带出，无则不带）；theme 自 novels 行读取（theme 列——大纲确认后回填，NULL 未采集省略）
3. **复用 `planChapters`**（save_chapters 确认门循环：`saveChaptersInputSchema` 结构化入参 = 规划本体含逐章登场清单（每章至少 1 人、章内名字不重复）+ newForeshadows 新伏笔清单（登场章名，表面行为不得重复）与 foreshadowBindings 绑定指令（回传清单序号 + 登场章名，序号不得重复），确认视图连带展示逐章登场名单与「✨ 本次规划新增角色（确认后自动入库）」——新增角色由 execute 内对角色库派生「✨ 本次规划新增伏笔（确认后自动入库）」「🔗 伏笔绑定（确认后生效）」，拒绝规划即连带作废清单；系统提示约束概述尽量点名出场角色、体现伏笔表面行为）→ `saveChapters` 幕下批量建章 → notify 入库统计；阶段通知 `chapter`
4. **新增地点确定性入库与新增角色自动入库**（确认入库后）：**地点先行**——`filterNewLocations` 兜底 diff（剔除库内已有名 / 去重 / 空名剔除，空清单跳过）→ `plantNewLocations`（`location-intake.ts`）逐条 addLocation（name + description）并 notify（置于角色自动入库之前——同大纲流程语义）；随后登场角色处理：`collectChapterCharacters`（逐章登场清单→幕级并集，跨章同名保首个 role）+ `filterNewCharacters` 对角色库兜底 diff 派生「本次规划新增角色」（空派生跳过、零 LLM 调用）；非空 notify「✨ 本幕规划引入了 N 个新角色，正在自动填充角色卡并入库…」→ 组「部/幕」两级伪 Outline（结构匹配 Outline，章不进——规划产物与章节点结构不变）+ `extraContext`=本次规划的章节列表全文（每章行带登场名单），经 `autoCreateCharacters` 以世界观逐卡入库 → 汇总 notify「✨ 本次章节规划新增 N 个角色已自动入库：<名单>」；随后**各章登场角色绑定回填**（置于建卡之后、伏笔之前——名单含本轮新入库角色）：`bindChapterCasts`（`agents/chapter-agent/chapter-cast-intake.ts`）把逐章登场名单名字→ID（resolveCharacterIds）解析后经 setChapterCharacters 单事务回填章节点 character_ids，notify「🎭 正在绑定各章登场角色（N 章）…」+「✨ 各章登场角色已绑定：N 章共 M 人次」；随后**伏笔处理**（置于角色自动入库之后——新伏笔的服务角色名可能引用本轮自动入库的新角色）：`plantChapterForeshadows`（`foreshadow-intake.ts`）确定性执行——newForeshadows 新伏笔带登场章（章名→本次规划章节点）与幕归属（act_node_id 挂本幕）入库；foreshadowBindings 把回传清单中的未绑伏笔按 1-based 序号 patch `appear_chapter_id` 到登场章（对称校验：已有回收章时登场须更早——`buildChapterOrder` 全书章全局序）；foreshadowRecoverBindings 把「本幕待回收」清单（`listUnrecoveredByAct`：回收幕=本幕且回收章未绑，随章节 Agent 第三参注入、prompt 带登场章信息回传）伏笔 patch `recover_chapter_ids` 到回收章（同伏笔多条合并=多步回收；登场未绑 / 回收不晚于登场跳过警告）；章名 / 服务角色名未解析、序号越界逐条跳过并 notify 警告（不阻塞其余条目），notify「✨ 本次规划伏笔入库 N 处、绑定 M 处、回收绑定 K 处（X 处未匹配跳过）」；run_finished 携带小说 ID 供客户端刷新详情（新角色随详情可见）

## 章节正文生成数据流（writeChapter）

客户端章节点卡「✍️ 生成本章正文」/「🔄 重新生成」入口（headless `write-chapter <novelId> <chapterNodeId>` 模式）触发的独立会话，不走 ReAct Agent——无确认门（确认在客户端：重生成经 ChapterRegenDialog 弹框确认覆盖；流程两者完全一致——生成 → 联合审校-修订循环 → 落盘入库）：

1. **前置校验**（可读错误，协议入口转 fatal error）：小说存在 → 章节点存在 / 同小说 / 类型 chapter → summary 非空（旧数据缺概述拒绝）→ 所属幕与部节点存在 → worldviews 有记录（世界观已确认）；已有正文不再拒绝——getDocumentByChapter 有行即 isRegen（notify「🔄 重新生成中（将覆盖现有正文）」）
2. **上下文组装（全取自库；`index.ts` 拼成单条 user message 经 `generateText` 提交，无 system prompt）**：【小说】书名 / logline（novels.description）/ 叙事视角（novels.narrative_pov，未采集零注入——随块要求正文全程保持该视角、人称与信息范围不漂移）+ 【世界观】worldview JSON（地理位置 / 架空属性 / 现实映射 + 禁忌）+ 登场角色（`buildCharacterStateContext`——按章节点 character_ids 绑定收窄；未绑定（null，17 版前旧章）或绑定角色全不在库时回退全库注入并 notify「🎭 本章未绑定登场角色（旧数据）」，无角色时写「（暂无入库角色）」）：本章角色完整参考（全部已设定字段，人物属性与作者创作指导分开，基准叠加同大纲版本已确认的已结束迁移）+ 已结束迁移历史 + 本章变化计划（进行中 / 本章完成——创作计划而非已发生事实；草案、取消与未来迁移不注入）+ 部名与部梗概 + 幕名与幕梗概及关键情节点（**仅所属部 / 幕，不注入全书大纲**）+ 本章名与概述 + 全书章序紧邻前后章（可跨幕，`buildNeighborChapterContext`——上一章概述 + 正文：已生成且不超过 PREVIOUS_CHAPTER_PROSE_BUDGET=8000 字符整条注入，未生成 / 缺失 / 超预算只给概述、不截断；下一章只取概述）+ **本章绑定伏笔**（可选增强——`buildChapterForeshadowContext`：登场注入卡片；回收组按登场章全局章序升序注入卡片 + 登场章上下文（正文优先、FORESHADOW_PROSE_BUDGET=8000 预算内整条注入，未生成/文件缺失/超预算降级该章概述）+ 多步回收既往回收章概述；同章种收只归回收组标「登场于本章」；【本章伏笔】块插【下一章】块后【参考文风】前，写作要求条件附加编号顺延，生成前 notify「🔮 本章伏笔：登场 N 条、回收 M 条（X 条降级）」；无绑定伏笔零注入零通知）+ 参考文风（可选增强，不新增校验分支——style-reference-store 按启用过滤，非空在 prompt 尾部插【参考文风】段（位于【本章伏笔】块（如有）之后、写作要求之前——不把核心叙事上下文推远，且紧邻风格指令）（每条「（名字）\n内容」）并在写作要求附模仿条（模仿叙事语言 / 句式节奏 / 描写风格，不抄袭具体情节与专有名词），生成前 notify「🖋️ 本次参考文风：名单」；无启用文风零注入零通知）+ 写作要求（固定 5 条：不偏离概述 / 承接上章并为下章留衔接 / 场景化叙述 / 遵守世界观禁忌 / 篇幅约 X~Y 字——生效值按小说级 > 系统级 > 内置默认解析，篇幅仅为 prompt 约束、保存时无字数硬校验；条件附加条按有无顺延编号：有迁移计划时「按【本章角色变化计划】推进、不提前呈现目标状态」、有伏笔时「登场按注意度显隐、最终回收须在本章揭露」、有文风时「模仿参考文风」；末条固定「只输出正文文本」）；小说类型 / 受众 / 核心冲突 / 主题、地点库，以及上一章与伏笔登场章以外的章节正文均不注入
3. **联合审校与修订**：初稿由 `generateText` 生成。 `chapter-review` 向校审模型提交静态资料和当前完整稿件，核对结构、原文短引和目标位置。文风看措辞、节奏和描写三维，按宽松档位取可评分项平均。若有局部修法，写作模型最多两次返回 `chapter_paragraph_patch`。每份合并稿整章复核，并附待验收条件和原段与新段的映射。新增或疑似新增硬错时回到修前稿；重复、未授权、陈旧或无差异补丁不产生新稿。结束时保存最后已接纳的稿件与该稿报告。审校与补丁的资料经 `buildReviewMaterials` 取同一份小说行 / 世界观 / 所属部幕 / 本章概述 / 角色与伏笔 lines（文风样本审校带、补丁仅在本轮含文风问题时带）——**不含前后章与篇幅要求**；补丁请求另带授权目标、问题清单、证据段与目标段前后各一段及上一轮失败原因，不见整章。
4. **元数据入库绑定**：onProgress(saving，附最终报告) → 正文落盘（<小说ID>/部名/章名层级，同名章冲突 -N 后缀不覆盖；写失败包「输出目录不可写」上下文直达 fatal error），文件先落、库后入，库失败回滚删文件 → 元数据单事务入库（file_path 绝对路径 + 字数，内容不进库）+ 章节点回写 document_id 并置 status=completed——首次生成走 `saveChapterDocument`，isRegen 走 `replaceChapterDocument` 覆盖替换（删旧行插新行），事务提交后清理旧正文文件（新旧路径相同跳过防误删、幂等容忍缺失）→ notify 保存路径与字数；run_finished 携带小说 ID 供客户端刷新详情（headless 把 onProgress 映射为 write-progress 协议消息；审校优先独立校审模型、未配齐回落 Agent 会话模型，会话始终要求 AGENT_MODEL_API_KEY）；大纲重生成只降级归档章节点，documents 行与正文文件保留（旧正文与归档章的关联留存）

正文的人工状态由 `DocumentStore` 按正文 ID 读写。首次保存与成功重生成得到新的正文 ID，默认草稿。重生成失败时原正文和人工状态一起保留。大纲归档保留关联的旧正文及其状态。

## 大纲重新生成数据流（regenerateOutline）

客户端「📖 大纲」组头刷新按钮经警告弹框确认后（headless `regen-outline <novelId>` 模式）触发的独立会话，与 createNovel 共用大纲 Agent 与确认门（决策见根 DECISIONS）：

1. **前置校验**（可读错误，协议入口转 fatal error）：小说存在 → worldviews 有记录（世界观已确认）→ characters 至少一行
2. **数量表单**：`askInt` 幕数（3-20 默认 5）→ `askInt` 部数（1~幕数 默认 1）——「章节的数量由用户填写表单获取」的落点，各部幕数由模型分配
3. **复用 `createOutline`**（入参仅 worldview + characters，不喂旧大纲；save_outline 确认门：预览-反馈-调整循环，newCharacters 新增角色清单与 newForeshadows 伏笔清单随大纲连带确认）→ `saveOutlineTreeNewVersion` 单事务版本切换（旧当前行含章全部降级归档、新树 max+1 当前）→ `novelStore.updateNovel` 回填 description（logline）与 theme；阶段通知 `outline`
4. **新增角色自动入库**：同 createNovel 收尾动作——`filterNewCharacters` 对新版大纲清单兜底 diff（剔除库内已有名；空清单跳过、零 LLM 调用）→ `autoCreateCharacters` 依据世界观与新版大纲自动填充角色卡逐张入库（清单已在确认门连带确认过，写库前透明可拦截）
5. **伏笔清单挂接新版幕入库**：同 createNovel 收尾动作——`plantOutlineForeshadows` 对新版大纲 newForeshadows 清单确定性创建（幕名取当前版本树即新版幕节点、服务角色名→角色 ID，未匹配跳过并警告；置于角色自动入库之后）；**旧伏笔行保留不动**（regen 只降级大纲节点，旧伏笔 act_node_id 指向已降级旧幕、悬挂但无害——`listUnboundByAct` 按当前 act 查询天然不回传旧版伏笔，决策见根 DECISIONS）

入库时机小结：novels 初始化即建（先于其余表）｜worldviews 确认后 upsert（确认门：`submit_worldview` 携带视图；拒绝时 `revise_worldview` 按反馈逐字段修订，短句编号与禁忌序号随被拒结果回传）｜characters 每卡确认后增量｜outlines 大纲确认后整树事务入库——首版走 saveOutlineTree（version=1），重新生成走 saveOutlineTreeNewVersion（旧树与旧章降级归档、新树 max+1 当前；梗概与关键情节点随节点入列，keyPlotPoints 仅幕节点；title/logline/theme 回填 novels 行——大纲 JSON 产物已退役不再落盘；客户端浏览读 outlines 表节点）｜chapters 章节规划确认后幕下事务批量入库（saveChapters，概述随节点入列；各章登场角色 ID 绑定在建卡后经 setChapterCharacters 单事务回填 character_ids——null=未绑定旧章，正文生成回退全库注入；仅客户端单幕规划会话调用——新建小说流程不自动规划章节；随旧版降级归档、绑定随行保留）｜章节规划新增角色（逐章登场清单派生）：chapters[].characters 随规划进确认门连带确认（确认视图 newCharacters 由 `collectChapterCharacters` + `filterNewCharacters` 派生——所见即入库所得，顶层清单已取消），确认入库后编排层同函数派生 → `autoCreateCharacters`（世界观 + 部/幕伪 Outline + `extraContext` 章节列表全文含登场名单）自动填充角色卡入库——无确认门（清单已在规划确认门过目），逐卡 notify 通报，version=1 入 characters 表；planActChapters 会话收尾动作与大纲两流程一致，空派生跳过（零 LLM 调用）｜documents 章节正文由 writeChapter 会话生成后**先落文件**（<输出目录>/<小说ID>/<部名>/<章名>.md，人类可直接阅读编辑；顶层即小说创作 ID——改名零文件联动）**再登记元数据**（file_path 绝对路径 + 字数；历史旧行可能存相对路径由读取层兼容解析）并绑定章节点（一章一份，已有正文经重新生成覆盖替换——同事务换库行、提交后清理旧文件；随小说级联删除并清理文件；大纲重生成只降级归档章节点、正文行与文件保留——旧正文与归档章的关联留存）｜大纲新增角色（newCharacters）：清单随大纲进确认门连带确认，编排层 `filterNewCharacters` 兜底 diff（剔除库内已有名 / 去重 / 空名剔除）后经 `autoCreateCharacters` 自动填充角色卡入库——无确认门（清单已在大纲确认门过目），逐卡 notify 通报，version=1 入 characters 表；createNovel 与 regenerateOutline 两流程收尾动作一致，空清单跳过（零 LLM 调用）｜locations 地点：随大纲（新建 / 重生成）与章节规划确认门连带确认（save_outline / save_chapters 附 newLocations——名字 + 一句话定位），确认入库后（角色自动入库之前）经 `location-intake.ts` 确定性入库（filterNewLocations 兜底 diff + plantNewLocations 逐条 addLocation，无 LLM 调用）；重生成地点只增不改，旧地点保留不动｜foreshadows 伏笔：随大纲 / 规划确认门连带确认（save_outline 附 newForeshadows 挂幕+可选回收幕、save_chapters 附 newForeshadows 登场章 + foreshadowBindings 登场绑定 + foreshadowRecoverBindings 回收绑定指令），确认入库后（角色自动入库之后）经 `foreshadow-intake.ts` 确定性入库——createNovel / regenerateOutline 走 plantOutlineForeshadows 挂幕与回收幕（regen 挂接新版幕节点、旧伏笔行保留不动）、planActChapters 走 plantChapterForeshadows（新伏笔带登场章与幕归属、既有未绑伏笔按绑定指令 patch appear_chapter_id（对称校验）、本幕待回收伏笔按回收绑定指令 patch recover_chapter_ids（多步回收合并））——无 LLM 调用，幕名 / 章名 / 角色名 / 序号未匹配或顺序不满足逐条跳过并 notify 警告，回收状态仍手动维护；客户端编辑表单手动规划回收章（全书章序过滤，登场未绑禁用）｜style_references 参考文风：不走创作流、无确认门——客户端结构树「🖋️ 文风」组经 query CLI 三命令（add-style / update-style / delete-style）直写库（内容 TEXT 直接进库不落文件，enabled 控制正文生成注入），writeChapter 生成时按启用过滤注入（无启用文风零注入）｜NovelState 仍为内存态。

## subAgent 协作协议（确认门四 Agent 共性，auto-character-agent 例外见末条）

- **执行活动（2026-11-09）**：世界观、角色、大纲、自动角色补全入口传 activity 配置给通用 ReAct 运行器；createNovel 的受众分析与冲突归一化经 runAgentActivity 报告单轮模型活动。UiChannel 可选 activity 出口仅用于观察，确认门和原有消息缓存/落库语义保持；协议 v3、工具 ALS 提问归属与客户端工作台说明见根 ARCHITECTURE.md「新建小说卡片工作台」。
- **终态工具模式**：`submit_worldview` / `submit_character` / `save_outline` / `save_chapters` 的 `inputSchema` 即结果 schema，execute 闭包记录结果，`isDone` 判定终态；终态未达成时抛错（带 stepCount 与最后输出）。结构化组装一律由代码完成（assembleCharacter / schema.parse），杜绝模型在提交时改写数据。世界观另有批量修订工具 `revise_worldview`：execute 内二次校验整批修改（字段与操作匹配、禁忌序号加原文定位、新增查重），整批成功或整批拒绝。
- **停止策略**（见根 ARCHITECTURE「ReAct 终态工具模式」）：终态工具都内含用户最终确认、可能被拒需继续修订（worldview / character / outline / chapter），一律不设 stopTool，`isDone` 判定 + `maxSteps` 兜底（worldview 24，character 30，outline / chapter 12）+ `continuationHint` 续跑提示。
- **确认视图原子出现**：字段摘要、角色卡汇总、大纲草稿（含新增角色清单）、章节规划一律作为 `channel.askConfirm` 的 view 载荷与提问原子绑定（并发工具调用时按通道串行化依次呈现），禁止先展示再问
- **用户终止约定**　`ask_user` 在 EOF 时抛出中止，工作流保留最后一个完整轮次，从该断点恢复提问。世界观在作者点确认时写入带格式标记的接纳凭据；升级前按旧语义写入的无标记凭据恢复时不交付。草稿由工具结果携带的快照重建（`worldview-agent/revision.ts` 的 `rebuildLoopState`，取版本号最大者）；本机 ai 7.0.142 默认并发执行同一步的工具调用，确认进行中的 `revise_worldview` 与第二次提交直接拒绝。
- **确认循环**：用户给出修改意见 → 工具返回 `{ ok: false, feedback }` → 模型按反馈处理后重新调用终态工具，直到确认。世界观拒绝时额外返回按标点切分的短句序号与草稿快照：修改逐条引用短句、提交前核对每个短句都被处理或标为无需修改。步数用尽由代码兜底出确认卡；反馈仍有未处理项时，卡片列出「仍未处理的反馈」并在确认文案中给出数量，避免确认即静默丢弃。
- **例外（auto-character-agent）**：无人值守——无确认门（清单已在大纲确认门连带确认）、不配 ask_user；`save_character` 为「多终态工具」（每卡调用一次），不能设 stopTool（hasToolCall 首次调用即停），`isDone` 按清单数量判定 + maxSteps=4+清单×2 兜底；execute 内三重守卫（清单外角色 / 重复保存 / 库内同名）返回 `{ ok: false, note }` 要求模型自行修正重试

## 测试

模块内测试两层：单测聚焦**可脱离 LLM 的纯函数**——字段协议（`FIELD_SPECS` 完整性、`missingRequiredFields`、`assembleCharacter` 过 schema）、大纲结构校验（`outlineSchemaFor` 恰好 M 部共 N 幕；`saveOutlineInputSchemaFor` 新增角色清单合规通过 / 项内字段空串拒绝 / 清单内名字重复拒绝 / 部幕强校验仍生效）、章节规划入参校验（`saveChaptersInputSchema`：规划 + 新增角色清单均合规通过且空清单合法 / newCharacters 缺失或项内字段空串拒绝 / 清单内名字重复拒绝 / 章节数量约束 1~12 不回归）地点入库（`location-intake.test.ts`：filterNewLocations 库内同名剔除 / 清单去重 / 空名剔除 / 空清单；plantNewLocations 入库与 notify、空清单零调用）；与角色自动创建（`filterNewCharacters` 剔除库内已有名与去重、空清单透传；`autoCreateCharacters` 经 mock ai 全清单入库含守卫拒绝后修正、maxSteps 耗尽抛可读错误且已入库卡保留；`extraContext` 传入时进 prompt、不传不出现）；伏笔入库（`foreshadow-intake.test.ts`：`resolveCharacterIds` trim 全等 / 未解析名单 / 重复幂等；`buildChapterOrder` 部→幕→章展开；大纲路径幕未匹配与服务角色全失败跳过、部分失败剔除并警告、回收幕匹配挂幕与漂移留空警告；章节路径新伏笔带登场章与幕入库、绑定序号越界 / 章名未匹配跳过、合法绑定 patch appearChapterId（含对称校验）、回收绑定成功与多步回收合并 / 越界 / 章名漂移 / 登场未绑 / 顺序不满足跳过）；`create-novel.test.ts` / `plan-act-chapters.test.ts` / `regen-outline.test.ts` / `agents/character-polish-agent/index.test.ts` / `agents/chapter-writing-agent/index.test.ts` 为**全流程 / 会话集成测试**——mock `ai` 模块（generateObject 返回 fixture、generateText 按脚本逐轮执行工具 execute）+ `FakeChannel` 脚本化应答 + 临时 SQLite，不依赖真实 LLM 验证全链路：create-novel 全流程至大纲入库（theme 回填 novels 行、不再落 JSON）、新增地点确定性入库（先于角色）与新增角色自动入库（清单角色入库 / 库内已有名被兜底 diff 剔除零调用 / 空清单跳过；章节规划已不在新建流程内）与伏笔挂幕入库；plan-act-chapters 含六类前置校验（小说不存在 / 异小说 / 非幕 / 旧数据缺内容 / 已有章节 / 世界观未确认）、成功路径断言确认视图与新增角色自动入库、空清单跳过（零 LLM 调用）与确认门中止，及本幕未绑伏笔回传与确认后新伏笔入库 / 既有伏笔绑定登场章 / 本幕待回收伏笔绑定回收章（prompt 清单与落库断言）、新增地点确定性入库（库内同名剔除、先于角色）、本幕无伏笔且规划未引入时跳过伏笔处理（零额外调用）；regen-outline 断言新版本入库（旧树旧章降级归档 / description 与 theme 回填）、确认循环（拒绝→反馈→再确认）与三类前置校验，及新版清单地点确定性入库（地点只增不改）与角色自动入库、伏笔挂接新版（第 2 版）树的幕节点而非旧版归档节点；write-chapter 断言文件落盘层级与内容（临时 output 目录注入）、元数据绑定（document_id 回写 + status=completed）、同名冲突后缀 / 库失败回滚删文件 / prompt 上下文（登场角色按章绑定收窄与未绑定回退 / 迁移计划与审校同源 / 叙事视角 / 跨幕上一章正文与超预算回退概述）与前置校验 / 写作模型未配置回落 Agent 模型 / 空正文拒绝，及缺省校审模型解析（REVIEW_MODEL_* 三项齐用独立校审模型、任一未配置回落 Agent 会话模型单例），及参考文风注入四态（无启用文风零注入零通知 / 启用样本段落位置与模仿要求与名单通知 / 全停用同无文风 / 混合只注入启用条）与本章伏笔注入三态（无绑定零注入零通知且写作要求编号不变 / 登场与同章种收的块位置（【下一章】后【参考文风】前）与条件要求编号顺延与 notify 统计 / 回收登场章正文优先与未写概述兜底及 notify 降级计数），及联合审校与定点修订（审校共用小说 / 部幕大纲与本章正文资料 / 一次通过——联合审校走注入的 reviewModel、进度事件按序触发、saving 事件携带通过报告 / 局部修订——补丁只替换授权段、未授权正文原样、合并稿复核通过 / 引入新硬错或补丁无效——保存原稿与原稿报告 / 3 轮仍未达标——保底保存最后一版并警告（含文风分与问题计数）/ 无启用文风——文风段 skipped 零调用、进度事件显示跳过 / 校验抛错——会话终止零残留）与写作偏好三态（小说级覆盖——篇幅进 prompt 与覆盖生效通报、评分只记录不触发返修、评分落库 / 系统级回落——小说未设置时用注入系统值、半设篇幅防御性忽略 / 默认回归——无配置时 2000~3000 字）及重生成三路径（覆盖替换成功——行数仍 1、旧文件清理、notify「🔄 重新生成中」/ 库故障回滚——旧行与旧文件零影响、新文件无残留 / 校验抛错保旧——保存段未到达旧行旧文件原样）；`agents/chapter-writing-agent/chapter-review.test.ts` 验证联合审校每稿只提交一次正文并由程序算平均分（不再与任何合格线比较）、文风低分只记录不产生返修项、内容问题仍触发返修并判不通过、无样本跳过与依据不足待复核（passed 仍为 true）、定点补写的真实锚点与短引 / 缺失项资料 / 复核条件逐字核对、自洽报告需两处依据，以及补丁按原文偏移修改重复段并保留 CRLF / 缩进 / 分隔符 / 邻段；`agents/chapter-writing-agent/chapter-context.test.ts` 覆盖迁移阶段纯函数、角色状态与计划块解析（作者指导隔离、同字段连续迁移、倒序生成不用未来状态、旧大纲版本不混入）、登场角色收窄与回退、跨幕前后章与上一章正文预算回退；真实 SDK 请求验证见 `sdk.test.ts`；`agents/chapter-writing-agent/foreshadow-context.test.ts` 单测覆盖分组（登场卡片全字段与可选缺省、同章种收只归回收组）、登场章上下文兜底链（正文优先 / 未写概述 / 文件缺失 / 节点不可解析 / 归档章照常解析）、预算护栏（按登场章序扣减、超限整条降级不截断）、回收组章序排序与多步回收既往章概述筛选，及服务角色名解析（未匹配兜底原 ID——SQL 直插模拟 store 校验拦不住的手工改库异常）。真实 LLM 端到端验证记录见 PROGRESS。世界观确认门另有三层用例：`agents/worldview-agent/revision.test.ts` 覆盖短句切分、批量修改的整批拒绝与序号/原文定位、覆盖核对、消息重建与确认视图；`create-novel.test.ts` 覆盖工具返回表的每种情形、漏引短句、禁忌定位、步数兜底（含仍未处理反馈的可见性）与断点 A；`agents/react-loop.test.ts` 覆盖断点 B~F（工具结果携带真实快照）；客户端 `WorldviewConfirm.interaction.test.tsx` 覆盖编号禁忌、本轮改动、未采纳项、仍未处理的反馈与确认 / 调整 / 多行反馈的提交。

## 小说创作条件的持久化边界

`type`、`pov` 和 `audience` 保存会话产物，`confirm_basics` 接纳时与三项字段一起提交。修改后完成收集的草稿覆盖 `audience` 阶段产物，恢复时直接显示最近一份完整草稿。旧版 `audience` 数组表示三项已入库，可直接继续。核心冲突确认与写入同事务。新建和重新生成大纲都以小说行的当前条件为准。

## 同名角色与恢复

姓名以去除首尾空白后的完整字符串比较，作用域为同一本小说。角色 Agent 在 `save_field` 的姓名确认及 `submit_character` 的整卡确认前通过回调查库。冲突时用现有 `askText` 请作者为新卡另取姓名，原卡不变。姓名字段的工具结果带上作者确认的姓名。

`runCharacterStage` 为每位角色保留独立子实例。`build_card` 保存确认卡，`persist` 把新增角色与返回的实际角色卡和 ID 同事务提交。确认后如被其他入口抢先占用姓名，事务回滚后单独询问姓名，复核改名后的卡，再尝试入库。其他异常正常上抛。恢复按该角色的子实例复用整卡接纳凭据、已提交的阶段结果或完成交付值，不按姓名推断是否已写入。

## 伏笔最终回收与审校（2026-10-14）

大纲 Agent 的 system prompt 要求本次大纲所有幕名全书唯一（跨部不重名）；章节 Agent 要求同一幕内章名唯一（不同幕可重名）。两者均要求提交前改写重名，并同步伏笔清单中的幕名/章名引用。2026-12-11 起，`saveOutlineInputSchemaFor` 与 `saveChaptersInputSchema` 在确认前强制校验这一规则，拒绝纯空白和首尾含空白的名称。新建和重生成大纲共用校验。章节规划在 context 首次执行时按去除首尾空白的名称预检，章名按幕 ID 分组。恢复沿用已提交的阶段结果。数据库不增加唯一约束，伏笔仍按名称绑定，稳定标识见流程审核优化 3。

`resolveChapterTreePosition` 返回目标章所属全书大纲版本与其完整章序，角色迁移和伏笔判定共用排序依据。`foreshadow-context` 对去重的 `recoverChapterIds` 取章序最大者为最终回收章；数组顺序、幕内 sort 和卡片 `recoveryStatus` 不影响判断。非最终回收章标「阶段回收」，按概述推进线索或局部揭示，保留核心真相；最终章须完整揭露真相、解释表面行为与真相的联系并完成收尾，最终收尾要求优先于概述中推迟揭露或继续悬置的描述，概述未提及也不能豁免；其余情节遵循概述，summary 审校不能仅因落实最终收尾而报偏离。任一回收点缺失或不属于目标树版本则标「无法确定」，不猜测最终点。登场章可引用归档资料，同章种收及登场章不可解析不影响已确定的最终收尾要求；无本章绑定仍零注入。

写作初稿、段落补丁与联合审校共用带阶段指令的伏笔 lines（补丁与审校经 `buildReviewMaterials` 取同一份）。联合审校的 foreshadow 维度检查阶段章提前完整揭底、最终章未完整揭露/未解释联系/继续悬置，返回带具体建议的伏笔问题，进入定点补丁修订（最多两次）；预算用尽仍未达标的保底保存与警告策略保持。测试验证请求契约、最终点计算和整改入库链路，真实模型的揭露效果需人工阅读验收。


## 角色迁移回归边界（2026-10-14）

`chapter-context.describePlan` 每条计划带角色基准姓名，保证同章多角色、同字段且相同旧值时仍可识别归属。`write-chapter` 与内容审校继续消费同一份行列表；集成测试检查两名角色的目标同时出现在写作与审校请求中。迁移链拒绝与原子表单提交由 state/query 负责，陈旧范围由客户端消费修订快照负责，不进入正文生成状态。测试矩阵与真实模型人工验收见根目录 `docs/character-migration-testing.md`，定向入口为 `bun run test:character-migrations`。

## 文风只评分不判定（2026-12-07，取代 2026-10-15 的阈值传递）

`chapter-review` 的 `ChapterReviewContext` 不再接收 `stylePassScore`：prompt 只说「依据量表独立给参考文风打分（仅记录，不作为是否通过或返修的判据）」，`passed` 只看内容约束与章内自洽，`repairs` 过滤掉全部 `kind === "style"` 项——文风偏差仍进 `report.style.issues`，作者在进度卡里看得到建议，但不会触发定点修订，也不产生第二轮。`WriteProgressEvent` 与 shared `write-progress` 协议因此去掉 `stylePassScore`（`PROTOCOL_VERSION` 仍为 6，历史消息里的残留字段被 schema 忽略）。

`writeChapter` 保存时把评分落库：`const styleScore = report.style.skipped ? null : report.style.score`——未启用参考文风（skipped）或审校依据不足（分项 null）都记 NULL，由 `replaceChapterDocument` / `saveChapterDocument` 的第 5 参数写入 `documents.style_score`。工作流测试覆盖「小说级篇幅覆盖把条进 prompt 但评分不触发返修」「评分落库 83」「未启用与依据不足都记 null」三类；`describeReport` 的「文风 N 分」文案保留（它是过程通报，不是判据）。

## 分层运行实例与恢复（2026-11-26）

按 2026-11-26 分层恢复设计实施（原文见 Git 历史），schema v26 起生效。

- `state/workflow-instance-store.ts`：`workflow_instances` 一次逻辑调用一行，父子按 `parent_id` 组织。根四类（create / plan-chapters / regen-outline / polish-character），子七类（worldview / character / outline / chapter-plan / auto-characters / refine-recoveries / react-loop）。`kind` 决定阶段枚举与合法子类型；`status` 三态（pending / complete / failure）与 `reason` 两值由 DB CHECK 联合约束。`(parent_id, parent_stage, call_key)` 唯一保证同一调用位置只有一个子节点；`UNIQUE(id, novel_id)` + 复合自引用外键禁止跨小说挂接。执行权只在根（`owner_pid` / `owner_token`），后代写入校验根 token；死进程可接管，活进程拒绝第二执行者。同步业务写入可经 update commit 完成，`record` 记录各阶段产物、`readCheckpoint`/`writeCheckpoint` 承载跨阶段业务数据。
- `agents/workflow-context.ts`：`WorkflowContext` 是节点运行原语。`runStage(stage, input, action, commit?)` 命中已提交结果直接复用并回退阶段指针；未命中则记录阶段入口（换阶段重置 messages）、执行、写阶段产物。提供 `commit` 时，副作用与阶段结果同事务原子提交（确定性入库与阶段推进一起成功或一起回滚）。`runChild` 按「父 ID + 父当前阶段 + 调用位置」查找或创建子实例：已 complete 返回其交付值（模型调用为零），pending 递归执行，failure 抛错交显式重试。`acceptedResult`/`acceptResult` 是终态接纳凭据——终态工具用户确认成功即落库，断电恢复不必重新确认。
- `agents/workflow-runner.ts`：`runWorkflow` 是根调度器。查找/创建/领取同事务；已传 `resumeRunId` 时按该根恢复；未传时先按「kind + 小说 + 目标」接续未完成根，`reusePending: false` 关闭这一步（单次请求型编排如角色润色必须关闭——用户停止或失败后改了输入再点，接上旧根会复用其已提交的阶段结果，即旧表单的种子）。已完成根返回 `final` 交付值；失败根走 `retryRoot`（只翻失败节点、清 reason、递增 attempt、重置消息）后重新领取。收尾规则：正常完成标记 complete；用户主动取消保持 pending、reason 为空、释放锁；程序或模型故障由 `failChain` 标记异常节点与待定祖先并释放锁。`classifyFailure` 在模型调用边界识别 llm error（SDK API/结构化输出错误），其余归 workflow error。
- `agents/cancellation.ts`：`SessionCancellation` 统一取消信号（CLI Ctrl+C/Ctrl+D、协议 stdin EOF、Electron stop / SIGTERM 同一路径）。取消经 AbortSignal 打断模型调用；活动链保持 pending 供下次继续，不写 failure——避免把主动停止误报成错误。
- Electron 通过关闭子进程 stdin 请求取消，超时才强制回收。CLI 的 SIGINT 会结束挂起的读行。正文初稿、联合审校和修订请求使用同一取消信号，保存前再次检查取消状态。
- `agents/react.ts`：`runReactAgent` 把每个 SDK step 的已发送消息写入当前实例（`saveMessages`）；回调内的写入失败记入运行并主动中断本次请求（SDK 的 notify 会吞掉回调异常，不中断会让模型在无断点的情况下推进）。
- `resume-workflow.ts` 只接 runId，从根行读类型/小说/目标再分发，不接受调用方另指定目标；润色的种子表单存于运行 `result.validate_form.seedForm`。
- 润色根排除在「同目标至多一个未完成根」之外：`idx_workflow_instances_root_target` 的谓词带 `AND kind != 'polish-character'`（schema 28），允许多个未完成润色根并存——每次点击就是一次新请求，旧的未完成根只能经恢复列表按各自 runId 显式续跑。
- 升级策略：25→26 在同一 immediate 事务内建新表并删除 `agent_message_traces` / `workflow_steps` / `workflow_runs`，旧运行记录全部舍弃、已提交业务数据完整保留。v22 历史建表段保留仅为迁移链完整（低版本库先建旧表再由 25→26 删）。

## 伏笔多幕回收规划（2026-10-16）

1. 大纲 `save_outline` 新增伏笔必须提供 `recoverActNames` 非空数组。按部/幕全书顺序验证回收幕真实、唯一且不早于登场幕，允许同幕；注意度保持 1 易发现、10 难发现，越难发现可拉长跨度。
2. `plan-act-chapters.fullOutlineContext` 从当前树按部→幕→章排序，注入所有幕梗概、情节点及已规划章节概述。`chapter-agent.validateChapterForeshadowPlan` 在确认前强校验本幕既有清单覆盖、序号与真实唯一幕章引用；先安排既有伏笔，再安排新伏笔。回收清单带完整回收幕名及阶段/最终回收幕提示。
3. 章节新增伏笔 `recoveryPlan` 为非空幕列表；本幕指定本次真实后章、已有后幕指定真实章，尚未规划后幕章列表为空。`foreshadow-plan.resolveChapterRecoveryPlan` 在确定性入库时将计划解析为全部幕 ID 与已有章 ID；旧确认产物无新字段时按原格式继续，不猜回收点。
4. `foreshadow-intake` 先处理已有登场/回收绑定，既有回收章合并去重；跨幕逆序规划时按已知埋设幕顺序允许先绑回收章，同幕须先确定具体登场章。通过 `editRevision` 区分人工更新与其他幕正常追加，自动绑定不递增计数，用户编辑/删除继续优先。
5. 确认前重试刷新两清单，确认结果连同当次序号映射缓存；旧确认缓存回退原 planning-context 映射。确认后暂停期间原空章计划幕已有章时，`agents/chapter-agent/foreshadow-refinement.ts` 的受限细化 Agent 只选择这些伏笔在指定幕的真实回收章，确认与缓存后沿原步骤入库；原章规划和其他设定保持。
6. `foreshadow-context.describeRecoveryStage` 同时考虑全部计划回收幕。后续幕尚未细化时，当前已知最晚回收章仍是阶段回收；计划幕缺失或跨版本时不猜最终章。写作与内容审核继续复用同源上下文。

新增计划解析模块依赖 shared 和 state 类型，不进行模型调用；存储/迁移、查询与展示协议的主说明见本文件「伏笔多幕回收规划」及根架构索引。具体设计和验收矩阵见 Git 历史。

## 角色润色输出契约（2026-10-16）

agents/character-polish-agent/index.ts 的 polishedCharacterSchema 在 characterSchema 基础上将顶层与 basicInfo 全部字段设为必填，与现有全字段补全要求一致，兼容 OpenAI 严格结构化输出；角色输入、存储与固定基准的 schema 保持可选字段不变。agents/character-polish-agent/index.test.ts 另经独立子进程加载真实 AI SDK / 工作流 / 内存 SQLite，模拟 OpenAI 对 strict required 的递归检查，并验证 DeepSeek / Claude 正常润色与基准零改动。跨模块修复与验收见根 PROGRESS.md。

## 正文审校缓存与用量（2026-11-26）

联合审校每稿提交一次完整带段号正文。Claude 资料块断点在固定任务和创作资料末尾，当前稿与复核清单放在后续块。复核清单只含尚待检查的条件、本次改动前的段落及新稿段号映射。补丁请求组装本轮观察到的问题、目标段、邻段及只读证据；写作历史无需延续。

`onUsage` 通过 stderr 分别记录 drafting、revising 和 reviewing 的时间、模型与计数。对应原始字段缺失时记 null。三种 SDK 的 HTTP 替身覆盖断点、每稿一次请求、独立校审端点、正常及缺失用量。对照报告见模块进度。

供设置页读取的用量由入口注册的模型中间件逐响应入账，工作流内的诊断回调继续服务 stderr 日志。模型返回后即入账，因此后续取消或业务回滚仍保留该笔用量。[客户端设置页](../../../client/ARCHITECTURE.md#设置页-token-用量2026-11-30)
