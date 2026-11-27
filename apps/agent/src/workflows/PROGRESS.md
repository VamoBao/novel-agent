# workflows 模块进度与已知 Bug

时间格式统一为 `YYYY-MM-DD`。模块建档于 2026-09-18，此前条目自根目录 `PROGRESS.md` 按模块视角回填（完整 AC 与端到端记录见根文档对应条目）。

## 进行中

- 2026-11-27 [fix] 分层恢复审核修复（13 项 + 清理，问题、修法与完成判断见 [`docs/superpowers/plans/2026-11-27-workflow-recovery-fixes.md`](../../../../docs/superpowers/plans/2026-11-27-workflow-recovery-fixes.md)）：按计划顺序逐项修复，每项独立提交并带回归用例。验证口径（用户确认）：typecheck / lint 通过、涉及的测试文件在本机全绿、全量失败集相对修复前无新增——本机 Windows 上测试清理临时目录报 `EBUSY`、内存库报 `EEXIST`，全量无法在本机 100% 通过，Linux 环境全量复核在推送前完成。
  - [x] F3 确定性入库与阶段推进同事务（`save_tree` / `save_chapters` / `locations` / `bind_casts` / `foreshadows` 改用 `runStageTx`；create 的 novels 回填并入建树事务）
  - [x] F1 伏笔回收细化按轮次子实例恢复（循环整体是一个阶段；阶段已提交但出现新待细化条目时 `restart` 重进，起点取已提交结果；每轮必须减少待细化条目，否则报错而非死循环）
  - [x] F4 交互角色入库与子实例完成同事务（`character` 子实例增加 `persist` 阶段；已确认未入库的槽位恢复时补走入库、不重问）
  - [x] F10 续跑消息回归（无运行上下文时先更新内存态，续跑不再丢失上一轮回复）
  - [x] F5 快照写入失败中止本次模型请求（运行器自持 AbortController 与外部取消合并；后续模型调用与工具业务写入均为零）
  - [x] F9 根进入大纲阶段（大纲子实例挂在根的 `outline` 阶段下）
  - [x] F11 失败链记录异常摘要（`result.__error`，重试清除）；未达终态经 `ReactTerminalError` 归为 `llm error`
  - [x] F12 世界观初始描述持久化（`worldview` 子实例的 `description` / `persist` 阶段）
  - [x] F7 react-loop 子实例与消息续跑（循环实例承载消息与接纳凭据；提示词未变才续跑，变了换新上下文；未交终态的循环行复位重跑）
  - [x] F6 CLI 接入统一取消（ask_user 拿不到应答即中止，不再把 EOF 提示交给模型；SDK 包装的 tool-error 在运行器内还原为中止并打断请求；CLI 入口接 SIGINT 与 SessionCancellation）
  - [x] F8 SIGTERM 优雅收尾并识别取消错误（收到信号只触发取消，超时兜底退出；取消错误按正常退出处理不再报 fatal；单轮 generateObject 透传取消信号）
  - [x] F2 润色按请求区分、种子表单持久化、结果可重发（每次点击新建根；种子表单存 validate_form 产物；polish-result 带 runId 且协议升 v5；客户端只应用绑定运行的结果，书库重试入口进入角色表单续跑）
  - [ ] C1 死代码清理与文档同步
  - [x] E1 内存库路径不创建目录（Windows 上 `openDatabase(':memory:')` 不再抛 `EEXIST`）

  **2026-11-27 暂停**（用户指示）：F3 / F1 / F4 / F10 / F5 / F9 / F11 / F12 / F7 / E1 已完成并逐项提交（`7a21212`…`7b81bf8`）。剩余 F6、F8、F2、C1 未开始，接续时从本清单继续；验证口径与实施顺序见计划文档。

  剩余项的落点与验收（接续时按此执行，修法与原因详见计划文档）：

  - **F6 CLI 统一取消**：`apps/agent/src/index.ts` 的 `createNovel` 没有传 `cancellation`；`CliChannel` 与 `cli/prompt.ts` 也没有取消钩子，`ask_user` 遇 EOF 仍把「用户已终止输入」回给模型让其继续提交。修法：`cli/prompt.ts` 暴露输入关闭回调（readline close / 管道 end / SIGINT 三处），入口建 `SessionCancellation` 并在回调里 `cancel()`，再经 `CreateNovelOptions.cancellation` 传入。验收：管道输入在世界观追问处 EOF 后模型零调用、未确认世界观不入库、根保持 `pending` 且 reason 为空（stdio 路径已有同样断言可参照）。
  - **F8 SIGTERM 优雅收尾**：`apps/agent/src/headless.ts` 的 `SIGTERM` 处理是 `cancel(); process.exit(0)`，同步退出导致 `runWorkflow` 的 `finally` 不执行、根锁不释放（现状靠死进程接管兜底；Windows 上 Electron 停止即强杀，PID 复用时该根会一直报「运行仍被活进程占用」且无解除入口）。修法：收到信号只 `cancel()`，让流程自然收尾，超时（如 3s）再强制退出；同时把单轮 `generateObject`（受众、冲突、润色）接入取消信号，否则模型调用期间取消仍会抛 `DOMException AbortError` 并被当成 fatal。验收：停止后根 `pending`、`owner_token` 为空；取消期间的 `AbortError` 不再作为 fatal error 发给客户端。
  - **F2 润色（用户可见缺陷，优先级最高）**：`agents/character-polish-agent/index.ts` 按「小说 + characterId」取最新根（含已完成）并带 `resumeCompleted` 恢复，导致同一小说第二次润色直接返回第一次结果；`runPolish` 两个阶段都以 `{}` 作 input，种子表单从未持久化，`resume-workflow.ts` 的 `characterSchema.parse(stored.form)` 必抛 ZodError。修法：①每次点击新建根（设计原文「点击再次润色产生新请求」）；②种子表单写入 `polish` 或 `validate_form` 阶段 input；③恢复时读 input 并重发 `polish-result`；④`polish-result` 协议消息带 `runId`，客户端 `CharacterEditForm` 只应用匹配本次会话的结果，避免旧结果覆盖另一份表单；⑤客户端书库「重试角色润色」入口当前路由到 `CreationFlow`（新建小说页），需改为进入新增角色表单并绑定该运行。协议若加字段需同步 `PROTOCOL_VERSION` 与握手测试。验收：同一小说连续两次润色各调用一次模型、结果随种子变化；中断后恢复用保存的种子完成并重发结果；另一份表单不会被旧结果覆盖。
  - **C1 死代码与文档同步**：`agents/workflow-context.ts` 的 `completeChild` 无调用方；`saveCheckpoint` / `readCheckpoint` 写了无人读；`store.fail()` 会用 `{ error }` 覆盖整个 checkpoint（应改为只记摘要）；`update` 注释提到的 `expectedRevision` 参数并不存在（实际靠 token 轮换）。根 `ARCHITECTURE.md` 仍写「当前运行版本为 v25 步骤缓存」并列出已删除的 `session-context.ts`；设计文档文首仍是「实施与数据库迁移均待开发」；AGENTS.md 的 `runReactAgent` 描述需补 `react-loop` 与循环实例。

## 已完成

- 2026-11-26 [feat] Workflow 与 Agent 循环分层恢复（复杂需求，设计 [`docs/superpowers/specs/2026-11-26-workflow-recovery-design.md`](../../../../docs/superpowers/specs/2026-11-26-workflow-recovery-design.md) + 计划 [`.../plans/2026-11-26-workflow-recovery.md`](../../../../docs/superpowers/plans/2026-11-26-workflow-recovery.md)，7 任务逐一实施）：schema 26 以 `workflow_instances`（一次逻辑调用一行，根四类 / 子七类，`(parent_id,parent_stage,call_key)` 唯一、复合自引用外键禁跨小说、执行权只在根且校验 token、三态 + 两值 reason 由 CHECK 约束）替代三张旧运行表；新增 `agents/workflow-context.ts`（`runStage` 命中即复用、`commit` 让副作用与阶段推进同事务、`runChild` 递归驱动子实例并按 `delivery` 交付、`acceptResult` 终态接纳凭据）与 `agents/workflow-runner.ts`（查找/创建/领取同事务、已完成返回 `final`、失败根 `retryRoot` 显式重试、取消保持 pending 不写 failure、`failChain` 标记异常链、`classifyFailure` 分派 llm/workflow error）+ `agents/cancellation.ts`（CLI/stdio/Electron 统一取消信号）；四条主流程全部迁入（create 八阶段 + worldview/character/outline 子实例、regen-outline 两阶段 + outline 子实例、plan-chapters 八阶段 + chapter-plan/auto-characters/refine-recoveries 子实例、polish-character 三阶段）；`runReactAgent` 按 SDK step 把已发送消息写入所属实例、写入失败主动中断；query `pendingRuns` 与 `list-runs` 改读 `listPendingRoots`；headless EOF 与 SIGTERM 接同一取消路径。删除 `workflow-run-store.ts` / `workflow-cache.ts` / `session-context.ts` 及其 3 个测试；25→26 迁移在同一事务内建新表、删三张旧表，旧运行记录舍弃而业务数据与正文文件完整保留。AC：typecheck 3 工程 / lint / 全量 768 项（75 文件）通过——净增 45（实例契约 21 + 调度与取消 23 + 中断矩阵 10，另有旧机制测试随删除退役）；中断矩阵按「关闭原连接另起连接」覆盖阶段边界、父子断点、重复调用位置、优雅停止、SIGKILL 接管、过期 token、确定性写入回滚与根列表隔离。

- 2026-11-26 [feat] 正文联合审校与段落修订接入首次生成与重生成。校审报告按段带证据，程序限制补丁范围，对新稿复核并保护修前稿。三维文风采用宽松评分，合格线照常生效。旧版 100 项定向测试建立基础，新版 typecheck、lint、全量 731 项、客户端 build、React/IPC 通过。四份虚构初稿对照预期均命中，审校请求 9 → 4。已知矛盾稿由真实模型补丁修复，第 2 轮通过，两个未授权段字面一致。生产质量与费用待观测，Electron 组件截图受系统权限限制。[验收记录](../../../../docs/superpowers/plans/2026-11-26-chapter-review-repair.md)。

- 2026-11-13 [feat] 三段审校接入独立校审模型（用户直接指令，根档同名条目）：writeChapter 缺省校审模型由 agent-model 单例改为 providers/review-model 的 `getReviewModel()`——REVIEW_MODEL_* 三项齐全用独立校审模型，任一未配置整体回落 Agent 会话模型；Options.reviewModel 注入、审校共享前缀/守卫/进度契约与 headless AGENT_MODEL_API_KEY 启动检查（回落兜底）保持，两级架构文档「配置先行」表述同步退役。AC：typecheck 3 工程 / lint / 全量 726 项（71 文件）通过——净增 writeChapter 缺省模型解析用例（三项齐独立实例 / 未配置 Agent 单例）与 sdk.test 独立校审端点用例（真实 SDK/HTTP 替身：审校走校审端点与模型名、写作端点不变、Key 不进日志）。

- 2026-11-13 [perf] 正文审校共享前缀：reviewChapter 每稿组装公共 system/资料消息，内容、文风、自洽三次独立 generateObject 共用固定 schema，仅末尾任务变化；统一 styleRating/结构化 issues/rationale 经阶段评分及类别守卫转换为既有 ReviewReport。小说及相关部/幕资料与写作同源，角色/迁移/伏笔/文风/正文随前缀注入，Claude 显式断点位于资料末尾。AC：模块98项、全量724项（71文件）、typecheck/lint通过；真实三provider SDK/HTTP验证最终请求前缀/schema/断点/稿件隔离，修订/进度/失败保护回归通过，独立审查无阻塞。线上KV命中/费用和文学质量未验证；方案与计划见 docs/superpowers/plans/2026-11-13-chapter-review-prefix.md。

- 2026-11-09 [feat] 新建小说执行活动接线：世界观/角色/大纲/角色补全传 activity 配置，受众分析与冲突整理使用单轮活动包装；通用运行器在 SDK 工具开始/结束报告并由 ALS 关联内部提问。确认门、业务缓存与落库语义保持，CLI 保留原输出。主设计、客户端工作台与验收见根 PROGRESS.md；AC：typecheck/lint/704 项全量测试与 Electron build 通过，独立复审无阻塞。

- 2026-11-09 [refactor] 按调用关系归拢 Agent 专属模块：章节规划的登场角色绑定与伏笔回收细化移入 chapter-agent；正文生成及角色/前后章上下文、伏笔上下文、三段审校移入新目录 chapter-writing-agent；独立角色润色移入 character-polish-agent。共迁移 7 个实现与 8 个测试，公共伏笔入库/回收解析、地点入库、缓存恢复与顶层编排保留；模块出口、测试子进程路径/cwd、定向测试脚本及文档同步。AC：typecheck 三工程 / lint / 全量 696 项（65 文件）通过；17 个变动代码/测试文件除路径与 cwd 外内容一致，定向测试脚本路径存在。

## 历史归档

- 2026-11-09 历史滚动摘要增补：Agent 各自归拢到同名目录，保持接口和业务逻辑，定向与全量检查通过。完整验收见 Git 历史。

- 2026-10-18 [归档摘要] 正文修订复用原生写作对话与缓存：保留原生 ModelMessage 历史、Claude 默认 5 分钟缓存与写作用量 stderr 诊断，三段审校与保底保护保持；当时全量 684 项通过，真实 SDK/SQLite/HTTP 替身测试覆盖。完整记录见根文档同名条目及 Git 历史。

- 2026-10-17 [归档摘要] 大纲 JSON 产物退役、theme 入库、正文目录改小说 ID 且 file_path 绝对路径、rename 零文件联动；全量 671 项测试通过。完整实现与验收见 Git 历史及根文档。

- 2026-10-16 [fix] OpenAI 角色润色严格输出修复：polish-character.ts 使用本地 polishedCharacterSchema，将顶层和 basicInfo 的全部字段设为必填，角色输入/存储 characterSchema 保留原语义。新增 3 项独立子进程真实 SDK + 内存 SQLite 回归，模拟 OpenAI 递归 required/additionalProperties 校验，覆盖 DeepSeek/Claude 兼容及原基准不变。主记录见根 PROGRESS；AC：typecheck / lint / 全量 666 项通过，独立复审无阻塞。

- 2026-10-16 [归档摘要] 写作模型 provider 显式选择：按 WRITING_MODEL_PROVIDER 使用官方 SDK，配置不足回落 Agent 模型，写作与校验语义保持；当时全量 657 项通过。完整实现与验收见 Git 历史。

- 2026-10-16 [归档摘要] 伏笔多幕回收规划：完整大纲上下文与计划校验、安全恢复与受限细化、跨幕追加绑定及阶段回收约束已完成；原 AC 为 typecheck / lint / 全量 627 项通过。完整实现与验收见 Git 历史。

- 2026-10-18 历史滚动摘要：2026-10-14 写作偏好两级配置已归档：按小说/系统/默认解析篇幅与文风合格线，写作和审校同阈值；完整验收见根PROGRESS历史摘要与Git记录。；叙事视角创作条件；写作偏好反馈阈值一致性（完整实现与验收见对应提交。）；本次归并 2026-10-15 三条主流程缓存与恢复（确认结果/原生消息留存、幂等恢复，AC：590 项）及伏笔命名 prompt 约束（全书幕名/本幕章名唯一，AC：545 项），完整实现与验收见 Git 历史。

- 2026-10-14 [feat] 伏笔最终回收判断与 eval 已归档：基于目标版本全书章序识别最终回收，阶段回收与最终揭露分别约束，写作和内容审校同源；实现/测试详见 foreshadow-context.ts 与 Git 历史。

- 2026-10-15 历史滚动摘要：2026-10-13 章节登场人物 ID 绑定（chapter-cast-intake 与上下文按阵容收窄）、角色编辑陈旧可见性（后由迁移影响范围判定接替），原验收见根记录与 Git 历史；本次归并 2026-10-14 Agent 模型 OpenAI 兼容接入的模块记录（主记录见根 PROGRESS）。；本次归并：2026-10-13 固定角色基准与迁移上下文模块、2026-10-14 迁移计划归属审查修复（完整验收见根进度与 Git 历史）。

- 2026-10-12 历史滚动摘要：2026-10-12 [feat] 正文校验阶段结束即时回传单项结果；主任务清单、验证结果与全量测试环境限制见仓库根目录 `PROGRESS.md`。；小说创作条件入库与复用（完整实现与验收见对应提交。）

- 2026-10-12 [feat] 章节正文重新生成——覆盖替换 + 弹框确认（跨模块需求，设计规格 `docs/superpowers/specs/2026-10-12-chapter-regen-design.md` + 实现计划 `docs/superpowers/plans/2026-10-12-chapter-regen.md`，4 任务逐一实现后清单归一；两项决策经用户确认：旧正文覆盖替换 / 弹框确认，决策见根 DECISIONS）：**本模块仅 write-chapter.ts 改动**——前置校验移除「已有正文」拒绝（getDocumentByChapter 有行即 isRegen 分流：notify「🔄 重新生成中（将覆盖现有正文）」、落库走 replaceChapterDocument 覆盖替换、事务提交后清理旧正文文件——路径相同跳过防误删、幂等容忍缺失；任一环节失败回滚删新文件旧正文零影响）；生成与校验流程与首次生成完全一致（同一会话、协议与 headless 零改动）。document-store replaceChapterDocument 与客户端重生成入口/弹框见根 PROGRESS 当日条目。AC：typecheck 3 工程 / lint / 361 用例全过（本模块净增 3 条重生成集成用例——覆盖替换成功 / 库故障回滚 / 校验抛错保旧；前置校验用例「已有正文拒绝」随行为翻转移除，既有用例全数保留）；真实端到端待用户复验
- 2026-10-12 [feat] 章节正文生成校验-修订闭环（跨模块需求，设计规格 `docs/superpowers/specs/2026-10-12-chapter-review-loop-design.md` + 实现计划 `docs/superpowers/plans/2026-10-12-chapter-review-loop.md`，6 任务逐一实现后清单归一；三项决策经用户确认：3 轮上限仍未达标保底保存最后一版并警告 / 校验模型用 Agent 会话模型 deepseek / 修订式重写，决策见根 DECISIONS）：**本模块净增 chapter-review.ts 校验 subAgent（reviewChapter 三段独立单轮 generateObject——①内容约束（世界观/章节概述/本章伏笔同源 lines）②文风相似度（≥90 合格、无启用样本 skipped 段事件零发送）③前后自洽（仅正文、kind 代码补全）+ isReportPassing + formatRevisionBlock；reviewModel 与 onProgress 注入、异常直接抛错）与 write-chapter.ts 循环化改造（生成段包进 3 轮循环、修订轮 prompt 追加【上一版正文】+【整改报告】块、3 轮保底保存警告、Options 增 reviewModel/onProgress 注入）**；shared review schema 与 write-progress 协议、headless 接线与 Key 检查收窄（write-chapter 自此始终要求 DEEPSEEK_API_KEY）、客户端进度区块见根 PROGRESS 当日条目。AC：typecheck 3 工程 / lint / 355 用例全过（本模块净增 13：chapter-review 8 + write-chapter 集成 5，既有 334 全数保留——初稿 prompt 逐字节回归、伏笔/文风注入用例全保留）；真实 LLM / 写作模型端到端待用户复验

- 2026-10-11 [feat] 章节正文生成伏笔上下文注入（复杂需求，设计规格 `docs/superpowers/specs/2026-10-11-foreshadow-prose-context-design.md` + 实现计划 `docs/superpowers/plans/2026-10-11-foreshadow-prose-context.md`，3 任务逐一实现后清单归一；两项决策经用户确认：登场伏笔仅注入卡片；回收伏笔登场章上下文=正文优先+概述兜底+预算护栏——「伏笔编辑对未写章滚动生效、剩余不一致收敛为已写正文」，是「设定与已生成内容一致性」系列讨论的第一块，决策见根 DECISIONS）：①新建 `foreshadow-context.ts` 纯函数模块（无 LLM 零 schema 迁移）——`buildChapterForeshadowContext` 把绑定到本章的伏笔分登场/回收两组（同章种收只归回收组标「登场于本章」，实现期修正计划中「同章种收仍进登场组」的规格覆盖错误），登场注入卡片全字段（表面行为/隐藏真相/注意度/埋线方式/创作目的/服务角色名——ID 解析名字未匹配兜底原 ID），回收组按登场章全局章序升序（`buildChapterOrder` 复用，更早埋设优先保正文预算）注入卡片 + 登场章上下文（`getOutlineNode` 按 ID 直查不过滤版本——归档旧版章照常解析名与正文；`getDocumentByChapter` + `readDocumentArtifact` 正文优先，FORESHADOW_PROSE_BUDGET=8000 字符预算内整条注入不截断，未生成/文件缺失/超预算降级该章概述）+ 多步回收的既往回收章概述（全局章序在当前章之前，防重复揭底），登场章节点不可解析仅注入卡片标注不计降级，无绑定伏笔返回空 lines；②write-chapter 集成——Options 增 foreshadowStore 注入（缺省默认 store），【本章伏笔】块插【下一章】块后【参考文风】段前（核心叙事上下文区，长样本文风仍留尾部），写作要求条件附加编号顺延（6=伏笔显隐与呼应要求、7=文风模仿、8=只输出正文；无附加条时「只输出正文文本」仍为第 6 条），生成前 notify「🔮 本章伏笔：登场 N 条、回收 M 条（X 条登场章正文缺失或超预算，以概述代替）」；无绑定伏笔零注入零通知（现状逐字节回归，不新增前置校验）。AC：typecheck 3 工程 / lint / 334 用例全过（净增 15：foreshadow-context 12 + write-chapter 集成 3，既有 319 全数保留）；真实 LLM / 写作模型端到端待用户复验——绑定伏笔的章生成正文，观察 notify 统计、正文对伏笔表面行为的带出与注意度服从、回收章对登场章细节的呼应

- 2026-09-28 [feat] 正文文件夹改「小说名-<创作ID前8位>」去重（简单需求快速通道，用户直接决策，见根 DECISIONS）：buildChapterDocumentPath 入参增 novelId、顶层段统一为 `<小说名>-<id前8>`——同名小说天然分属不同文件夹，rename 迁移仅更新名段（ID 段稳定）；10→11 迁移路径构造同步（SQL 增选 novel_id）；新增 output/document-writer.test.ts 4 条（sanitize 清理/回退/截断、同名不同 ID 路径分叉、-N 冲突后缀、countWords）。AC：typecheck 3 工程 / lint / 208 用例全过；mock 写作端点 e2e 新路径断言 PASS（真实库数据迁移见根 PROGRESS 当日条目）
- 2026-09-28 [feat] 正文存储改文件系统（writeChapter 落盘联动，用户明确指定需求自主直接执行，决策见根 DECISIONS）：正文内容出库入文件——`output/<小说名>/<部名>/<章名>.md`（sanitize 段清理、同名冲突 -N 后缀不覆盖），新增 `output/document-writer.ts`（build/write/read/move/remove/countWords 原语）；writeChapter 改为「写文件 → saveChapterDocument 登记元数据（file_path + 字数，content 不进库）→ 章节点绑定」，库失败回滚删除已写文件；小说 rename 经 updateFilePaths 联动迁移文件，delete 清理正文文件。SCHEMA_VERSION 10→11：documents 去 content 列增 file_path，迁移内联把存量行 content 按层级落文件（10→11 段守卫 version === 10，v10 以下库直接建 11 形态）。AC：typecheck 3 工程 / lint / 203 用例全过（新增 6：迁移 v10 落文件 1 + document-writer 经由工作流断言 + 同名冲突后缀 + 库失败回滚 + query 读取两态/删清/改名迁移 3）；真实库迁移实跑（v10 库 1 行 3094 字正文逐字落 `output/万流归序/第一部·弃子观流/第一章·取魂之夜.md`、content 列移除、file_path 回填）；mock 写作端点 e2e（临时 output 目录）——正文落盘层级与内容 PASS、元数据与绑定 PASS、query CLI 读文件拼 content

- 2026-09-28 [feat] 章节正文生成工作流 writeChapter（跨模块需求，用户明确指定需求自主直接执行，决策见根 DECISIONS，任务清单见根 PROGRESS 当日条目）：`write-chapter.ts`——前置校验（小说存在 / 章节点存在同小说类型 chapter / 概述非空拒旧数据 / 所属幕与部在 / 尚无正文一章一份 / 世界观已确认）→ 库内组上下文（书名 logline + 世界观 + 角色摘要行 + 部幕梗概情节点 + 本章概述 + 同幕前后章概述衔接）→ 写作模型 `getWritingModel()`（OpenAI 兼容端点，与 Agent 会话模型解耦，未配置回落 deepseek）单轮 generateText（无确认门，2000~3000 字约束、空结果拒绝）→ `saveChapterDocument` 单事务入库并绑定章节点 document_id + status=completed。headless 第五会话模式 `write-chapter <novelId> <chapterNodeId>`。AC：typecheck 3 工程 / lint / 全量 196 用例过（本编排集成 4：入库绑定与 prompt 上下文断言 / 五类前置校验 / 模型未配置回落 / 空正文零残留）；mock 写作端点协议级端到端（临时库）——hello→notify×2→run_finished、正文入库、绑定与 completed 落库、query CLI documents 读取。数据层 documents 表与客户端章卡入口部分见根条目

- 2026-09-22 [feat] save_field 保存策略改为「受控发散」（决策见根 DECISIONS）：标识性字段（name/gender/narrativeRole）照存用户原词不扩写（姓名只存名字本身、性别只存性别、叙事定位一句话以内），描述性字段以用户描述为种子发散丰富成 2~4 句设定文字（补充贴合细节与形象，不照抄原话，不与用户事实相悖）；SYSTEM_PROMPT 与 save_field 工具描述同步分级约束；组装校验与双重确认门不变。AC：typecheck/lint/111 用例过；真实 LLM 定向冒烟两轮——首轮暴露标识字段污染（name 混入名字来历长段、gender 混入外貌），分级修正后第二轮 name/gender/narrativeRole 干净照存、描述性字段饱满扩写（背景从一句身世扩为完整设定）；根 ARCHITECTURE 角色流程描述同步

- 2026-09-18 [docs] 建立本模块 ARCHITECTURE / PROGRESS 文档；顺带修正根架构文档两处失真：依赖边界补 `output/`（create-novel 实际导入 outline-writer）、目录树补 `workflows/index.ts`

- 2026-09-18 大纲生成前询问幕数（`askInt` 3-20 默认 5，经 `outlineSchemaForActs` refine 在 save_outline 入参层强校验，模型给错被 schema 拒绝重试；端到端 4 幕 → 恰好 4 幕）；创建流程新增可选命名步骤（ID 后大纲前回车跳过，novels 行初始化即建，已命名大纲 title 强制沿用、未命名确认后以标题回填 name / logline 回填 description）——两条均为大纲工作流形态定型的配套改造，完整 AC 见当时提交记录
- 2026-09-15 ~ 2026-10-10【滚动摘要，17 条已归并】早期建设期 6 条：大纲确认循环（save_outline 最终确认门，拒绝→修订→再确认，isDone 模式 maxSteps 12）；submit_character 整卡确认门（assembleCharacter 代码组装过 schema，杜绝模型改写漂移）；角色收集字段协议（13 字段 FIELD_SPECS，save_field 代码强制「概括→确认→保存」）；主角/核心冲突收集（generateObject 归一化 + 强约束 prompt + 确认门）；模块首建（createNovel 主编排 + worldview/outline subAgent ReAct 终态工具模式，首次端到端跑通并落盘 `output/<id>.json`）；世界观/角色接入 SQLite 持久化（世界观确认后按创作 ID upsert 1:1；角色每卡确认后增量入库 1:N，novels 行先建满足外键顺序）。另含 2026-09-18 [feat] 大纲接入 outlines 表：类型枚举瘦身为部/幕/章、outlineSchema 重构两级 + outlineSchemaFor 强校验恰好 M 部共 N 幕、先问幕数再问部数、saveOutlineTree 整树事务入库 + output 两级化落盘（真实 LLM 冒烟：2 部 5 幕模型自分配 3+2）；2026-09-23 [feat] 大纲内容入库编排层联动（saveOutlineTree 输入类型对齐 outlineSchema.parts 内容必填，梗概与关键情节点随节点入列）；2026-09-24 [feat] 第一幕章节规划——planChapters 终态确认门 + saveChapters 幕下事务建章 + `chapter-plan` 视图与 `chapter` 阶段（后自动段移除，由单幕会话沿用）；2026-09-24 [feat] 单幕章节规划 planActChapters（headless `plan-chapters` 会话模式：五类前置校验 + 库内组上下文 + 复用章节 Agent，真实 LLM 端到端 5 章入库）；2026-09-25 [feat] createNovel 移除大纲后自动规划段（会话收尾于大纲入库，章节规划归客户端幕卡手动入口，StageBar 七→六阶段）；2026-09-25 [feat] 大纲重新生成 regenerateOutline（复用大纲 Agent 入参松绑 + saveOutlineTreeNewVersion 版本切换、headless `regen-outline` 第三会话，真实 LLM 端到端实跑）；2026-09-25 [feat] 角色 AI 润色工作流 polishCharacter（前置校验三类：小说 / 角色同小说 / 世界观已确认，generateObject 以表单当前值 + 世界观单轮全字段润色、无确认门——确认在客户端表单层，headless 第四会话 `polish-character`、结果经 polish-result 协议消息回传，真实 LLM 协议级端到端 polish-result 全字段填充、库零写入）（各条 AC 与决策详见 git 历史与根 PROGRESS / DECISIONS 对应条目）；本次追加：2026-10-06 大纲新增角色自动创建、2026-10-07 伏笔树编辑与章卡预览、2026-10-10 参考文风正文注入已归档，细节见根进度、设计与 Git 历史。

## 已知 Bug

- （非阻塞）deepseek-flash 在主角归一化时可能小幅补全用户未提及字段——本模块角色 Agent 的「确认门」兜底，用户答 n 可重新描述；换更强模型可进一步降低漂移
- （恢复边界）四条主流程按分层运行实例恢复：已完成子节点直接交付，未接纳的阶段从自身入口重跑（草稿类问答可重问）。正文生成（`write-chapter`）的模型生成/审校/补丁/落盘恢复仍在 chapter-writing-agent 待办中。
- **（待修·用户可见，F2）角色润色**：同一小说第二次点「AI 润色」会直接返回第一次的结果而不调用模型（按「小说 + characterId」复用已完成根）；书库「重试角色润色」入口进入新建小说页且必报 ZodError（种子表单未持久化），结果也不会重发到表单。修复方案见「进行中」F2。
- **（待修·F6）CLI 输入关闭**：CLI 模式（`bun run dev`）在世界观追问处按 Ctrl+D 后，模型仍会被再调用一次并把未确认的世界观提交入库；stdio（Electron）路径无此问题。
- **（待修·F8）停止后运行锁**：`SIGTERM` 同步退出使根锁不释放，现状靠死进程接管兜底；若 PID 被复用，该运行会一直报「运行仍被活进程占用」且没有放弃运行入口。Windows 上 Electron 停止即强杀，每次停止都会留下此类记录。
- （环境·非产品缺陷）本机 Windows 上全量测试约有 98 项因清理临时目录报 `EBUSY` 失败（Bun 的 SQLite 句柄要到 GC 才释放，Linux 上删除已打开文件本来就成功）。本次改动涉及的文件已加 GC 重试，其余测试文件未改。

## 待办与后续接入点

### 正文章序与伏笔持续约束（2026-10-14 评估，剩余任务包待确认）

- 评估阶段完成代码链路核对与运行验证。随后用户确认并要求实现「全书章序最晚回收点为最终章、最终章揭露真相且 eval 校验」，该子范围单独交付；下列本章位置展示及中间章持续约束任务仍未开始，不计入「进行中」。
- **评估结论：反馈部分成立。** `outlines.sort` 是同父级排序，但 shared `buildChapterOrder` 已按「部 sort → 幕 sort → 章 sort」展开所有已规划章，得到从 1 起的全书章序；角色迁移通过 `chapter-context.ts` 按目标章所在全书大纲版本计算未开始 / 进行中 / 本章完成 / 已结束，计划含全书起止章序、旧值→目标、诱因与过渡，写作和内容审校同源注入。因此不存在「仅按幕内排序判断角色迁移」或「迁移完全没有阶段 prompt」的问题。
- **确认的上下文缺口：** `write-chapter.ts` 的【本章】仅包含章名与概述，没有独立的本章全书章序说明（章名不保证包含数字）；`foreshadow-context.ts` 仅选择本章登场或回收的伏笔，登场后、下一回收点前的中间章不注入该伏笔的「已埋设、尚未到回收点、不得提前揭底」约束，内容审校也缺少同一信息。全书排序已存在，缺口在上下文选择与表达。当前行为符合既有「无本章绑定零注入」设计，是后续能力补全；未验证真实模型已产生提前揭底等文学问题。
- **验证证据：** 2026-10-14 定向执行 `bun test apps/agent/src/workflows/chapter-context.test.ts apps/agent/src/workflows/foreshadow-context.test.ts apps/agent/src/workflows/write-chapter.test.ts apps/agent/src/workflows/chapter-review.test.ts`，63 pass / 0 fail；另用内存 SQLite 最小场景先规划第二幕、再规划第一幕，两幕各三章的全书序仍为 1～6（幕内 sort 各为 1～3）。迁移第 2～5 章：第 4 章为进行中、第 5 章本章完成、第 6 章参考套用新值；伏笔第 2 章登场、第 5 章回收：第 3、4 章均返回空伏笔 lines。
- **建议方案：** 复用现有树排序，按请求派生本章章序与所属大纲版本并注入 prompt，保留章节 ID 作为绑定依据；暂不新增持久化全书序列，避免先规划后幕、后补前幕时维护两套排序。序号只表示该版本当前已规划章节中的位置，补章后重新计算。伏笔需区分「本章必须体现的登场/回收」与「中间章仅需遵守的保密/连续性约束」，不可要求每章重新埋设。
- **已确认与剩余边界：** 伏笔是一个登场点加多个可选回收点，不等同于角色迁移的单一起止区间。用户已确认按全书章序最大的回收点最终收尾，前段回收推进线索/局部揭示并保留核心真相；剩余待确定的是中间章持续约束、最后回收点后是否继续提供已揭示历史、仅绑回收幕/尚无回收章如何降级。`recoveryStatus` 为卡片管理状态，不能直接当作倒序生成目标章的叙事阶段；既有回收路径允许引用归档登场章，补全过程不能无意移除该兼容能力。

任务包目标：让写作与审校共享明确的本章位置，并在伏笔中间章获得适当的持续约束。后续需求涉及上下文纯函数、编排和审校，按复杂需求串行执行、WIP = 1；本轮仅登记待确认方案。

- [ ] 任务 1：本章位置上下文｜状态：未开始｜业务目的：让模型明确本章在全书当前规划中的位置，与迁移起止章序使用同一依据｜完成判断条件：写作与审校接收一致的派生章序及版本说明；跨部/跨幕、倒序规划、补规划前幕和旧版目标章的排序正确，不依赖章名数字或入库顺序｜涉及模块：`packages/shared/src/outline-order.ts`、`chapter-context.ts`、`write-chapter.ts`、`chapter-review.ts`（优先复用已有排序，不预设改 shared 或数据库）。
- [ ] 任务 2：伏笔相对目标章的持续约束｜状态：未开始｜业务目的：埋设后到回收点之间保留真相边界，降低提前揭底与前后矛盾风险｜完成判断条件：在已实现的阶段/最终回收判断之上，中间章提供不得提前揭底的约束而不强制重提伏笔；无相关伏笔仍零注入；明确未绑章、回收幕及归档引用的持续约束处理并覆盖｜涉及模块：`foreshadow-context.ts` 及其存取接口消费。
- [ ] 任务 3：写作、修订与审校联动及回归｜状态：未开始｜业务目的：避免写作者知道持续约束而审校看不到，或把保密约束误当作正文必须出现的内容｜完成判断条件：初稿和修订稿复用同源位置/伏笔材料，内容审校同时检查端点兑现与中间章保密；新增跨部/跨幕、开放区间、多步回收、倒序生成、版本隔离及空数据回归，按最终范围执行 typecheck / lint / test 并同步架构与进度文档；真实模型的文学效果另行验收｜涉及模块：`write-chapter.ts`、`chapter-review.ts`、相关 `*.test.ts` 与模块状态文档。

- ~~`outlines` 表接入 createNovel~~（2026-09-18 完成：大纲确认后 `saveOutlineTree` 两级入库）
- ~~第一幕章节规划~~（2026-09-24 完成：大纲后 `planChapters` + `saveChapters` 幕下建章；2026-09-25 起自动段移除，改由客户端幕卡入口手动发起）
- ~~后续幕逐幕推进的章节规划~~（2026-09-24 完成：客户端幕卡入口 → `planActChapters` 单幕会话，任意未规划幕可规划）
- 章节规划修订流：同一幕重复规划章节需先降级旧章（当前重复保存被唯一索引拒绝——客户端幕卡已按「已规划隐藏入口」规避；大纲整树重生成已有版本切换流可参照）
- ~~大纲重新生成的多版本流~~（2026-09-25 完成：`saveOutlineTreeNewVersion` 降级旧树与旧章、新树 max+1 当前；历史版本行保留在库）
- 历史版本浏览 / 切换 UI：重生成归档的旧版行仅存于库（listOutlineNodes currentOnly 不见），客户端无查看/回切界面
- NovelState 内存接口保留；主流程已由 workflow_steps 重建状态并恢复，不再依赖内存常驻。更细的子 Agent 内部现场恢复留待后续设计
- 未来写作工作流：按章节概述生成正文并经 `document_id` 关联（documents 表落地后补外键）


## 流程复盘记录

- 2026-10-14 初版角色迁移上下文只验单角色，未验证多角色同字段计划的归属。现扩展纯函数与写作/审校请求集成测试，明确两名角色使用相同旧值、不同目标；矩阵与测试隔离规范见根目录 docs/character-migration-testing.md。
