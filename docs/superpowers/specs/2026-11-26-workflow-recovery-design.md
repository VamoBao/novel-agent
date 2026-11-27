# Workflow 与 Agent 循环的分层恢复

2026-11-26 · 架构提案，已随 schema v26 实施；审核修复见[修复计划](../plans/2026-11-27-workflow-recovery-fixes.md)。进度由 workflows 模块维护。[实施计划](../plans/2026-11-26-workflow-recovery.md) · [模块进度](../../../apps/agent/src/workflows/PROGRESS.md)

## 现状与恢复缺口

| 代码入口 | 核对结果 | 直接影响 |
| --- | --- | --- |
| `state/db.ts`、`workflow-run-store.ts` | schema v25。v22 引入的 `workflow_runs` 只登记 create、regen-outline、plan-chapters，含小说、目标、PID、运行状态及错误文本。`workflow_steps` 以根 ID 和任意字符串 key 保存返回值。`agent_message_traces` 记录 system 和原生 SDK 消息。 | 三张表均无父运行或业务阶段列。协议里的 `stage` 驱动页面导航。当前恢复从头执行根函数，以命中步骤缓存跳过代码。 |
| `workflows/workflow-cache.ts`、`resume-workflow.ts` | 同步业务写入与步骤标记共事务，异步步骤在返回后记录。找到活进程会拒绝领取，死进程可接管。catch 将异常统一记为 failed。 | 已确认产物、版本约束与防重写入值得保留。子任务缺少独立身份，输入中止也可能被记为失败。 |
| `agents/react.ts`、`session-context.ts` | 同一 ReAct 调用内用 `onStepEnd` 追加 assistant/tool 消息，续跑前追加提醒；trace 归属于外层缓存步骤。未达 `isDone` 时可能先记 completed，再由调用方因缺结果抛错。 | 日志无法还原角色字段草稿、已接纳方案或逐张入库的角色。循环完成必须与业务终态一致。 |
| `tools/ask-user.ts`、`ui/protocol-channel.ts`、CLI、headless、Electron `terminate-agent.ts` | 原始行遇 EOF 可以返回 null 给模型，其他提问可抛 `UserAbortedError`。headless 的 SIGTERM 直接退出，宿主最多等约两秒后强杀。 | 关闭输入可能被模型当成继续提交的提示。停机处理必须覆盖模型等待和工具内提问，也要能从最后一次已提交事务恢复。 |
| `query.ts`、shared `workflow-run.ts`、客户端 `App.tsx` / `use-agent-session.ts` | `list-runs` 与小说详情从旧表取未完成根运行，页面通过 `workflow-run` 记住根 ID。书库恢复按钮目前共用 `setResumeRunId` 进入创作页。润色在角色表单单独消费 `polish-result`。 | 更换数据源需覆盖 CLI、stdio、查询及页面路由。恢复润色时要能把结果送回对应表单。 |

三个根编排的实际调用链、六处 `runReactAgent` 调用和三处非正文单轮模型调用均已核对。基线测试覆盖范围与结果见[实施计划](../plans/2026-11-26-workflow-recovery.md)。

## 每次调用如何落库

建议新增一张 `workflow_instances`。一次逻辑调用分配一个 UUIDv7，恢复沿用该 ID；新启动的调用获得新 ID。同一次调用的阶段写在同一行。每个 `runReactAgent` 作为业务 workflow 的直接子实例，SDK 内部 step 和续跑保存在这一次循环内。

| 字段 | 含义与约束 |
| --- | --- |
| `id, novel_id, parent_id` | 小说外键级联。根的父 ID 为空，子节点只允许挂到同小说、已存在的父实例。可用 `UNIQUE(id, novel_id)` 和复合自引用外键落实；创建后禁止改挂。新建小说的 novels 行与根实例同事务生成。 |
| `kind, stage` | kind 定义输入、阶段枚举、合法边及结果 schema；读写均按 kind 验证。stage 表示当前可重新进入的处理段。完成时保留最后阶段。 |
| `parent_stage, call_key, target_id` | 子节点有固定调用位置，如角色序号、伏笔细化轮次、唯一的大纲调用。唯一约束 `(parent_id, parent_stage, call_key)`，kind 不符即拒绝。根的目标用于定位幕、角色或独立润色请求。 |
| `status, reason` | status 限定为 `pending / complete / failure`。failure 时 reason 必填，初版取字面值 `workflow error` 或 `llm error`；其他状态 reason 为 NULL。数据库 CHECK 同时约束两列。 |
| `system, messages` | 当前阶段本次尝试的系统提示和消息数组。无模型上下文时 system 可空、messages 初始为 `[]`。ReAct 保留原生 `ModelMessage[]` 的工具关联、内容块与 provider 元信息，用 SDK schema 验证后保存原 JSON。 |
| `input, checkpoint, result` | 按 kind 校验的 JSON。input 固定调用参数；checkpoint 保存跨阶段必须使用的业务数据，如幕数、确认方案、版本、角色序号与 ID；result 是调用方可直接消费的持久产物或引用。每种类型明确字段，旧步骤 key 缓存随切换退役。 |
| `attempt, revision, owner_pid, owner_token, created_at, updated_at` | attempt 区分阶段重启，revision 用于条件更新。执行权只在根领取，随机 token 标识本次持有者；所有后代写操作在事务内验证根 token。时间用于列表排序。 |

以小说和根类型/目标索引恢复列表，以 parent_id 索引子节点。在 immediate 事务中查重、创建并领取根；新建、大纲重生成、同幕规划各自保持原有未完成任务互斥。润色以单次表单请求 ID 区分调用，点击“再次润色”产生新请求，恢复沿用原请求。查询只返回可继续或重试的根摘要，消息、草稿、provider 上下文留在 Agent 侧。

## 各流程的阶段与完成条件

以下为拟实施枚举。新建流程的界面有六步编号问答和随后单列的大纲，实际还先询问可选书名。父流程只需知道自己走到哪一个子调用；子流程自行推进内部阶段。

| kind 与现有函数 | 父级或入口 | 阶段（顺序） | 进入 complete 的条件 |
| --- | --- | --- | --- |
| `create` / createNovel | 根 | `name → type → pov → audience → worldview → character → conflict → outline` | 创作条件逐项落库，至少一个主角，所有大纲收尾完成，可重建 NovelState。 |
| `worldview` / collectWorldview | create.worldview | `description → collect → persist` | 初始构想已保存；多轮追问后 submit_worldview 的合法结果写入 worldviews。保留现有提交语义。 |
| `character` / createCharacter | create.character，每位一行 | `description → build_card → persist` | build_card 包含逐字段确认、整卡确认和反馈循环；经确认的固定基准卡与其 ID 落库。父节点据已完成子结果决定继续或结束。 |
| `regen-outline` / regenerateOutline | 根 | `load_context → outline` | 记录原版本与创作条件，收到已完成的新版本结果。 |
| `outline` / createOutline 及两条根现有的大纲收尾 | create.outline、regen-outline.outline | `size → propose → save_tree → locations → auto_characters → foreshadows` | size 收集幕数、部数；propose 含查库、展示确认、反馈修订。版本树、小说摘要/主题和配套资料办理完毕。 |
| `plan-chapters` / planActChapters | 幕级根 | `context → plan → save_chapters → locations → auto_characters → bind_casts → refine_recoveries → foreshadows` | 章节点、登场绑定、地点、伏笔创建及两类伏笔绑定按该次确认产物办理完毕。 |
| `chapter-plan` / planChapters | plan-chapters.plan | `prepare → propose → accept` | 查库、校验与确认后保存逐章阵容、地点、伏笔指令及当时的序号映射，交还父流程建章。 |
| `auto-characters` / autoCreateCharacters | outline 或 plan-chapters 的 auto_characters | `resolve_names → fill_cards → summarize` | 固定清单、逐卡入库与剩余名单对齐；结果含已建角色 ID。空清单跳过模型。 |
| `refine-recoveries` / refineForeshadowRecoveries | plan-chapters.refine_recoveries，每轮一行 | `identify → choose_chapters → accept` | 在原计划上确认真实回收章并保存细化结果；若其后另一幕新建章导致再次需要细化，递增轮次。 |
| `polish-character` / polishCharacter | 表单独立根 | `validate_form → polish → store_result` | 持久化已校验的润色表单结果；重连可重发 polish-result，角色建卡仍由用户提交表单触发。 |
| `react-loop` / runReactAgent | 上述六种调用 ReAct 的业务节点 | `execute → finalize` | execute 覆盖一次业务对话及 SDK 续跑，终态工具接纳后持久化 typed 结果；finalize 检查业务完成谓词与结果后返回。 |

受众分析与冲突整理各为一次 `generateObject`，消息和模型错误归入 create 的 audience、conflict 阶段。确定性地点入库、登场角色绑定、伏笔写入分别归其编排阶段。正文首写、重生成、联合审校与补丁循环另列[正文 Agent 待办](../../../apps/agent/src/workflows/agents/chapter-writing-agent/PROGRESS.md)。

提案将大纲选部幕数与确认后的共用收尾交给 outline 子流程，父级传入初次建树或换版的策略。世界观与交互角色同理，由子流程承担保存。这样父级拿到 complete 的结果时，能直接使用对应业务记录。

## 阶段、消息与递归恢复

1. 从根 ID 加锁，校验小说、目标及当前版本。给定子 ID 时内部沿 parent_id 找回根并验证可达路径；外部仍以根 ID 为恢复标识。已 complete 的根直接返回 result。读取未完成实例时验证 kind、stage、关联和载荷；无法解释的记录报告具体位置。
2. 进入当前阶段前，同事务设定 stage、该阶段的 input/checkpoint 及初始 messages。纯问答以用户/助手的实际问答写入本阶段；单轮模型调用在发送前写请求，成功后写响应。ReAct 的消息写在循环行，父行保存自身阶段的输入和子调用标识。下一阶段从自己的初始上下文开始。不得把上一阶段的消息挂在新 stage 下。
3. 调用子流程前以父 ID、父当前 stage 和调用位置查找或创建。pending 子节点递归执行；complete 子节点只交回 result；failure 交显式重试处理。角色列表以父 checkpoint 的序号和已完成角色 ID 重建，继续询问下一个角色时复用原槽位，空输入结束仅在已满足主角条件时生效。
4. 没有子节点时从本阶段入口重跑。阶段重启时原子递增 attempt 并重置 messages 至本阶段种子，取消旧请求 ID 和尚未提交的草稿；旧尝试迟到的回调不得覆盖新尝试。例：受众多选后在补充说明处退出，下次重新推断并询问受众，直接复用已完成的类型和视角。
5. 例：创建小说停在大纲确认框。库中路径为 create.outline → outline.propose → react-loop.execute。恢复使用原三个 ID 和已确定的部幕数重启该循环。对尚未确认的提案可重新生成；若终态工具已持久接纳方案，则直接交回该结果进入 save_tree。若中断发生在自动建第 2 张卡，则从 outline.auto_characters 下的子链继续，只处理剩余角色。已完成的兄弟调用不会被挑为恢复目标。
6. 每个 SDK step 只追加本步的 response.messages；continuation 提醒在发送前落库。工具内等待确认时，允许把请求与未确认提案存为临时 checkpoint；messages 只含已发送请求、已完成的合法消息，不拼造缺少 tool-result 的半步或把界面通知当作模型输出。取消、完成、阶段写入均校验 owner_token、stage 和 attempt。多工具结果由 SDK 的完成 step 一次组装。
7. 工具内部不可逆的业务写入独立于 SDK 回调。终态工具确认成功时，同事务保存接纳结果和“已接纳”的凭据；同一尝试内遇重复工具调用只返回原结果。正常路径待完整 step 写入后推进到 finalize。若在两者之间断电，恢复先查接纳凭据并完成交付；最后一条 SDK 消息可以是最近完整 step。普通角色字段确认属于 build_card 阶段内草稿，重跑可重问；自动建卡已有持久效果，需读已建 ID。

**SDK 回调的故障窗口。** 本地 ai 7.0.142 在 generate-text 中通过 `src/util/notify.ts` 触发 onStepEnd；notify 会捕获回调异常并继续。消息写入失败时，回调要在运行器持有的上下文记录首个异常，并触发本次请求的 AbortController。下一次模型调用、工具写入、续跑与 finalize 前都需检查该异常；在 SDK 调用边界优先取回原始持久化错误，按 workflow error 收尾。仅有用户发出的取消信号才走手动停止路径。

## 状态机与停止顺序

| 事件 | 持久化动作 |
| --- | --- |
| 新建、推进、等待输入、用户拒绝方案并给反馈 | 保持 pending，reason 为空。拒绝后仍在原阶段修订。 |
| 手动停止、显式退出、输入关闭 | 发出会话取消信号，打断通道与 SDK；活动路径保持 pending，保留最后一致的 stage/messages、已提交业务结果并释放根锁。重复停止幂等。 |
| 终态已接纳、所需副作用或结果已提交 | 当前实例 pending → complete，与最后一次 SQLite 业务写或结果同事务。父级只有在本级全部职责完成后才 complete；root 提交后发 run_finished。 |
| 模型请求最终失败、额度或上下文用尽、截断致结果不可用、重试耗尽仍无有效结构或终态 | 当前实例 pending → failure，reason = `llm error`。允许的反馈重试期间继续 pending。 |
| 程序、数据库业务写、工具实现、协议执行或大纲版本校验错误 | pending → failure，reason = `workflow error`。记录原始异常的可展示摘要用于诊断，reason 保持枚举。 |
| 用户显式重试失败根 | 提议沿原 ID 在一次事务内将失败调用链 failure → pending，清 reason、重新领取；其他 complete 子节点直接复用。普通列表读取或后台刷新不触发重试。 |

在模型调用边界识别 provider/输出错误，在工具执行边界标记代码错误；SDK 可把工具抛错包装成 tool-error，需保留错误来源并让编排层感知致命错误。先识别本会话主动取消，再检查真实故障原因。以事务提交顺序裁决停止与完成竞争，已完成的实例保持终态。在向外抛错、发 fatal 或退出前，用同一短事务标记发生异常的节点及等待它的待定祖先，释放根锁，随后保留 cause 向上传递。启动参数非法或数据库无法打开、尚未建立运行时，在入口直接报错；介质本身不可写时明确报告落库失败，重启只能依据上一次已提交断点。

CLI 的 Ctrl+C/Ctrl+D、协议 stdin EOF、Electron stop/SIGTERM 均接到同一取消路径，包括 `ask_user` 和工具内确认。不能将 EOF 送回模型让其继续生成；迟到的工具/SDK 回调在业务写入前也要验证持有权。SIGKILL 无退出回调，依靠进入阶段前的事务和进程占用回收。活 owner 拒绝第二个执行者；接管死 owner 时轮换 token。宿主继续等旧进程退出再启动恢复进程。

## 业务写入与恢复的不变量

- 使用同一 SQLite 连接的短事务完成“检查版本、业务写入、记录结果 ID、推进阶段或完成实例”。LLM、等待输入和 IPC 不占写事务。子节点已完成而父节点尚未推进是合法断点，父节点从 child.result 消费一次。
- 大纲重生成在事务内核对原部 ID 集合，换版、标题策略/摘要/主题写入和新版 ID 记录一起提交；后续阶段每次写入都核对目标树仍为当前版本。首次建树同样检验当前树为空。一次恢复只生成一个大纲版本。
- 自动建角保留原清单，逐卡用同一事务写固定基准卡与名字到 ID 的对应关系。恢复核对同小说已入库角色并做原有按名 diff。尚未完成的卡可重新花费一次模型调用；已保存的卡不得覆盖或重复新增。
- 章节规划只在初次 context 阶段检查“幕下无章”；建章阶段在事务内再检查归属、版本及并发写入，保存新章 ID 后进入后续阶段。恢复本次已建章的根可继续绑定与收尾。未确认重跑刷新两份待绑清单；接纳时固化当时的 ID 顺序、编辑修订与方案。恢复保护用户后续编辑、跨幕回收顺序及每轮确认的细化结果。
- 伏笔或地点一组确定性写操作与阶段推进同事务。保留逐条跳过与警告的既有业务规则；异常回滚整组。应用重启不依赖 `memoryNovelStateStore` 中的 outlined 标记提前结束运行。

## 替换旧机制

目标 schema 拟 v26。2026-11-26 已确认升级时直接舍弃全部旧运行记录。升级在同一 immediate 事务内重读 user_version，建立空的新运行表，依次删除 `agent_message_traces`、`workflow_steps`、`workflow_runs`，核验外键并更新版本。旧记录的所有状态均按此规则处理。新库直接建立新结构。核对 v4 起链式迁移、v22 历史建表段和打开数据库末尾的基线 DDL，防止删后重建。数据库升级和 headless/query/客户端切换在同一发布版本完成。旧二进制的异常版本兜底会删表，回退需使用升级前副本。

升级保留小说、世界观、角色、大纲各版本、章节、伏笔及绑定、文档元数据与正文文件等已提交的业务数据。旧恢复 ID 失效，缓存中的问答、确认方案和未完成步骤随旧表删除。例如，章已建而伏笔尚未绑定时，升级后仍可读取该章，绑定字段维持升级前的值。新运行树从升级后发起的调用开始记录。[升级验收](../plans/2026-11-26-workflow-recovery.md)
