# Workflow 分层恢复实施计划

2026-11-26 · 已完成源码调研，以下均为待实施任务。workflows 模块维护执行进度。[架构与阶段表](../specs/2026-11-26-workflow-recovery-design.md) · [进度清单](../../../apps/agent/src/workflows/PROGRESS.md)

## 调研基线

| 范围 | 已核对的入口与测试 | 本轮结果 |
| --- | --- | --- |
| 运行存储、旧恢复、循环消息、stdio 入口 | `apps/agent/src/state/workflow-run-store.test.ts`、`agents/react-cache.test.ts`、`workflows/workflow-cache.test.ts`、`workflows/workflow-entry.test.ts`（后三项均相对 `apps/agent/src/`） | 在临时或内存 SQLite 运行 22 项，通过 22 项。SDK 探针用真实 SDK 和模拟 HTTP。 |
| 三条根编排 | `workflows/{create-novel,regen-outline,plan-act-chapters}.test.ts` | 临时库与模拟模型运行 35 项，通过 35 项。覆盖建卡中断、换版、确认后恢复、伏笔绑定和跨幕细化。 |
| SDK 与应用边界 | 本地 ai 7.0.142 的 `src/generate-text/generate-text.ts`、项目 `react.ts`、headless、query、Electron stop、书库恢复与润色表单 | 源码核对了每步 response.messages、tool-error、abortSignal 和阶段上报。基线结果只验证当前 v25。 |

## 实施顺序与完成条件

按序执行，每项通过其验收再更新模块 PROGRESS。新实现与退役脚本在同一版本交付，开发期间使用隔离数据库。

| 顺序 | 目的与涉及模块 | 完成判断条件 |
| --- | --- | --- |
| 1 · 定义运行契约 | shared 定义 UI 所需根摘要；agent/state 定义 kind/stage、三态、两类 reason、checkpoint/result 验证与新 store。 | 临时库可写根、子、孙与两个同类角色子项；非法 stage、跨小说挂接、重复调用位置、无 reason 的 failure、过期 token 更新均被拒绝；删小说级联。 |
| 2 · 构建调度与取消 | workflows 的根/子执行器、agents 循环、单轮模型调用边界、CLI / ProtocolChannel / headless 的统一取消出口。 | 能按根 ID 领取、逐层恢复、消费完成子项、显式重试。SDK 首次调用、续跑、工具结果、模型失败均有对齐快照。注入代码错误、模型错误和主动停止，检查数据库落点以及 fatal/抛错的先后。 |
| 3 · 迁入新建与大纲 | create-novel、regen-outline、worldview-agent、character-agent、outline-agent、auto-character-agent 和相关业务 store。 | 受众半途重问整个阶段；世界观初始描述复用；两位交互角色分别恢复；大纲确认后重开库只建树一次；逐卡中止只补余卡；故障后仍完成地点和伏笔收尾。 |
| 4 · 迁入章节规划与细化 | plan-act-chapters、chapter-agent、foreshadow-refinement、章/角色/伏笔 store。 | 能分别恢复未确认提案、已建章的收尾、细化第 N 轮。断电重启前后章 ID、已建卡、序号映射和用户编辑保留，过期大纲拒写。 |
| 5 · 接入润色及所有外部入口 | character-polish-agent、index/headless/query、shared protocol/query、Electron 与客户端会话/表单。 | CLI 与 stdio 用原根 ID 恢复；书库只展示根，按类别进入对应页面；pending 继续、failure 显示原因并允许显式重试。润色可从保存的种子表单恢复，结果可重发，只写运行结果。协议若改变消息契约，同步更新版本和握手测试。 |
| 6 · 切换数据库并删除旧实现 | db.ts 的升级与初建、旧 store/cache/trace ALS、三处编排、旧分发及其测试、项目入口文档。 | v25 隔离副本与全新库均只含目标运行表；再次打开不会重建旧表；受支持旧库链式升级与并发升级验证通过。升级后新运行表为空，业务表与正文文件通过下表的保留性检查。生产代码中不再调用 `runCachedWorkflow`、`cache.step/asyncStep` 或 `beginTrace/saveTrace`；保留同名公共 resume 命令，通过新调度分发。 |
| 7 · 跨进程与交付验收 | agent 测试、headless/query 进程、Electron 会话、两级架构和进度记录。 | 通过下列中断矩阵、`bun run typecheck`、`bun run lint`、`bun run test`。盘点新旧运行表、根与子节点数量和业务结果，再更新项目文档的现行机制。 |

## 旧运行记录的升级验收

2026-11-26 已确认升级时直接舍弃旧运行记录，保留所有已写入的业务数据。第 6 项以空的新运行表开始，在同一事务内删除三张旧表。运行列表从升级后新建的任务开始，旧 run ID 查询返回“运行不存在”。[项目决策](../../../DECISIONS.md)

| v25 测试数据 | v26 升级后的断言 |
| --- | --- |
| 同时存在 running、failed、completed 旧运行，带步骤缓存和消息轨迹 | 三张旧表均已删除，新运行表行数为零。损坏的旧缓存 JSON 也可随表删除。 |
| 已建章，部分角色已入库，尚有伏笔待绑定 | 比较升级前后的章节、角色、伏笔及绑定字段，主键和字段值逐项相同。尚未提交的绑定保持空值，旧任务从恢复列表消失。 |
| 已换版的大纲、已生成正文、只存在于步骤缓存中的确认方案 | 大纲版本及归档标志、文档路径和正文文件内容与升级前一致。仅存于缓存的方案随表删除。 |

发布说明写明旧 run ID 失效，以及升级时尚未提交的收尾工作随旧运行一并终止。

## 中断验收矩阵

所有断点以关闭原连接、另起进程打开同一临时库为准。除检查数据库字段，还要断言第二次运行的问题、模型调用次数、业务行 ID 与条数。

| 注入中断或异常的位置 | 恢复与持久化断言 |
| --- | --- |
| 受众多选后；大纲等待用户确认时 | 前者从 audience 入口重问；后者沿原 outline 和 loop ID 继续，已完成的世界观、角色与部幕数不再询问。拒绝确认可继续修订，状态仍 pending。 |
| 子节点已创建但未开始；子已 complete 而父未推进 | 同一父、阶段和位置始终只有一个子行。在后一种断点直接使用子结果，模型调用次数为零。 |
| 终态工具接纳后、SDK 步回调前；已生成内容但业务事务失败 | 有接纳凭据时恢复提交；业务写与推进失败一起回滚。缺终态的正常返回、token 截断、供应商配额错误均按 llm error 核验。 |
| 工具内数据库抛错；用户拒绝提交；`ask_user` 原始行 EOF | 代码异常传到根前已记录 workflow error；用户拒绝仍可交互；EOF 后停止模型调用，根与活动子链 pending、reason 为空。 |
| 真实 SDK 的 onStepEnd 写快照时注入一次 SQLite 异常 | SDK 的 notify 会吃掉抛错。断言运行器主动停止；下一次模型调用和后续工具业务写入次数都为零，数据库恢复可写后根与活动子节点均记录 workflow error。 |
| SIGTERM 等输入、SIGTERM 等模型、SIGKILL 与数据库提交前后 | 优雅停止可释放根锁；强杀由新进程回收死锁主。stage 与 messages 属于同一次尝试；过期回调、另一活进程均无写入权。 |
| 自动建角第 k 张、大纲换版后、建章与伏笔绑定之间 | 成果数量、主键及大纲版本保持，不重复询问已接纳的方案；可补完角色、绑定、伏笔。新一版大纲不可被旧任务修改。 |
| 已回传润色结果后断开、恢复时表单已有另一任务 | 可取回原请求结果；禁止旧结果覆盖另一份表单，角色主表无额外写入。 |
| 新库、旧库含在途任务或损坏的步骤 JSON、迁移事务注入 SQL 错误 | 检查 sqlite_master、user_version、foreign_key_check、原业务行与文件；失败路径保留原库版本及三张旧表。 |

正文的模型生成、联合审校、补丁、落文件与替换的恢复将在其流程理顺后单独设计。[正文 Agent 进度](../../../apps/agent/src/workflows/agents/chapter-writing-agent/PROGRESS.md)
