# workflows 模块进度与已知 Bug

时间格式统一为 `YYYY-MM-DD`。模块建档于 2026-09-18，此前条目自根目录 `PROGRESS.md` 按模块视角回填（完整 AC 与端到端记录见根文档对应条目）。

## 进行中

（当前无）

## 已完成

- 2026-12-07 [fix] 正文五阶段校审审核修复（3 项 P1 + 8 项 P2，逐项独立提交 `bf6ec8e`…`d862415`）：旧保存入口改走修订提交事务并共用校审写锁；工作稿不可读回退最近完整版本并提供 `abandon-chapter-review` 放弃出口；初稿落盘即刷新章卡；跨阶段同源问题按证据出处合并入队并并集证据；已通过项按本轮改动触及强制复验、复验追加独立记录；`unresolved` 不计业务尝试改为有限执行重试（达上限经结算转人工）；审校邻章经 `selectRelevantProse` 按二元词重合选片段控预算；提交暂存继承基版最新作者状态；原文定位按锚点核对原位置（`quote-locate`）；过程卡问题清单按 `reviewRunId` 隔离。AC：typecheck 4 工程 / lint / 全量 892 项（85 文件）通过；各项新增回归用例，P2-8 做反向验证。明细见「已知 Bug · 正文五阶段校审审核（2026-12-07）」。

- 2026-12-07 [feat] 正文五阶段校审与修订版本。初稿先落盘，两次初审形成持久化问题队列，修复和验收各自运行，程序按冻结的重试上限推进。验收每轮完整建版，达到上限的问题随稿保存，文风独立评最终稿。验收中断能从剩余问题继续。[设计规格](../../../../docs/superpowers/specs/2026-12-07-chapter-review-revisions-design.md) · [实现与验收](../../../../docs/superpowers/plans/2026-12-07-chapter-review-revisions.md)

- 2026-12-01 [fix] 缺陷 5「润色复用旧根」修复（问题与方案见「流程审核登记」同名条目）：`runWorkflow` 新增 `reusePending`（默认 `true`），角色润色传 `false`——未传 `resumeRunId` 时不再接续「同 kind + 小说 + 目标」的未完成根，每次点击都是新根，只有显式恢复才复用既有根（`agents/workflow-runner.ts`、`workflows/agents/character-polish-agent/index.ts`）。schema 升 28：`idx_workflow_instances_root_target` 谓词加 `AND kind != 'polish-character'`，允许同小说并存多个未完成润色根；27→28 迁移段 DROP 后按基线 DDL 重建，语义只放宽不收紧（`state/db.ts`）。回归用例四处：中断后以新表单再点润色得到新 runId 且旧根 seedForm 不变、`reusePending: false` 不接续 / 缺省仍接续、v27 升 28 后润色根可并存而 create 仍唯一。AC：typecheck 4 工程 / lint / 全量 818 项（79 文件）通过；移除 `reusePending: false` 后新用例即失败，确认可复现缺陷。

- 2026-11-30 [feat] 新建小说连续采集类型、视角和受众并进行一次汇总确认。修改类型时刷新候选，修改其余项保留同组草稿的其他字段。新确认和三项写入同事务，旧版运行可继续恢复。核心冲突支持重填确认。集成测试覆盖确认前后中止、关闭连接后恢复草稿、提交故障回滚和修改后入库。

- 2026-11-27 [fix] 分层恢复审核修复（14 项，问题与修法见 [`docs/superpowers/plans/2026-11-27-workflow-recovery-fixes.md`](../../../../docs/superpowers/plans/2026-11-27-workflow-recovery-fixes.md)）：对 2026-11-26 分层恢复实现逐文件审核后逐项修复，每项独立提交并带回归用例（`5beb448`…）。要点——**F3** 建树/建章/地点/绑定/伏笔改 `runStageTx`，业务写与阶段推进同事务（此前中断后续恢复永久失败）；**F1** 伏笔细化循环整体作为一个阶段，`restart` 重进 + 每轮必须收敛（此前会死循环、饿死事件循环）；**F4** 角色入库进 `character.persist` 阶段（此前入库失败后已确认角色永久丢失）；**F7** 每次 ReAct 调用一个 `react-loop` 子实例、提示词未变才续跑（此前消息从不被读取）；**F5/F6/F8** 快照写失败与工具内用户中止都立即打断请求、CLI 的 EOF 接统一取消、SIGTERM 不再同步退出（此前 EOF 后模型空转到步数上限、根锁不释放）；复审追修 `be35135`——CLI 的 SIGINT 结束挂起的读行、工具中止保留上一完整轮次并在恢复时裁掉旧断点里的取消轮次、Electron 主动关闭 stdin 释放根锁、世界观只在 ReAct 调用成功后接纳，正文初稿 / 联合审校 / 修订传递同一取消信号并在保存前检查取消（中断的重生成保留旧正文）；**F2** 润色每次点击新请求 + 种子表单持久化 + `polish-result` 带 `runId` 且协议升 v5（此前同小说第二次润色返回旧结果、重试入口必报错）；**F9/F10/F11/F12** 根阶段指针、续跑消息回归、失败摘要与 `llm error` 归类、世界观描述持久化；**E1/C1** 内存库路径与死代码清理。AC：typecheck / lint 通过；全量真实失败集相对修复前无新增（环境类失败从 163 降至 114，另有 61 项因 E1 转绿）；新增/改动的测试文件在本机全绿。审核期间发现的已知限制见「已知 Bug」。


## 历史归档

- 2026-11-26 [归档摘要] Workflow 与 Agent 循环分层恢复：schema 26 以 `workflow_instances` 替代三张旧运行表，新增 `workflow-context`（阶段原语与同事务提交）/ `workflow-runner`（根调度与失败分类）/ `cancellation`（统一取消），四条主流程全部迁入，`runReactAgent` 按 SDK step 持久化消息；25→26 迁移舍弃旧运行记录、业务数据完整保留。完整实现与验收见 Git 历史与「分层运行实例与恢复」架构章节。
- 2026-11-09～2026-11-26 [归档摘要] Agent 模块按调用关系归拢，正文接入共享审校前缀、独立校审模型及带引文的联合审校。既往验收见 Git 历史与正文审校设计。

- 2026-11-09 [归档摘要] Agent 归拢到各自的同名目录。新建小说的世界观、角色、大纲、角色补全、受众分析和冲突整理接入活动状态与工具提问关联。完整验收见根进度与 Git 历史。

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
- （恢复边界）四条主流程按分层运行实例恢复：已完成子节点直接交付，未接纳的阶段从自身入口重跑（草稿类问答可重问），已接纳则从循环的已保存消息续跑。正文生成（`write-chapter`）的模型生成/审校/补丁/落盘恢复仍在 chapter-writing-agent 待办中。
- （后续需求）**没有放弃运行入口**：确定性失败且重试也无法成功的根（例如幕已被大纲换版归档）会一直留在「继续上次创作」列表里，只能靠删除小说清除。需要新增「放弃此运行」动作。
- （升级边界）修复前已处于「建章已提交、阶段结果未提交」状态的根不做数据修复，仍需人工处理。
- （环境·非产品缺陷）本机 Windows 上全量测试约有 114 项因清理临时目录报 `EBUSY` 失败（Bun 的 SQLite 句柄要到 GC 才释放，Linux 上删除已打开文件本来就成功）。改动涉及的测试文件已加 GC 重试，其余文件未改。
- （测试基础设施）仓库内多个测试文件用 `mock.module("ai")` 替换 SDK，同进程并行时会互相覆盖全局 `fetch`；需要真实 SDK 的用例应放独立子进程（`react-persist-failure.test.ts`、`react-loop.test.ts` 已按此组织）。

### 正文五阶段校审审核（2026-12-07）

审核提交 `0dcd15b`，共 3 项 P1、8 项 P2，**已全部修复**（每项一个提交，`bf6ec8e`…`d862415`）。全量 892 项测试通过（86 个文件），`bun run typecheck` 和 `bun run lint` 通过；新增回归用例逐项对应下列问题，且对 P2-8 做过「还原旧逻辑即失败」的反向验证。审核时用临时 SQLite 与渲染组件复现了标注「已复现」的 4 项，其余来自代码核对。真实模型未参与本次审核与修复。[设计规格](../../../../docs/superpowers/specs/2026-12-07-chapter-review-revisions-design.md)

#### P1

- **旧保存入口能覆盖已登记的正文版本（已复现）**。基础校审进行时，调用旧保存逻辑可改写当前版本，正文 ID、修订号和历史版本数保持原值，导致审校引文指向已变更的文本，原稿无法从历史找回。旧 CLI 和 Electron IPC 应共用修订提交事务及校审写锁。[query.ts](../query.ts#L583) · [document-store.ts](../state/document-store.ts#L377)
  - **已修复（`bf6ec8e`）**：`updateDocumentContent` 不再原地覆盖，改为新建人工修订版并提升为当前（旧版与问题快照保留），同事务校验校审写锁；`documentSavedSchema` 增加 `revision`、`id` 改为保存后当前版 ID；客户端按新 ID 更新详情并刷新，草稿仓把未保存输入延续到新版本。
- **工作稿缺失会长期锁章（已复现）**。重生成停在验收阶段时移走检查点，连续两次恢复均报文件不可读，任务继续保持活动，旧当前版仍可读但无法暂存人工修订。需要保留已落盘版本，并提供放弃任务或从最近完整版本重启的出口。[revision-review.ts](agents/chapter-writing-agent/revision-review.ts#L438)
  - **已修复（`cf2d476`）**：验收阶段工作稿不可读时回退最近完整版本继续结算并 notify；新增 `ChapterReviewStore.abandon`、query `abandon-chapter-review`、IPC 与章卡「放弃本次校审」入口（二次确认，版本与问题清单保留）。
- **初稿落盘后章卡未刷新（已复现）**。`drafting` 已发送预分配的 `documentId`，`review-basic` 只增加 `revision`。零问题流程的组件回放直到 `run_finished` 才触发首次刷新，作者在校审期间读不到初稿。需要识别首次出现有效修订号的进度事件。[PreviewPane.tsx](../../../../apps/client/src/components/PreviewPane.tsx#L441)
  - **已修复（`88e647e`）**：改为识别首个带有效修订号的进度事件触发刷新，之后仅在换版本（documentId 变化）时再刷新。

#### P2

- **跨阶段重复入队**。基础和逻辑阶段的问题类型集合互斥，去重键含类型和完整证据。例如同一句错称谓同时违背伏笔真相时，会进入两套修复预算。应合并同源问题并保留两阶段证据。[revision-review.ts](agents/chapter-writing-agent/revision-review.ts#L107)
  - **已修复（`6e1d598`）**：改为按「共享任一证据出处」判同源，保留先入队类别与指导，后续阶段证据并入同一条。
- **后续补丁可使已通过的问题复发而跳过复验**。程序只看上一轮验收短引是否从全文消失。同一句仍在别段，或相关事实改动而短引保留时，旧问题继续显示已修复。应按本轮编辑触及的目标和相关证据触发复验。[revision-review.ts](agents/chapter-writing-agent/revision-review.ts#L447)
  - **已修复（`d15c082`）**：统计本轮补丁触达的段号 / 原句 / 改动前后文本，已通过项的目标或证据与之重叠即复验；短引消失保留为兜底。
- **复验覆盖原轮次记录**。后一次复验覆写上次尝试的验收结论、理由和引文，过程卡会把后续失败挂在原修复轮次下。应按轮次追加复验记录。[revision-review.ts](agents/chapter-writing-agent/revision-review.ts#L332)
  - **已修复（`5abbc05`）**：复验追加只带结论的独立记录，原修复轮次保留；过程卡按「第 N 轮复验」区分展示。
- **定位失败耗尽业务尝试次数**。`unresolved` 会计入 `attempts`，且无法通过验收，连续三次即可关闭一项从未收到有效补丁的记录。应将定位失败纳入有限的执行重试或中断处理。[revision-review.ts](agents/chapter-writing-agent/revision-review.ts#L226)
  - **已修复（`655dfcf`）**：定位失败保持 pending、不计业务尝试，按历史尾部连续 `unresolved` 做执行重试；达上限经结算转人工并保留真实原因；结算仍有待修复项时回到修复阶段。
- **长邻章全文超出模型请求预算**。阶段 1、2 和逐项验收反复注入邻章全文，恢复还会复用同一超长快照。应使用有出处的相关片段和按需补读。[index.ts](agents/chapter-writing-agent/index.ts#L361)
  - **已修复（`8cf3e19`）**：新增 `selectRelevantProse`，按与本章内容的二元词重合挑段落并标注原文段序，4000 字符预算；全无重合回退首尾；收窄时 notify。
- **暂存提交覆盖较新的定稿状态（已复现）**。从草稿暂存后将基版标为定稿，再提交暂存会提升一份草稿。提交事务应重新核对基版作者状态，并继承最新状态或报告冲突。[document-store.ts](../state/document-store.ts#L244)
  - **已修复（`58937bb`）**：提交事务内读基版当前状态，暂存行尚无状态时才写入；已有不覆盖。
- **人工改写后可跳到错误原句**。定位只查当前全文中的唯一短引。原锚句删除后，若另一段仍有同样短引，就会跳到该段。应验证原位置，无法确认时显示「原位置已变化」。[OutlineNodeCard.tsx](../../../../apps/client/src/components/OutlineNodeCard.tsx#L277)
  - **已修复（`dc8091d`）**：新增 `quote-locate`，先按「前后缀 + 原句」核对原位置；位置已变标「原位置已变化」、原句消失标「正文已改动」，均不提供跳转；高亮改用核对后的真实区间。
- **重生成过程可显示上一任务的问题清单**。新任务首条问题事件到达前，过程卡从小说详情回读旧问题，缺少校审任务 ID 匹配。应按当前任务隔离问题清单。[PreviewPane.tsx](../../../../apps/client/src/components/PreviewPane.tsx#L543)
  - **已修复（`d862415`）**：只认与当前任务 `reviewRunId` 相同的详情记录，否则用本任务已收到的问题；已做「还原旧逻辑即失败」的反向验证。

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

### 流程审核登记（2026-11-30，只登记、暂不修复）

- **背景**：用户要求通读代码审核小说 Agent 流程的重大缺陷与可优化流程，口径为「先不管小 bug、正文生成流程尚无稳定方案可先忽略」；结论按用户指示登记于此，**暂不开始代码修复**。
- **范围**：新建小说 `create`、单幕章节规划 `plan-chapters`、大纲重新生成 `regen-outline`、角色润色 `polish-character` 四条可恢复流程及其恢复基础设施（`agents/workflow-context.ts`、`agents/workflow-runner.ts`、`agents/react.ts`、`state/workflow-instance-store.ts`），以及直接影响流程的客户端触点（恢复入口、停止语义、确认后的可编辑性、大纲重生成弹窗）。正文生成（`write-chapter`、联合审校、段落补丁）不在本次范围。
- **验证口径**：标「已复现」的两项（缺陷 3a、缺陷 5）用仓库外脚本沿真实代码路径跑通；其余为代码路径阅读结论——**未在 Electron 中实跑，也未用真实模型验证触发概率**。审核基线为 `3b2fe9a`；2026-12-01 提交前按 `857abf1` 之后的 `master`（`1d35f0b`）逐项复核并刷新了行号，其中缺陷 1b 已被该提交解决。agent 侧路径相对 `apps/agent/src/`，客户端路径相对 `apps/client/src/`。
- **编号与状态**：「缺陷 N」「优化 N」只在本小节内唯一，引用时带「流程审核登记」前缀。除注明已解决者外全部未开始；「完成判断条件」是审核给出的建议口径，开工前仍按需求指南确认任务包。
- **总体判断**：主干是扎实的——分层恢复、确定性入库与阶段推进同事务、确认即接纳。问题集中在三处：设定层写一次即冻结、以自由文本名字做关联键、全链路没有增量修订。

#### 缺陷（按影响排序）

- [ ] 缺陷 1a：世界观加确认门，并提供事后编辑入口｜状态：未开始｜业务目的：世界观被下游全程引用之前，用户能看到并能否决，发现错误后能更正｜涉及模块：`workflows/agents/worldview-agent`、`workflows/create-novel.ts`、`state/worldview-store.ts`、`query.ts`、客户端 `ReadOnlyProfiles`
  - 现状：世界观 Agent 的 `submit_worldview` 被调用即记录为结果，没有用户确认（`workflows/agents/worldview-agent/index.ts:59-62`）；随后 `persist` 阶段直接入库，`present` 展示发生在入库之后（`workflows/create-novel.ts:186-193`）。事后没有任何修改途径：`saveWorldview` 全仓唯一调用点是 `workflows/create-novel.ts:187`，`query.ts` 没有世界观命令，客户端 `components/library/ReadOnlyProfiles.tsx:52-67` 只读。
  - 后果：世界观（尤其禁忌 taboos）是大纲、章节规划与正文全程遵循的硬约束，模型整理出错即成为不可更正的设定；也与根 ARCHITECTURE「确认后 upsert 入库」的表述不一致。
  - 建议方向：`persist` 前增加携带 worldview 视图的 `askConfirm`（拒绝 → 反馈 → 重新整理）；增加 `update-worldview` 查询命令与客户端编辑入口（store 已是 upsert）。修改世界观后对下游的失效规则与「优化 2」一并设计。
  - 完成判断条件：世界观入库前必经用户确认，拒绝后可按反馈重新整理；已入库小说可在客户端查看并修改世界观，修改后的值进入大纲重生成、章节规划与正文生成的上下文。
- [x] 缺陷 1b：核心冲突加确认门；类型 / 视角 / 受众 / 核心冲突可查看、可编辑｜状态：已由 `857abf1` 解决（2026-12-01 复核）
  - 审核时的现状（基线 `3b2fe9a`）：核心冲突经 `generateObject` 归一化后由阶段 `commit` 直接保存，没有确认门，与根 DECISIONS 2026-09-15 的记载不一致；类型、叙事视角、受众、核心冲突四项在客户端零展示、零编辑，详情查询也没有回传 `narrativePov`——第一题选错类型后既改不了也看不见，而重生成大纲读取的正是这几项。
  - 现状（`857abf1`）：新建会话把类型、视角、受众与补充说明合并为 `novel-basics` 卡片确认，可逐项重选后再确认（`workflows/create-novel.ts:265-304`）；核心冲突归一化后经 `conflict` 视图确认，拒绝则重新描述（同文件 208-225 行）；`query.ts:161` 已回传 `narrativePov`；书库「小说信息」可查看并编辑四项（客户端 `components/library/NovelInfo.tsx`，经 `set-novel-creation-params` 部分更新）。
  - 遗留：在书库修改创作条件后，既有大纲、已规划的章节与已写正文不受影响也没有提示；此后发起的章节规划（叙事视角）与大纲重生成（四项）会读取新值，新旧内容之间没有一致性检查——归入「优化 2」。
- [ ] 缺陷 1c：自动建卡加批量过目，未绑定章节前允许删除或修正｜状态：未开始｜业务目的：模型代写的角色卡不应未经审阅就成为不可改的永久设定｜涉及模块：`workflows/agents/auto-character-agent`、`state/character-store.ts`、`query.ts`、客户端角色预览
  - 现状：大纲确认门与章节规划确认门展示的只是「名字 + 一句话定位」（大纲侧 `newCharacters`，章节侧由逐章登场清单派生）；`autoCreateCharacters` 把模型补齐的完整卡经 `characterStore.addCharacter` 直接入库（`workflows/agents/auto-character-agent/index.ts:116-138`，入库在 131 行），即成为「只增不改」的固定基准。全仓没有删除或修改角色的路径：`query.ts` 只有 `add-character`，`update-character` 显式拒绝，`DELETE FROM characters` 只出现在删除整本小说的级联里（`state/novel-store.ts:143`）。
  - 后果：一次大纲通常引入多名新角色，渴望 / 恐惧 / 背景 / 结局方向全部由模型代写；任何一张写歪都是永久设定，并被 `list_characters`、章节规划登场名单与正文角色参考持续引用。角色迁移表达的是剧情中的变化且需要绑定章节，不能用来更正基准。
  - 建议方向：自动建卡完成后增加一道批量过目（逐卡确认 / 修改 / 合并到已有角色 / 删除）；或至少对尚未被任何章节点 `character_ids` 绑定、且无迁移记录的角色开放删除与基准修正。
  - 完成判断条件：自动入库的角色卡在进入下游前被用户过目，或存在可用的删除 / 修正路径；删除不留下悬空的章节点绑定、伏笔服务角色与迁移记录（或明确拒绝并提示）。
- [ ] 缺陷 2a：大纲确认视图展示每幕关键情节点｜状态：未开始｜业务目的：情节点是章节规划的主要输入，用户不应在没看到它的情况下确认大纲｜涉及模块：`workflows/agents/outline-agent`、`workflows/regen-outline.ts`、`ui/cli-channel.ts`、客户端 `ViewCard`
  - 现状：`save_outline` 的确认视图用 `detail: "confirm"`（`workflows/agents/outline-agent/index.ts:195-198`）；客户端 `components/ViewCard.tsx:102` 只在 `detail === "full"` 时渲染 `keyPlotPoints`，CLI 的 `formatOutlineForConfirm` 同样不输出。新建流程要等确认完成、`createOutline` 返回之后才以 full 视图展示（`workflows/create-novel.ts:443`，此时接纳凭据已落库）；大纲重新生成流程确认后直接换版入库，没有 full 展示（`workflows/regen-outline.ts:128-184`）。
  - 后果：用户是在没有看到情节点的情况下确认了大纲；想改情节点只能在入库后到结构树里看，而结构树里改不了（见缺陷 4a）。
  - 建议方向：确认视图携带情节点（客户端 confirm 分支渲染 `keyPlotPoints`，CLI 文本同步），或在确认前先 `present` full 视图。
  - 完成判断条件：新建与重生成两条流程的大纲确认门都能看到每幕情节点；确认视图与提问保持原子绑定。
- [ ] 缺陷 2b：幕数 / 部数在看到初稿后仍可调整｜状态：未开始｜业务目的：结构不满意时不必确认一份不想要的大纲｜涉及模块：`workflows/create-novel.ts`、`workflows/regen-outline.ts`、`workflows/agents/outline-agent`
  - 现状：`size` 阶段在生成前提问并缓存（`workflows/create-novel.ts:420-429`、`workflows/regen-outline.ts:131-140`），`saveOutlineInputSchemaFor` 强校验恰好 N 部 M 幕（`workflows/agents/outline-agent/index.ts:101-106`）。用户看过初稿后说「太多了，压成 3 幕」，模型受 schema 约束无法执行；阶段结果已缓存，恢复也不会重问。
  - 建议方向：确认门的反馈阶段允许改变结构（识别到数量变化意图时以 `restart` 重入 `size` 阶段），或提供「换幕数 / 部数重新生成」入口。
  - 完成判断条件：在大纲确认循环内可以改变幕数 / 部数并重新生成；重入 `size` 阶段后旧提案作废，恢复不产生重复建树。
- [ ] 缺陷 3a：幕名 / 章名唯一性改为 schema 硬校验，数据类校验失败直接告知用户【已复现】｜状态：未开始｜业务目的：一份能通过确认门的大纲不应让后续章节规划无解｜涉及模块：`workflows/agents/outline-agent`、`workflows/agents/chapter-agent`、shared `outline.ts` / `chapter.ts`
  - 现状：`saveOutlineInputSchemaFor`（`workflows/agents/outline-agent/index.ts:77-107`）校验部 / 幕数量、三组清单的内部去重与伏笔引用的幕顺序，但不校验幕名唯一；幕名全书唯一只靠 system prompt（同文件 26 行）。伏笔引用了重名幕时 `actOrderIndex`（70-74 行）返回 undefined 才会被拒绝，没有被伏笔引用的重名幕可以通过。
  - 复现结果：两部各含「第一幕 / 第二幕」的大纲（2 部 4 幕、无伏笔）通过 `save_outline` 入参校验；入库后对「第一幕」「第二幕」任一幕做章节规划，`validateChapterForeshadowPlan` 在入口处即返回「全书大纲中的目标幕必须真实且名字唯一，无法验证歧义引用」（`workflows/agents/chapter-agent/index.ts:119-120`），与规划内容无关。只有一处重名时，未重名的幕不受影响。
  - 后果：该错误经 `save_chapters` 的工具返回值交回模型（`workflows/agents/chapter-agent/index.ts:270-271`），模型无法通过修改规划修复，重试到步数耗尽后以 `ReactTerminalError`「章节 Agent 未能在 N 步内完成规划」失败。用户看到的错误与真实原因无关，重试必然再失败，唯一出路是整本重新生成大纲。多部大纲时这种命名并不违反 schema，是否常见取决于模型——未用真实模型验证。
  - 同类隐患：同一幕内章名唯一同样只靠 prompt（`workflows/agents/chapter-agent/index.ts:29`），`chapterPlanSchema` 与 `saveChaptersInputSchema` 都不校验；章名是伏笔登场 / 回收绑定与正文文件路径的匹配键，重名章未被伏笔引用时可以入库。
  - 建议方向：两个入参 schema 各增加名称唯一 refine（硬拒绝，模型可自行改名重试）；`validateChapterForeshadowPlan` 中针对库内数据、模型无法修复的错误改为直接抛可读错误给用户。
  - 完成判断条件：重名幕 / 重名章无法通过各自的入参校验；存量含重名幕的库在章节规划入口得到指向真实原因的可读错误，而不是模型步数耗尽。
  - 复现步骤：临时环境直接调用 `saveOutlineInputSchemaFor(4, 2).safeParse(outline)` 与 `validateChapterForeshadowPlan(plan, input, { unboundForeshadows: [], recoverableForeshadows: [] })`，`input.fullOutline` 按入库后的幕 ID 组装；不需要模型调用。审核时的脚本在仓库外 `/tmp/novel-agent-audit/verify-dup-acts.ts`（临时目录，可能已不存在）。
- [ ] 缺陷 3b：登场名单的名字匹配增加近似确认，避免错字自动建出重复角色｜状态：未开始｜业务目的：已有角色名字写错一个字不应产生一张新的永久角色卡｜涉及模块：`workflows/agents/chapter-agent`、`workflows/agents/auto-character-agent`、`workflows/plan-act-chapters.ts`、客户端 `ViewCard`
  - 现状：章节规划的「本次规划新增角色」由逐章登场名单对角色库做 trim 全等 diff 派生（`workflows/agents/chapter-agent/index.ts:274-277` → `filterNewCharacters`），确认后经 `autoCreateCharacters` 入库（`workflows/plan-act-chapters.ts:257-295`）。已有角色的名字写错即被当作新角色：模型据一句 role 补齐整卡，入库后成为不可改、不可删的基准（见缺陷 1c）。
  - 后果：用户只能在确认视图的「本次规划新增角色」里靠肉眼发现错字，拒绝一次即整份规划重新生成。
  - 建议方向：对未匹配的名字做近似匹配（编辑距离 / 去掉称谓后缀），命中已有角色时在确认视图标出「未匹配：X（最接近：Y）」并由用户选择归并或确认新建；或在入库前要求模型用 `list_characters` 的真名复核。
  - 完成判断条件：错字的已有角色名不会静默产生新角色卡；用户在确认门即可完成归并或确认新建。
- [ ] 缺陷 3c：新建流程中同名角色不得静默复用旧行｜状态：未开始｜业务目的：用户确认的角色卡与实际入库的内容必须一致｜涉及模块：`workflows/create-novel.ts`、`state/character-store.ts`
  - 现状：角色 `persist` 阶段按姓名 trim 全等查找库内已有角色，命中则保留旧行、不写新卡，却把用户刚确认的新卡作为交付值返回并放进后续大纲参数（`workflows/create-novel.ts:356-361`：`saved = existing ?? addCharacter(...)`，返回 `{ character, id: saved.id }`，其中 `character` 是新卡）。`characters` 表对 `(novel_id, name)` 没有唯一约束。
  - 后果：大纲 Agent 的 `list_characters` 返回旧卡，而 prompt 里的 `characters` 是新卡；恢复时名单由交付值重建，两者继续分叉。这个分支的用意是恢复时幂等，但把「恢复同一张卡」与「另一张同名卡」混为一谈。
  - 建议方向：恢复幂等改由 `runChild` 对已完成子实例的直接交付来保证，同名的新卡应拒绝保存并提示改名或选择沿用已有角色。
  - 完成判断条件：同名角色不会出现「确认内容 ≠ 入库内容」；恢复路径仍不重复提问已确认的角色。
- [ ] 缺陷 4a：大纲节点、章节节点与章节规划的修订流｜状态：未开始｜业务目的：改一个章名、一处概述不应迫使整本重生成大纲｜涉及模块：`state/outline-store.ts`、`query.ts`、`workflows/plan-act-chapters.ts`、客户端 `OutlineNodeCard` / `PreviewPane`
  - 现状：部 / 幕节点与章节点在客户端全部只读（`components/OutlineNodeCard.tsx:100-121`），agent 侧 `updateOutlineNode` 除登场角色绑定（`state/outline-store.ts:419`）外没有调用方，`query.ts` 没有节点编辑命令。一幕的章节规划确认后即锁定：`workflows/plan-act-chapters.ts:162-168` 拒绝再次规划，客户端对已有章节的幕隐藏入口（`components/OutlineNodeCard.tsx:27-28`）。地点同样只读。与本节既有的「章节规划修订流」待办是同一问题。
  - 建议方向：分三层——① 节点内容就地编辑（改名、概述、情节点），写入前校验名称唯一并同步伏笔引用；② 幕级「重新规划章节」，把该幕旧章降级归档（复用大纲换版的 `is_current_version` 机制）后重走 `plan-chapters`，旧章正文与伏笔绑定的去向需明确；③ 单章修订（改名 / 改概述 / 调整登场角色）。
  - 完成判断条件：不重新生成整本大纲即可修改幕 / 章节点内容，并可对已规划的幕重新规划；归档章节的正文与伏笔绑定有明确去向并告知用户；修订后该幕已有的未完成 `plan-chapters` 根不被静默悬挂。
- [ ] 缺陷 4b：大纲重生成的警告如实说明已写正文的去向｜状态：未开始｜业务目的：用户在换版前应知道已写正文会从界面消失｜涉及模块：`workflows/regen-outline.ts`、`state/outline-store.ts`、`query.ts`、客户端 `OutlineRegenDialog` / `PreviewPane`
  - 现状：换版只把 `outlines` 行降级归档（`state/outline-store.ts:297-312`），`documents` 行与正文文件保留并仍指向归档章节点；但 `query.ts:121-122` 只返回当前版本节点，正文按章节点 ID 匹配（`components/PreviewPane.tsx:499`），归档章的正文在界面上不可达，也没有历史版本查看 / 回切（本节既有待办）。弹窗只说明「已生成的章节数据将随旧大纲一并清空（…归档为历史版本，库中保留）；世界观与角色不受影响」（`components/OutlineRegenDialog.tsx:39-42`），没有提到正文；agent 侧前置校验只检查小说、世界观与角色（`workflows/regen-outline.ts:107-121`），不检查是否已有正文。旧伏笔行与旧章节的角色迁移同样留在旧版本上。
  - 后果：写了若干章之后点「重新生成大纲」，全部已写正文从界面消失，事前没有任何提示。
  - 建议方向：弹窗列出受影响的章节数与正文数量，并明确「正文将从界面不可见（文件仍在输出目录）」；有正文时要求二次确认，或提供可回切的历史版本；与「历史版本浏览 / 切换 UI」待办一并推进。
  - 完成判断条件：重生成前用户能看到将受影响的已写正文数量与后果；存在历史版本的查看与回切路径，或明确记录为暂不提供并在弹窗中如实说明。
- [x] 缺陷 5：润色每次点击应为新请求｜状态：已解决（2026-12-01）｜业务目的：用户改了表单再点润色，得到的必须是基于当前表单的结果｜涉及模块：`workflows/agents/character-polish-agent`、`agents/workflow-runner.ts`、`state/db.ts`
  - 审核时的现状（基线 `c8d0e34`）：`polishCharacter` 注释写明「每次点击都新建根」，但它把 `targetId` 设为 `characterId ?? null` 后交给 `runWorkflow`；`runWorkflow` 在未传 `resumeRunId` 时一律先按「小说 + kind + 目标」查找未完成根并接续，唯一索引 `idx_workflow_instances_root_target` 也只保证同目标至多一个未完成根。接续时 `validate_form` 阶段结果里缓存的 `seedForm` 被直接复用，于是第二次点击沿用第一次的表单。
  - 现状（2026-12-01 修复）：`runWorkflow` 新增 `reusePending?: boolean`（默认 `true`，保持 create / plan-chapters / regen-outline 的隐式接续语义），润色传 `false`——只有显式 `resumeRunId` 才复用既有根（`agents/workflow-runner.ts`）；schema 升 28，唯一索引谓词增加 `AND kind != 'polish-character'`，允许同小说并存多个未完成润色根（`state/db.ts`，27→28 迁移段先 DROP 再按基线 DDL 重建）。恢复入口不受影响：`resume-workflow.ts` 仍按 runId 精确恢复并读该根自己的 `validate_form.seedForm`。
  - 验证：新增用例覆盖「中断后以新表单再点润色 → 新 runId、prompt 含新种子、旧根 seedForm 未被改写」（`workflows/agents/character-polish-agent/index.test.ts`）、「`reusePending: false` 不接续未完成根 / 缺省仍接续」（`agents/workflow-runner.test.ts`）、「v27 升 28 后润色根可并存，create 仍受唯一约束」（`state/db.test.ts`）。修复前该润色用例第二次点击得到同一 runId（已实测复现）。
  - 遗留：多个未完成润色根会留在恢复列表累积，其清理与「放弃运行」一并归缺陷 6。
- [ ] 缺陷 6：中途退出的「未命名小说」有标识、可清理，并提供放弃运行｜状态：未开始｜业务目的：试一下就退出的新建流程不应在书库里持续累积垃圾，确定性失败的运行不应永久挂在恢复列表｜涉及模块：`workflows/create-novel.ts`、`query.ts`、客户端 `NovelSwitcher` / `LibraryPage` / `App`
  - 现状：`createNovel` 在第一条提问之前就创建 novels 行（`workflows/create-novel.ts:99`），任何一次中途退出都会在书库留下一条记录。名称为空时客户端显示「未命名小说」（`components/library/NovelSwitcher.tsx:162`、`components/library/LibraryPage.tsx:120`），没有「未完成」标识，唯一的线索是选中后的「继续上次创作」卡片（`App.tsx:580-621`）；`pendingRuns` 只在浏览页读取，书库整页看不到哪本小说有未完成运行。
  - 关联：「没有放弃运行入口」已在「已知 Bug」登记为后续需求——确定性失败的根（幕已被大纲换版归档，`workflows/plan-act-chapters.ts:155`；新建任务的树已被其他流程写入等）永久留在恢复列表。它与本条的半成品小说叠加，是用户最先撞到的墙。
  - 建议方向：列表项标注「未完成」并显示所处阶段；对尚未到达大纲阶段的 `create` 运行提供超时清理或「放弃并删除」；novels 行的创建可推迟到首个有效回答之后（需同步调整根实例引用 novels 外键的建行时序）；新增「放弃运行」动作，放弃时一并判断该小说是否已无任何有效进展。
  - 完成判断条件：书库列表能区分未完成与已完成的小说；放弃一条未到达大纲的新建运行后不残留无主 novels 行；放弃任意根运行后它从恢复列表消失且不影响其他小说数据。
- [ ] 缺陷 7：恢复入口按运行类型进入对应页面并显示阶段｜状态：未开始｜业务目的：用户能看出自己在继续哪一条流程、到了哪一步｜涉及模块：客户端 `App.tsx`、`CreationFlow`、`ChapterPlanFlow`、`OutlineRegenFlow`
  - 现状：恢复卡片对 `create` / `plan-chapters` / `regen-outline` 三类一律 `setResumeRunId(run.id)`（`App.tsx:608`），而 `App.tsx:439-450` 在 `resumeRunId` 存在时只渲染 `CreationFlow`（标题「继续创作流程」）。agent 侧 `workflows/resume-workflow.ts` 按根类型分发本身是正确的。章节规划恢复时 agent 发出 `stage: "chapter"`，`CreationFlow` 退化为单步侧栏，但没有 `ChapterPlanFlow` 的本幕资料栏；大纲重生成恢复时侧栏显示的是新建小说的阶段列表。卡片不显示运行所处阶段，而 `pendingRuns` 摘要里已有 `stage`。
  - 建议方向：卡片按 `run.kind` 路由到 `CreationFlow` / `ChapterPlanFlow` / `OutlineRegenFlow`，并展示阶段。
  - 完成判断条件：三类未完成运行各自在对应页面恢复，页面头部显示类型与所处阶段。
- [ ] 缺陷 8：主角判定不再是无出口的必填循环｜状态：未开始｜业务目的：任何措辞下用户都能结束角色阶段｜涉及模块：`workflows/create-novel.ts`
  - 现状：`hasProtagonist` 用 `narrativeRole.includes("主角")` 判断（`workflows/create-novel.ts:377`），`narrativeRole` 是模型照存用户原词的自由文本：「主人公」「女主」「反派」判否，「主角的师父」判是。判否时进入不带 `optional` 的必填提问（384-386 行），没有结束分支；正常分支才有「直接回车结束」（387-392 行）。恢复时角色阶段结果尚未提交，会原样重进该循环。
  - 后果：首位角色的叙事定位不含「主角」二字的用户无法结束角色阶段，只能中断并放弃整本。
  - 建议方向：改为可选提问并允许用户确认「就此结束」；主角判定改用受控枚举，或由用户在整卡确认时指定，而不是子串匹配。
  - 完成判断条件：任意叙事定位措辞下用户都可以结束角色阶段；缺少主角时给出警告而不是强制循环（或由用户确认是否强制）。

#### 流程优化（可与上述缺陷合并推进）

- [ ] 优化 1：确认门支持就地修改或结构化补丁｜状态：未开始｜业务目的：小改动不需要模型整体重生成｜涉及模块：`ui/channel.ts`、shared `protocol.ts`、大纲与章节两个 Agent、客户端 `ViewCard`
  - 现状：`UiChannel` 的确认只有「确认 / 文本反馈」两种应答；任何修改意见都由模型重新生成整份产物（`save_outline`、`save_chapters` 均为全量入参）再整体确认。改一处会连带重写其他部分，每次往返都是一次完整生成。
  - 建议方向：确认视图可就地编辑后回传，或给模型一个结构化 patch 工具（只改命中的部 / 幕 / 章 / 清单项）。与缺陷 2a、2b 同属「把确认门做成真正的评审」。
  - 完成判断条件：对大纲或章节规划的小改动不需要模型整体重生成，未改动部分逐字保持。
- [ ] 优化 2：分层修订的失效规则｜状态：未开始｜业务目的：设定被修改后，界面能指出受影响的范围并给出下一步｜涉及模块：缺陷 1a / 1c 的编辑入口、缺陷 4a 的修订流、书库「小说信息」（`857abf1`）
  - 现状：缺陷 4a 是「完全没有修订路径」；本条指修订的规则设计——设定层（创作条件、世界观、角色基准）在尚未规划章节前应当可改，改动后使下游阶段失效并明确告知；已规划章节后则需要显式的失效与重建流程。创作条件已可在书库编辑（`857abf1`），但修改后既有大纲、已规划的章节与已写正文不受影响也没有提示；此后发起的章节规划（`workflows/plan-act-chapters.ts:180` 读取叙事视角）与大纲重生成（`workflows/regen-outline.ts:147-150` 读取四项）会直接使用新值，新旧内容之间没有一致性检查。
  - 建议方向：以大纲版本为界——未规划任何章节时，设定修改只使大纲失效（提示重新生成）；已有章节规划后，设定修改提示影响范围并要求确认。
  - 完成判断条件：任一设定被修改后，界面指出受影响的大纲 / 章节 / 正文范围，并给出下一步操作。
  - 附带：根 DECISIONS 2026-10-15 仍记载叙事视角「不做事后编辑入口」，与 `857abf1` 的实现不一致，开工时一并补决策记录。
- [ ] 优化 3：用稳定标识替代名字匹配｜状态：未开始｜业务目的：从根上消除缺陷 3 一类问题｜涉及模块：shared `outline.ts` / `chapter.ts` / `foreshadow.ts`、大纲与章节两个 Agent、`workflows/foreshadow-intake.ts`、`workflows/agents/chapter-agent/chapter-cast-intake.ts`
  - 说明：缺陷 3a / 3b / 3c 是名字作关联键的三个具体后果，本条是系统性方案——生成阶段由模型给角色、幕、章分配短键，清单与绑定指令一律引用短键，名字只在最终展示时出现，入库时由代码解析为 ID。改动面覆盖四个 schema、两个 Agent 的 prompt 与校验、伏笔与登场角色两个入库模块；在落地之前先做缺陷 3 的硬校验。
  - 完成判断条件：清单与绑定指令不再以名字作为匹配键；缺陷 3 的三类场景在新方案下不可触发。
- 优化 4：自动建卡后的批量过目——与缺陷 1c 同一项，不重复登记。
- [ ] 优化 5：章节规划拆分载荷，并补齐规划上下文｜状态：未开始｜业务目的：降低章节规划因校验退回而空转的概率，让章节概述有禁忌与角色内核可依｜涉及模块：`workflows/agents/chapter-agent`、`workflows/plan-act-chapters.ts`
  - 现状：`save_chapters` 一次调用要返回章节规划（含逐章登场名单）、新伏笔及其多幕回收计划、登场绑定、回收绑定、新增地点五组数据，`validateChapterForeshadowPlan` 对其中多类交叉引用做强校验，任何一条不满足都整份退回模型重试（`workflows/agents/chapter-agent/index.ts:92-207`），步数预算为 12（同文件 358 行）。规划上下文只有书名、主题、视角、部幕梗概与情节点、全书大纲、角色名与叙事定位；世界观与禁忌不进章节规划的 prompt（只用于自动建角），回传的伏笔清单只有表面行为与隐藏真相（同文件 323-355 行，不含注意度）。
  - 建议方向：规划本体与伏笔绑定分两步提交（或伏笔绑定改为确定性匹配加少量选择）；校验失败区分「模型可修」与「数据不可满足」，后者直接告知用户；prompt 补充禁忌与角色内核摘要，伏笔清单带上注意度。
  - 完成判断条件：章节规划一次会话中因校验退回导致的模型重试次数可观测且下降；章节概述不与世界观禁忌冲突（以真实模型抽样验收）。
- 优化 6：运行生命周期的其余项——与缺陷 5 / 6 / 7 合并推进：恢复列表显示阶段（缺陷 7）、放弃运行与未到达大纲的新建运行清理（缺陷 6）、润色总是新根或校验表单指纹（缺陷 5，2026-12-01 已取「总是新根」路线落地）。
- [ ] 优化 7：设定回写｜状态：未开始｜业务目的：大纲与章节规划中定下的非角色、非地点设定有处可查，并进入后续规划的上下文｜涉及模块：shared `worldview.ts`、大纲与章节两个 Agent、`query.ts`、客户端结构树
  - 现状：大纲与章节规划产生的新设定里，只有新角色与新地点会入库；势力、物品、功法规则、历史事件等没有归宿。世界观本身只有地理位置、架空属性、现实映射、禁忌四项（shared `worldviewSchema`），且写一次即冻结（缺陷 1a）。后续幕的章节规划只能通过全书大纲的概述文字间接了解前面定下的设定。
  - 建议方向：新增「设定集」一类可增补的资料，或把世界观扩展为可追加的条目；大纲与章节规划的确认门连带一份「新增设定」清单，随确认入库并进入后续规划的上下文。与缺陷 1a 的编辑入口一并设计。
  - 完成判断条件：大纲 / 章节规划中出现的非角色、非地点设定有结构化的存放位置，并进入后续章节规划的上下文。
- [ ] 优化 8：确认产品的规模假设｜状态：未开始（待用户定方向）｜业务目的：在投入结构性调整前，先确认目标是中短篇还是长篇｜涉及模块：shared `outline.ts` / `chapter.ts`、章节规划上下文
  - 现状：幕数 3~20（默认 5）、每幕 1~12 章（提示通常 3~8）、每章默认 2000~3000 字——默认 5 幕时一本约 3 万~12 万字（按每幕 5 章、每章 2500 字估算约 6 万字）。两级大纲一次成稿、章节规划每步全量 JSON、`fullOutline` 随规划进度线性增长（`workflows/plan-act-chapters.ts:57-71`）的做法，在 20 幕 × 12 章的上限会同时遇到上下文长度与单次结构化输出可靠性的问题。
  - 待确认：产品目标是中短篇还是长篇网文。若为长篇，需要三级结构（部 → 卷 / 幕 → 章）与按部滚动规划，属于结构性调整，应先定方向再排期。

#### 次要观察（未列入正式结论，备查）

- 大纲重生成的根阶段指针停在 `load_context`：`runRegen` 在该阶段之后直接 `runChild`，没有包进 `outline` 阶段（`workflows/regen-outline.ts:107-128`），大纲子实例挂在 `load_context` 下。接续能找到子实例（每次都落在同一阶段下），只是恢复摘要里的阶段失真；当前客户端不显示阶段，暂无用户可见影响。做缺陷 7（显示阶段）时需一并处理。
- ReAct 续跑指纹只比对首条 user 消息（`agents/workflow-context.ts:344-355`），不含 system prompt 与工具 schema：安装包升级改变了 prompt 或工具入参后接续旧对话，可能带着旧的工具调用继续。目前没有用户可见故障的证据，登记备查。


## 流程复盘记录

- 2026-11-27 分层恢复的首次实现（2026-11-26）把「底层原语」和「接入编排」当成一件事验收：`workflow-context` / `workflow-runner` 的单测与中断矩阵都是通过假 action 验证的，四条编排接入后**没有按恢复场景逐个跑通**，于是出现「原语正确、接入处失效」的一批缺陷——确定性写入与阶段推进分两次提交（F3）、细化循环命中阶段缓存死循环（F1）、角色先完成子实例再入库（F4）、消息从来没有被读取（F7）、EOF 被当成「请模型继续」（F6）。共同根因是**验收只看单个函数，没有沿真实调用链在中断点重放**。优化方案已落地到 `docs/feature-check-guide.md`（维度三新增「中断与恢复」验收项 + 工作流程新增「恢复路径必须端到端验证」与「测试隔离」两条）：涉及持久化的需求必须在每个事务边界与子调用边界各注入一次中断并验证恢复路径；需要替换全局对象的用例放独立子进程。
- 2026-10-14 初版角色迁移上下文只验单角色，未验证多角色同字段计划的归属。现扩展纯函数与写作/审校请求集成测试，明确两名角色使用相同旧值、不同目标；矩阵与测试隔离规范见根目录 docs/character-migration-testing.md。
