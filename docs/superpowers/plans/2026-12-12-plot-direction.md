# 剧情走向实现计划与任务包确认单

2026-12-12 · 实施中：T1–T5 主体完成，T6 端到端/断点复验待继续 · [设计规格和验收标准 A1–A6](../specs/2026-12-12-plot-direction-design.md) · 基线 `1cd31bc`

## 目标和范围

在新建小说的核心冲突与大纲之间加入独立、可恢复的剧情走向 Agent。手动提交不调用剧情模型。生成与润色结果可编辑，作者确认后每书只保存一份正式内容，首次和重生成大纲均读取它，书库提供独立只读节点。

这是跨 shared、Agent 运行时、工作流、SQLite 和 Electron 的复杂需求。引入新协议应答及一张业务表，不新增模型配置、依赖、根会话或独立 CLI 命令。不改既有小说信息编辑范围、章节规划、正文、校审和大纲换版规则。首版不提供事后编辑或旧书补录。

按[需求指南](../../feature-check-guide.md)在任务包确认后启动实施。先重新同步上游、核对版本和测试基线，在工作流 PROGRESS 登记清单，根目录和相关模块进度放索引。按 T1 至 T6 串行执行，每次只推进一项，验收后更新状态。全部通过后归一进度，代码与对应文档一起提交。

## 任务清单

| 顺序 | 状态 | 业务目的 | 主要模块 | 完成判断 |
| --- | --- | --- | --- | --- |
| T1 | 主体完成 | 统一作者、模型、数据库的字段含义 | shared 领域契约、工作流枚举 | A1、A2 的正反例与合法父子关系通过 |
| T2 | 主体完成 | 每书只存一份正式数据，历史库可读 | Agent state、query、shared 查询 | A3、A4 的事务、升级、删除及隔离用例通过 |
| T3 | 主体完成 | 两端能表达同一表单操作，能安全重问 | shared 协议、Agent ui、Electron 会话及组件 | A1、A6 的往返、渲染和无效应答用例通过 |
| T4 | 主体完成 | 作者可生成、润色和提交，中断后续作 | 剧情子 Agent、create、恢复链 | A1–A4，R1–R7、R9、R10 逐窗口通过 |
| T5 | 主体完成 | 让大纲和书库看到同一终稿 | outline Agent、regen、结构树、预览 | A4–A6，R8，旧书无注入和切书隔离通过 |
| T6 | 未开始 | 串联真实入口并确认交付边界 | 全仓回归、Electron、模块文档 | A1–A6 和 R1–R10 均有可复验记录 |

## T1 · 共享领域和实例契约

- [ ] 新增 `packages/shared/src/plot-direction.ts` 及测试，定义草稿、正式值、约束方向、模型输出与规范化函数。更新包导出。正式文本 trim，保留内部换行与数组顺序。润色输出按原序号校验，约束从请求前快照复制。
- [ ] 修改 `packages/shared/src/workflow-instance.ts`。加入 `create.plot_direction` 和子类型 `plot-direction` 的 `mode → compose → persist`，仅开放 create 的父子边。检查依赖 WorkflowKind 的穷举映射。根类型、列表筛选和恢复分发保持原义。
- [ ] 表驱动覆盖三段文本的空白边界、0/1/多帧、空项、可省略约束、方向错误、同文相反约束、超长中文及换行、润色缺帧与乱序。验证小说信息 patch 无法夹带剧情字段。

## T2 · 正式存储与只读查询

- [ ] 在 `apps/agent/src/state/db.ts` 核实当前版本。基线为 32，拟升级到 33。抽取新增表的 DDL，新建和升级共用，升级在 immediate 事务内复查版本，完成后递增 user_version。同步重建分支，保留 workflow_instances 与已存在的书。旧版二进制可能将未知版本视为异常库，升级测试只用临时库，发布前备份，回退用升级前副本。
- [ ] 新增 `state/plot-direction-store.ts`，显式传入与工作流相同的数据库连接。实现只读查询与首次写入，匹配已有值时复用，冲突拒绝覆盖。核对整书清理和外键。用真实 SQLite 测试跨书隔离、重复提交、损坏 JSON、无效引用、事务回滚与级联删除。
- [ ] 在 `packages/shared/src/query.ts` 和 `apps/agent/src/query.ts` 的 `buildNovelDetail` 接入顶层可空详情。旧载荷省略时解析成 null，列表与编辑 API 保持不变。验证未提交的检查点不会泄露给详情。对照 `db.test.ts` 和 `query.test.ts` 验证空库、v32 直升、旧版本链式升级和重复开库。

## T3 · 协议、CLI 和创作表单

- [ ] 在 shared 的 `protocol.ts` 增加 `plot-direction` 阶段和提问，导出统一回答类型，版本 8 → 9（实施前复查）。按动作区分部分草稿与完整提交，显式判断请求 ID、允许动作和载荷类型。沿用 `response`，不把对象塞进文本答案。补充握手不匹配、过期应答和旧类型兼容测试。
- [ ] 在 `apps/agent/src/ui/` 同步 `channel.ts`、`cli-channel.ts`、`fake-channel.ts` 和 `protocol-channel.ts`。验证终端列表录入、回看和编辑、暂存后回执、无效值重问、EOF 与取消。用 FakeChannel 编写手动、润色、生成三套答案脚本。
- [ ] 在 `apps/client/electron/{agent-process,main,preload}.ts`、`src/env.d.ts`、`hooks/{session-timeline,use-agent-session}.ts` 和各层回调替换手写的基础类型联合。核查共用的 `QuestionCard`、`ChapterPlanFlow`、`SessionTimeline` 和 `CreationQuestion`，已有问题类型继续走原分支。
- [ ] 在 `components/creation/` 新增受控表单，接入 `creation-content.ts`、`CreationFlow` 及 `StageBar` 的阶段映射。实现暂存、重排、撤回润色、重新生成前的覆盖提示、编辑校验和提交锁。会话收到新请求后从已存快照初始化，无关活动更新保留正在输入的值。历史卡只读显示操作，持久化成功与失败以服务端事件为准。
- [ ] 用真实 React 组件和协议替身验证输入法、焦点、重复点击、发送失败、旧回答、停止后重进、长输入和多帧增删排序。回归章节规划共用时间流。

## T4 · 剧情 Agent 与可恢复创建

- [ ] 在 `apps/agent/src/workflows/agents/plot-direction-agent/` 分离生成、受限润色及表单编排。构造同书创作资料快照，用脚本化模型捕获实际请求。断言生成有四类资料与原描述，润色有当前表单和只读约束。模拟候选结构错误、序号缺失、重试与取消，验证没有破坏原稿或重复使用旧候选。
- [ ] 在 `create-novel.ts` 的 conflict 事务完成后、原 `channel.stage("outline")` 前挂子实例，统一 CLI 进度分母。先识别已有大纲子行或根结果的旧会话，再决定是否进入剧情步骤。组合 `runStage`、`runChild` 与 `runStageTx`，固定调用键，返回非空交付值。按规格区分检查点、已确认结果和正式行。
- [ ] 检查点每次写前重读子行，确认操作序号和根执行权。在等待输入或模型期间不持锁。模型失败沿 `workflow-runner.ts` 的失败链处理，恢复后提供重试或编辑。测试 `resume-workflow.ts` 仅按 create 根恢复、子 ID 拒绝、完成根返回缓存。同步更新已有新建用例的应答顺序和调用计数，原断言不得放宽。
- [ ] 执行 R1–R7、R9、R10。重点模拟已写正式行但未提交阶段、已提交阶段但未交付父节点。比较重开库前后的行与模型调用数，确保提交后无法退回编辑。

## T5 · 大纲上下文与书库只读节点

- [ ] 修改 `apps/agent/src/state/types.ts` 的 `NovelParams`、`workflows/agents/outline-agent/index.ts` 的 `OutlineContext` 及提示词。新建从正式库读，重生成在 `workflows/regen-outline.ts` 的 `load_context` 一并缓存。旧书按条件省略，避免改变旧提示词与恢复指纹。
- [ ] 分别抓取新建、驳回修订、重生成和缓存恢复时提交给模型的输入。用规格示例改变结局并加入正反两类约束，断言只注入作者终稿一次。用两个小说 ID 检验互不串书。执行 R8，复核旧树归档及新增角色、地点、伏笔流程。
- [ ] 修改 `apps/client/src/components/StructureTreePanel.tsx`、`PreviewPane.tsx`、选中状态与 `library/` 下的只读资料组件。新增大纲前的独立叶节点，复用创作成果的字段展示。验证无记录隐藏、无约束提示、长列表、切换小说、刷新详情和无写入口。检查 `App.interaction.test.tsx` 中已有选中、恢复与大纲重生成用例。

## T6 · 端到端验收与收尾

1. **断点复验**。参考 `apps/agent/src/agents/workflow-interrupt.test.ts`、`workflows/create-novel.test.ts`、`workflow-entry.test.ts` 新增文件库集成用例。按[断点矩阵](../specs/2026-12-12-plot-direction-design.md#6-中断失败与兼容验收矩阵)逐个注入，每行中多个窗口分别执行。记录根与子 ID、阶段、status、reason、正式行数和主键、请求次数、恢复后的第一问和大纲节点 ID。关闭库、重建 store 和内存状态，经真实恢复入口续跑。SDK 全局替身用独立子进程，Windows 释放 SQLite 句柄后再清理。
2. **入口复验**。CLI 手填直接提交，headless 脚本化生成后改写，Electron 真实会话润色后中断再恢复。核对书库只出现同一条根恢复入口。再跑已在大纲阶段的旧会话与旧书重生成，确认不强制追填。模型替身与线上模型验证分别记录。
3. **界面复验**。对照 [DESIGN.md](../../../DESIGN.md#10-实现与验收)，在 Electron 浅暗主题分别验证 900px 和 1600px，补测 640px 以下。覆盖方式选择、长表单、活动、校验、失败、恢复、提交和只读节点。记录实际窗口及未验证项。
4. **工程复验**。逐项跑定向测试，实施前后执行下列全仓检查并比较基线。设计时在 Windows 上类型检查和 Lint 通过，既有创建流程定向 31 项通过。全量出现路径分隔符断言差异和临时目录 EBUSY 等失败，实施前需重测并区分既有失败与新增回归。

```sh
bun run typecheck
bun run lint
bun run test
```

5. **文档与提交**。按实际实现更新根索引、四个模块的 ARCHITECTURE / PROGRESS 和必要的入口与决策记录。注明旧会话分流、只读边界和剩余验证风险。仅在实施及验收完成后勾选任务、归档进度并按[提交规范](../../git-commit-guide.md)统一提交实现。

## 评审结论待填

作者已确认新建必填、至少一帧、约束可空和 AI 回填后可编辑。提议采用显式暂存、按书保存独立表、已进入大纲的旧会话免补录、重生成复用同一终稿。任务包整体确认后再开始编码。
