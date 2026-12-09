# 模块架构（项目根目录级）

> Bun workspaces monorepo（`apps/*` 应用 + `packages/*` 共享包）的项目级架构蓝图，维护在根目录；`apps/agent/src/workflows/` 已建立模块文档（见该目录的 `ARCHITECTURE.md` 与 `PROGRESS.md`），其余子目录仍以本文件为准。

## 设置页 Token 用量（2026-11-30）

- CLI 和 headless 启动时从 `apps/agent/src/token-usage.ts` 注册 AI SDK `wrapGenerate` 中间件。已有 Agent 单例在启动时包装，独立写作和校审由模型工厂包装，回落共用 Agent 实例。每次 SDK 模型响应返回即取设备本地日期并独立入账，覆盖 ReAct 每步、正文初稿与补丁、校审和其他单次模型调用。
- `state/token-usage-store.ts` 写入本地 SQLite 的全局 `llm_token_usage`，v26→27 在同一事务创建账本、日期索引并推进版本。表保留模型名、响应时间、日期、输入 Token、输出 Token、缓存命中 Token、缓存命中率和总 Token。已知的 0 与缺失值分开保存。
- `query token-usage [year]` 在一个读事务内聚合今日、所选年按日及近七日按模型用量。Electron 复用查询子进程，通过 `usage:get` 和 shared `token-usage.ts` 契约向「设置 → Token 用量」提供数据。
- `apps/client/src/components/token-usage/` 负责三块用量视图。热力图用可键盘操作的 HTML 日历格，七日环形图按需加载 ECharts，HTML 图例保留完整模型名和计数。打开、刷新、重新聚焦和本地零点触发重读。[设计与边界](docs/superpowers/specs/2026-11-30-token-usage-design.md)

## 分层结构

2026-11-26 的运行时改造已实施（schema v26）：运行状态由 `workflow_instances` 承载，一次逻辑调用一行，父子按 `parent_id` 递归恢复；每个 ReAct 调用是一个 `react-loop` 子实例，消息与接纳凭据落在该行。[目标架构](docs/superpowers/specs/2026-11-26-workflow-recovery-design.md) · [实施计划](docs/superpowers/plans/2026-11-26-workflow-recovery.md) · [审核修复计划](docs/superpowers/plans/2026-11-27-workflow-recovery-fixes.md)

### 正文五阶段校审与修订版本（2026-12-07）

- SQLite v30 解除 `documents.chapter_id` 单列唯一约束，按章节分配单调 `revision`，用部分唯一索引约束 `is_current`。旧正文迁入第 1 版，保留路径、作者状态、文风分和章节点指针。新版本独立存文件并记录绝对路径。
- 校审由 `revision-review.ts` 编排，`chapter-review-store.ts` 保存队列、尝试记录和阶段。初稿与每轮结果以完整版本落盘。关闭问题按 document 维护可追溯快照，程序可以从持久化稿件、阶段及操作结果续跑。
- 协议 v7 更新章内进度。正文编辑经 `edit-document-revision` 提交暂存、恢复、放弃和提升请求。章卡按当前版本显示正文和待人工处理项，通过 `document-history` 查看或切回整版。
- 历史保存入口走修订提交事务并共用校审写锁。章卡从已保存的任务活动状态判断是否锁定编辑。放弃调用按任务 ID 校验归属及运行状态，保留已落盘版本与问题记录。[模块架构](apps/agent/src/workflows/ARCHITECTURE.md#正文五阶段校审与修订版本) · [规格](docs/superpowers/specs/2026-12-07-chapter-review-revisions-design.md)
- 初稿落盘与任务结束会分别刷新章卡，旧详情响应不能覆盖较新的已接纳结果。过程卡按任务 ID 合并运行中事件与持久化清单，完成后读取持久化结论。证据定位与审校共用段落索引，高亮限定于通过核对的当前正文区间。兼容编辑器按新修订 ID 续存待保存文字。

### 历史实现 · 正文联合审校与段落修订（2026-11-26）

workflows 对每份完整稿件发起一次联合审校，用带段号和短引的报告限定修改范围。写作模型返回定点补丁，程序按原文偏移整批应用，再对合并稿复核整章。文风以宽松量表评分，**只记录分数、不设合格线**（2026-12-07 起）：分数落 `documents.style_score`，只在章节页展示。协议 v4 传递整章审校进度、三项结果、候选回退和保存稿号。[模块架构](apps/agent/src/workflows/ARCHITECTURE.md#正文联合审校与段落修订) · [设计规格](docs/superpowers/specs/2026-11-26-chapter-review-repair-design.md)

### macOS 原生窗口移动边界（2026-11-11）

- 客户端使用 Electron 默认标题栏，拖动由 Chromium / AppKit 处理，应用未实现移动回调或手动定位。macOS 27.2 的 `Window move completed without beginning` 已在最小窗口和真实客户端隔离运行中复现，当前作为未解决的环境兼容问题跟踪；未改变窗口实现。证据、验证限制与恢复步骤见 [排查记录](docs/macos-window-move.md) 和 PROGRESS.md 已知 Bug。

### 新建小说卡片工作台（2026-11-09）

- shared `activity.ts` 定义调用快照，stdio 协议升级 v3，新增 activity 消息与 request.activityId；Electron 继续使用 shared schema 校验后原样转发。
- `agents/activity.ts` 观察 Agent/工具边界：SDK 的 onToolExecutionStart/End 分别在真实执行前后报告，工具 execute 经 `ui/activity-scope.ts` 的 AsyncLocalStorage 关联内部提问；协议通道在 request 建立时捕获作用域，重问保留关联。输入输出摘要限 12000 字符并过滤标识、路径和连接凭据，不发送 system/隐藏推理。
- 世界观、角色、大纲、角色补全四个业务 Agent，以及主流程的受众分析和核心冲突整理接入活动；CLI 仍保持原有文本交互与确认门语义。
- renderer `hooks/session-timeline.ts` 以稳定 key 保存阶段/通知/成果/请求与回答，以活动 id 原位更新调用；共享会话泵另保留旧 flow，供大纲重生成等旧页兼容。首个待答请求经 ref 同步领取防重复提交，发送失败、fatal/exit 会收尾未完成活动，重试清空旧执行、按已缓存 runId 恢复。
- `CreationFlow` 为顶部状态 + 阶段导航 + 卡片流；`components/creation/` 承载专属输入控件、调用详情、文案映射和样式。调用详情默认折叠，按 request.activityId 关联等待输入状态；回答原位保留。用户翻看历史不强制跟随；960px 以下导航转横向步骤条。状态保存在当前页面会话，不承诺重新进入后的完整交互重放。

### 章节规划卡片工作台（2026-11-11）

- `ChapterPlanFlow` 沿用新建小说的顶部状态与卡片流，左侧为小说/部/幕资料和本次会话定位导航，主区按真实 timeline 展示输入、回答、成果、通知及 Agent/工具活动；单幕规划不套用新建小说多阶段路线。
- `creation/SessionTimeline.tsx` 是两页共享的卡片渲染边界（阶段卡仅新建小说启用）；活动按 id 原位更新、按 request.activityId 关联等待。`hooks/use-timeline-scroll.ts` 统一跟随、历史定位和新内容提示，不强制滚动阅读历史。
- `App` 发起规划时从当前详情传递所属部、幕梗概与关键情节点，零新增 IPC。`chapter-planning/chapter-plan-workbench.css` 仅负责章节页资料、导航和章节确认项样式，消费全局令牌与现有工作台卡片样式。960px 以下资料默认收起、导航转横排；详情可展开，长内容完整可读。
- 确认视图继续使用 `ViewCard` 完整清单，逐章将章名/剧情概述/登场人物分层显示；确认修改、自动入库、失败按 runId 恢复、完成后保留幕选中的契约均沿用既有路径。恢复复用业务缓存，不重放上次交互历史。

### 正文生成章内过程卡（2026-11-11）

- 章内入口保持在浏览预览中，`OutlineNodeCard` 将正文创作卡置于章节资料前方，委托 `components/chapter-writing/ChapterWritingProgress.tsx`。卡片包含真实状态/轮次/耗时、五步进度步骤条与按轮保留的报告；逐项校审显示步骤条下方的独立问题清单（状态徽标 + 证据、修改方向、验收条件与修复历史），联合审校显示三项审校详情。生成完成后默认收起过程，以正文阅读为主，保底保存仍标注待复核。
- `chapter-writing/write-session.ts` 定义客户端会话及进度归并：当前轮累积分项、跨轮清分项但保留完整报告，评分使用会话阈值。完整报告仅在 `report.round` 与当前轮一致时补全当前轮结果，不将旧稿报告冒充修订稿结论。
- `PreviewPane` 用稳定订阅和 ref 管理目标章会话；启动即准备，write-progress 推进，run_finished 才完成并刷新详情。启动拒绝/fatal/异常退出保留进度和报告、显示重新尝试；旧进程退出不误伤尚在启动的新任务。切章继续后台会话且只在目标章显示过程，其他章入口禁用，离开浏览页仍中止。
- 重生成继续通过覆盖确认，生成与失败期间保留旧正文；失败重试再次确认覆盖。新一轮客户端任务替换会话历史，不做跨会话持久化重放。专属 CSS 使用全局令牌与容器查询适配窄预览，旧的 write-progress 样式退役。协议、模型调用与保存流程未变。

### 正文状态（2026-11-30）

章内正文卡用 `ChapterDocumentStatus` 提供三态下拉框，已有正文时显示。客户端经 `library:setDocumentStatus` 调用 `set-document-status`，成功后按正文 ID 更新预览。保存失败在控件旁提示，原状态仍可重试。

`document_statuses` 在库打开时幂等建表，按 `documents.id` 关联记录，缺省为草稿。单条语句校验小说归属并写状态，保留文件和正文更新时间。旧正文被替换或删除时清理关联状态。章节点的 `completed` 继续表示生成已完成。

### 历史实现 · 正文手动编辑（2026-12-07）

草稿与定稿的正文可在章卡内原位编辑（`chapter-writing/ChapterDocumentEditor.tsx`）；已发布、正文文件缺失与本章生成中禁用入口并说明原因，编辑中隐藏「重新生成」、禁用重试生成与「正文状态」下拉（重新生成会换掉正文记录，与在编辑的草稿冲突）。

- **草稿仓**：`chapter-writing/edit-drafts.ts` 按正文 ID 记录「当前文本 / 最近一次成功保存的文本 / 状态」，保存在组件外——切换节点、详情刷新、切走再回来都不丢未保存的修改；保存单飞（同一正文同时最多一个请求），保存期间的新输入在请求返回后自动续存；空白正文不发往后端；失败保留草稿与原因（去掉 Electron IPC 的调用前缀）；正文被重新生成替换或整本删除后由 `pruneEditDrafts` 清理已无处可存的草稿，在途保存返回时发现条目不在即不写回。
- **保存时机**：⌘S / Ctrl+S（输入法组合中不触发）、「保存」按钮、系统设置间隔的定时自动保存（间隔取自 settings.json `autosaveIntervalMinutes`，下一次进入编辑生效）、离开编辑器与切换章节时自动保存；关闭窗口时主进程先经 `electron/close-coordinator.ts` 拦下并通知渲染进程保存全部未保存的修改，全部成功才退出，有未能保存的则留在应用内、回到浏览页定位到该章（章卡横幅给出原因）。渲染进程消失或询问超时未回报时放行关闭，保证应用关得掉。
- **写回**：正文经 stdin 传给查询 CLI `save-document-content`（不进 argv——不受命令行长度上限约束、不出现在进程参数里）。`DocumentStore.updateDocumentContent` **不再原地覆盖**：与作者修订提交共用事务语义——immediate 事务内「校验正文行（属于该小说、非已发布）与校审写锁（本章校审进行中拒绝）→ 新建人工修订版文件与库行 → 提升为当前版并继承问题快照」；旧版正文、引文与原稿保持可回溯。内容与当前版一致时不建新版本。新版本沿用基版作者状态与生成时间、文风评分置 NULL；`updated_at` 是「正文生成时间」，章卡「迁移计划已更新」提示以它为基准，手动改字不应清掉提示。返回 `{ id, revision, wordCount }`——内容有变化时 `id` 是新版本 ID，客户端据它刷新详情、草稿仓把保存期间的新输入延续到新版本。
- **设置**：系统设置「写作偏好 → 正文编辑」提供自动保存间隔（1~60 分钟整数，留空或非法回落默认 2；`src/autosave-interval-form.ts` 表单解析，渲染层对 electron 模块零运行时 import）；不提供「关闭自动保存」开关，也没有单本小说级覆盖。

### 书库、结构与资料预览（2026-11-13）

- `App` 浏览页根类 `browse-app` 引入 `components/library/library-workspace.css`，统一两栏面板（结构树 + 预览）、顶栏操作组、结构分组与预览卡壳；创作工作台和设置页沿用各自布局。小说切换在顶栏左上角（`library/NovelSwitcher.tsx` 纯切换下拉——常显当前小说名 /「选择小说」占位、当前项高亮 + 勾选、↑↓/Home/End/Enter/Esc 键盘可达、空/加载/错误态面板内呈现），**选中后在切换器右侧紧随 `library/NovelActions.tsx` 管理操作组**（重命名 / 置顶 / 收藏 / 写作偏好 / 删除；未选中不渲染，因此不存在「先选小说再右键」的二段操作）。顶栏以小说名替换应用名（OS 标题栏保留 novel-agent）；预览使用剩余宽度、正文随主内容区滚动。
- `NovelActions` 是管理动作的唯一来源：顶栏与书库整页选中行共用同一组件（书库页用紧凑形态），图标按钮带 `title` 与 `aria-label`（含书名），置顶 / 收藏以 `aria-pressed` + 随态标题表达开关；删除与其余动作以分隔线区隔。重命名经 `RenameNovelDialog`（预填当前名、Enter 提交、Esc / 遮罩取消、trim 非空校验、原名视为取消零写入）；写作偏好与删除沿用 `WritingPrefsDialog` / `DeleteNovelDialog`（输入书名强确认）。**行内右键与「⋯」菜单已退役**，原 `LibraryManager` 弹层与 `NovelListPanel` 已删除。
- 全部小说的统一管理在独立整页 `library/LibraryPage.tsx`：顶栏右上「书库」入口（含返回按钮、计数、刷新、列表），行点击即选中，**选中行下方展开同一组操作**，空 / 加载 / 错误态页面内呈现，Esc 或返回回浏览页；它与浏览页共用 App 的 `selectedId`，所以书库页选中后返回即为该本小说。
- 界面状态持久化在 `electron/ui-state.ts`：`userData/ui-state.json`（明文 JSON，与 settings.json 分离——界面痕迹不是配置），单字段 `lastNovelId`，`normalizeUiState` / `readUiStateFile` / `writeUiStateFile` 纯函数 + `ui-state:get` / `ui-state:set-last-novel` IPC。启动时先读书库列表与该记录，**命中列表才自动选中**，记录指向已删除小说则清空记录且不选中；每次切换写回（含删除当前小说导致清空），诊断钩子 `NOVEL_CLIENT_SELECT` 优先；读写异常一律按「无记录」静默回落，不阻塞浏览。
- `StructureTreePanel` 通过 `StructureGroup` 统一地点、角色、伏笔、大纲、文风分组；世界观为独立入口。分组、大纲节点及伏笔幕的折叠集合分别维护，选中和展开状态用 `aria-current` / `aria-expanded` 表达，原查询/生成/新增回调保持。
- `components/library/ReadOnlyProfiles.tsx` 承载浏览专用的角色与世界观分区。`PreviewPane` 用角色身份/内核/经历/创作方向及世界背景/禁忌替代长字段连排，全部已设字段保留；迁移面板与伏笔/文风编辑、地点、大纲/章节、正文生成订阅与确认弹框保持。共享 `ViewCard` 的创作确认视图不变。
- 专属样式显式保留局部按钮的键盘焦点环，属性区域随字段数量换行填满剩余宽度；规范与来源链接见根 `DESIGN.md`。

```text
apps/agent/src/
├── index.ts              # CLI 入口：API Key 检查、运行 createNovel、错误处理与优雅退出
├── headless.ts           # 协议模式入口：stdio JSON 行协议（hello 握手 / 消息分发 / EOF·SIGTERM 收尾；
│                         #   会话收尾——run_finished / fatal error 发出后 destroy stdin 解除读监听保活，
│                         #   宿主不关 stdin 管道也能在 stdout 排干后自然退出，否则子进程驻留会卡死客户端下次启动）；
│                         #   argv 选会话模式——无参 = 新建小说全流程，`plan-chapters <novelId> <actNodeId>`
│                         #   = 单幕章节规划，`regen-outline <novelId>` = 大纲重新生成（新版本入库），
│                         #   `polish-character <novelId> [characterId] <formJson>` = 角色 AI 润色
│                         #   （编辑流传角色 ID、新建流不带；结果经 polish-result 消息回传），
│                         #   `write-chapter <novelId> <chapterNodeId>` = 章节正文生成（生成 → 联合
│                         #   审校+修订循环 → 落盘入库；进度经 write-progress 消息回传——onProgress
│                         #   回调映射协议消息；审校优先独立校审模型（REVIEW_MODEL_* 三项齐）、
│                         #   未配齐回落 Agent 模型，会话始终要求 AGENT_MODEL_API_KEY）
├── query.ts              # 库查询与管理入口：一次性 CLI——查询（list / get——get 携带世界观+角色
│                         #   +大纲当前版本节点+章节正文 documents+伏笔 foreshadows+地点 locations
│                         #   +参考文风 style_references 全量行按入库顺序）+ 管理
│                         #   （rename / pin / unpin / favorite / unfavorite / delete
│                         #   / set-writing-prefs——写作偏好小说级覆盖（篇幅 min/max
│                         #   两项全量替换，null=清空回落系统设置，schema 成对校验）
│                         #   / save-document-content <novelId> <documentId>——手动编辑正文
│                         #   （正文经 stdin 读入，新建人工修订版并提升为当前，返回 { id, revision, wordCount }）
│                         #   / abandon-chapter-review <novelId> <chapterNodeId>——放弃未完成的校审
│                         #   / add-character / update-character——角色版本化编辑
│                         #   / update-foreshadow——伏笔编辑（完整卡转 patch：可选空=清空、回收章保留现值）
│                         #   / add-style / update-style / delete-style——参考文风管理）
│                         #   + 运维 test-model（连接 JSON 经 stdin，用真实 SDK 探测模型连通性；
│                         #   业务失败仍 exit 0，结论在 JSON 的 kind 里），
│                         #   stdout 单行 JSON（契约见 @novel/shared query.ts）
├── cli/
│   └── prompt.ts         # 终端输入原语（askLine/askSelect/askMultiSelect/askConfirm/askInt）
│                         #   TTY → node:readline；管道/文件 → 自维护行缓冲（见 DECISIONS）
│                         #   并发读取自动串行化：FIFO 排队，提示语轮到时才写入，
│                         #   兼容 ReAct Agent 一步内并行调用多个需用户确认的工具
├── ui/                   # 交互通道层：UiChannel 接口（channel.ts）+ UserAbortedError（aborted.ts）
│                         #   + CliChannel 终端实现（视图文本渲染）/ ProtocolChannel（stdio JSON
│                         #   协议实现）/ FakeChannel 测试替身；
│                         #   业务层（workflows/agents/tools）交互与输出的唯一出口
├── providers/
│   ├── model-factory.ts # 模型接入层：createProviderModel(connection, instanceName) 按所选
│   │                    #   provider（openai / deepseek / claude）调用对应官方 SDK——
│   │                    #   OpenAI 显式 chat(model) 走 Chat Completions、DeepSeek 用官方包
│   │                    #   （结构化输出自动注入 JSON 指令与 schema）、Claude 走 Messages 协议；
│   │                    #   Base URL 留空按 provider 取官方默认（MODEL_PROVIDER_BASE_URLS）
│   ├── agent-model.ts    # Agent 统一配置：resolveAgentModelConfig（provider + Key + 模型名 +
│   │                     #   地址，AGENT_MODEL_* 四字段与旧 DEEPSEEK_* 兼容，provider 缺省按
│   │                     #   有效地址迁移、地址留空沿用 DeepSeek 官方默认、模型名留空仅 DeepSeek
│   │                     #   有默认值）+ describeAgentModelConfigError（非法 provider / 缺模型名
│   │                     #   的可读提示，入口启动检查用；import 期不抛错）+ createAgentModel 与
│   │                     #   导出的 model（ReAct / 归一化 / 润色 / 正文校验共用）
│   ├── writing-model.ts  # 写作模型惰性工厂 getWritingModel(): LanguageModelV4——provider 可
│   │                     #   与 Agent 不同；模型名 / Key / Base URL 三变量齐才创建实例
│   │                     #   （resolveWritingModelConfig，缺省按有效地址迁移、独立写作默认
│   │                     #   OpenAI；非法 provider 抛可读错误），任一未配置回落同一 Agent 模型实例
│   ├── review-model.ts   # 校审模型惰性工厂 getReviewModel(): LanguageModelV4（章节正文联合审校
│   │                     #   专用，writeChapter 缺省校审模型）；REVIEW_MODEL_*
│   │                     #   三变量齐才创建实例（resolveReviewModelConfig，缺省按有效地址迁移、
│   │                     #   独立校审默认 OpenAI；非法 provider 抛可读错误），任一未配置回落
│   │                     #   同一 Agent 模型实例
│   ├── model-test.ts     # 设置页「测试连接」的连通性探测 testModelConnection(connection)——
│   │                     #   校验四字段后经 createProviderModel 发一次最小真实请求（探针 prompt、
│   │                     #   maxOutputTokens 16、maxRetries 0、总超时 20s），返回 shared
│   │                     #   ModelTestResult 判别联合；不写 console（providers 层 ESLint 禁用）
│   └── writing-prefs.ts  # 系统级写作偏好读取 resolveSystemWritingPrefs——NOVEL_CHAPTER_LENGTH_MIN/MAX
│                         #   环境变量（客户端 childEnv 注入；协议宿主/CLI 可直设），
│                         #   非整数/越界静默归 null（该级未覆盖），与小说级共同交 shared 解析纯函数取生效值
├── agents/
│   ├── react.ts          # 通用 ReAct Agent 运行器：按 SDK step 保存原生消息；断点写失败/工具内中止即打断本次请求
│   ├── workflow-context.ts # 节点运行原语：runStage / runStageTx / runChild / runReactLoop、取消与失败分类
│   ├── workflow-runner.ts  # 根调度器：领取、恢复、收尾三态与失败链标记
│   ├── cancellation.ts     # 会话取消信号（CLI / stdio / Electron 统一路径）
│   ├── activity.ts       # Agent/工具执行观察、业务摘要与元信息过滤；工具 execute 保持 ALS 提问归属
│   └── react-loop.test.ts / react-persist-failure.test.ts  # 循环实例、续跑与中断矩阵（独立子进程真实 SDK）
├── tools/
│   ├── ask-user.ts       # 提供给 LLM 的通用工具：向用户提问并等待回答（拿不到应答即中止）
│   └── index.ts          # 工具注册表（汇总导出）
├── state/
│   ├── types.ts            # NovelState / NovelParams / NovelStateStore 接口
│   ├── id.ts               # generateUuidV7（封装 Bun.randomUUIDv7，同毫秒单调递增）+ generateNovelId
│   ├── memory-store.ts     # NovelState 内存实现（数据库接入前的过渡，接口不变替换实现即可）
│   ├── db.ts               # SQLite 打开与建表（novels / characters / character_versions /
│   │                       #   worldviews / outlines / documents / locations / foreshadows /
│   │                       #   style_references，外键开启；user_version 版本化迁移）
│   ├── workflow-instance-store.ts # 分层运行实例（一次调用一行，父子树 + 阶段/消息/产物 + 执行权）
│   ├── novel-store.ts      # 小说信息持久化（create/get/update；genre、narrative_pov、audience JSON、core_conflict JSON 绑定小说，读写校验；name 大纲确认后回填；
│   │                       #   updateWritingPrefs 写作偏好小说级覆盖三列全量替换——novelWritingPrefsSchema 成对校验，null=清空回落系统设置）
│   ├── character-store.ts  # 角色按创作 ID 持久化（add/get/list，读写双向 zod 校验）。固定基准：
│   │                       #   首版入库即基准、只增不改——updateCharacter 已退役（基准不可覆盖），
│   │                       #   character_versions 运行期不再写入（仅供 18→19 升级导入与追溯）
│   ├── migration-store.ts  # 角色迁移存取与链校验（addMigration / updateMigration / confirmMigration
│   │                       #   / cancelMigration / listMigrations / listMigrationVersions）——新增目标值
│   │                       #   一律非空（新增表达一次变化必须有目标，清空可选字段经编辑 patch 实现；
│   │                       #   必填字段保留字段级文案）、服务端
│   │                       #   派生旧值（起始章前最近一条同字段已确认迁移的新值，无则取基准）、
│   │                       #   章节绑定校验（同小说 / 同一全书大纲版本 / 章节点 / start ≤ end）、
│   │                       #   同字段生效区间不重叠（开放区间亦不得被后续确认跨越）、后续依赖时
│   │                       #   禁止改新值或取消、修订前整行 JSON 归档 character_migration_versions
│   │                       #   并 revision+1、sequence 角色内原子分配不复用
│   ├── worldview-store.ts  # 世界观按创作 ID 持久化（upsert/get，taboos 存 JSON）
│   ├── outline-store.ts    # 大纲树按创作 ID 持久化（add/get/list/update + saveOutlineTree 整树事务
│   │                       #   + saveOutlineTreeNewVersion 版本切换（旧当前行降级归档、新树 max+1 入库）
│   │                       #   + saveChapters 幕下批量建章，梗概与关键情节点随节点入库，读写双向 zod 校验）
│   ├── document-store.ts   # 章节正文元数据持久化（saveChapterDocument 单事务：插 documents 行
│   │                       #   （file_path 绝对路径 + 字数，内容存文件）+ 章节点回写 document_id 并置
│   │                       #   status=completed；一章一份 chapter_id 唯一；replaceChapterDocument
│   │                       #   重生成覆盖替换（单事务删旧行插新行回写章节点，无旧行等同首次保存）；
│   │                       #   updateDocumentContent 手动编辑保存——写锁内校验 + 新建修订版并提升 +
│   │                       #   更新字数一起提交，库更新失败还原文件，ID / 状态 / 生成时间不变）
│   ├── location-store.ts   # 位置按创作 ID 持久化（add/list，父级同小说校验，读写双向 zod 校验；name+description
│   │                       #   最小形态与全字段形态均可入库——x/y/layer 可空，采集已接入大纲/章节规划自动入库）
│   ├── foreshadow-store.ts # 伏笔按创作 ID 持久化（add/list/update(patch)/delete 完整 CRUD，服务角色同小说校验，回收状态流转；数据层先行，采集与浏览后续接入）
│   └── style-reference-store.ts # 参考文风按创作 ID 持久化（add/get/list/update(patch)/delete 完整 CRUD，
│                              #   内容 TEXT 直接进库不落文件、enabled 启用开关——正文生成按启用过滤注入；
│                              #   读写双向 zod 校验）
├── output/
│   ├── outline-writer.ts # 输出根常量（NOVEL_OUTPUT_DIR ?? output/）+ outlineFilePath 历史大纲
│   │                       #   JSON 残留清理路径（大纲 JSON 产物已退役——title/logline/theme 回填 novels 行）
│   └── document-writer.ts # 章节正文落盘：<输出目录>/<小说ID>/<部名>/<章名>.md
│                         #   （顶层即小说创作 ID——同名小说天然分属不同文件夹、改名零联动；sanitize 段清理 +
│                         #   章名冲突 -N 后缀不覆盖）+ overwriteDocumentArtifact（手动编辑的原子覆盖：
│                         #   同目录临时文件 + rename、返回旧内容供失败还原）+ 读 / 删除原语
│                         #   （resolveArtifactPath 绝对/相对兼容）+ countWords（口径在 shared countDocumentWords）
└── workflows/
    ├── index.ts                         # 对外出口，保留 writeChapter / polishCharacter 等函数契约
    ├── create-novel.ts                  # 新建小说：参数收集、大纲确认入库与收尾
    ├── plan-act-chapters.ts             # 单幕规划编排：读库、缓存、建章与确认产物入库
    ├── regen-outline.ts                 # 大纲重生成、版本切换与收尾
    ├── resume-workflow.ts               # 按运行记录分发以上三类可恢复工作流
    ├── resume-workflow.ts               # 按根运行 ID 分发到对应编排
    ├── foreshadow-intake.ts             # 大纲/章节规划共用：伏笔入库、角色解析、登场/回收绑定
    ├── foreshadow-plan.ts               # 伏笔入库/正文上下文共用：幕序、计划解析与安全恢复判断
    ├── location-intake.ts               # 新建/重生成/章节规划共用：地点去重与确定性入库
    ├── *.test.ts                        # 顶层编排、缓存与公共入库逻辑的测试
    └── agents/
        ├── worldview-agent/
        │   └── index.ts                 # 世界观多轮收集，submit_worldview 终态提交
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
        │   ├── chapter-review.ts        # 整章联合审校、证据验证、宽松评分与通过判定
        │   ├── chapter-patch.ts         # 原稿段落索引、局部补丁与变更位置映射
        │   ├── index.test.ts
        │   ├── sdk.test.ts              # 独立进程真实 SDK/SQLite，替换 HTTP 边界
        │   ├── chapter-context.test.ts
        │   ├── foreshadow-context.test.ts
        │   └── chapter-review.test.ts
        └── character-polish-agent/
            ├── index.ts                 # polishCharacter：表单+世界观单轮润色，不自动入库
            └── index.test.ts

packages/shared/src/     # @novel/shared：双端共享纯 zod 层——领域 schema（model-provider（provider
                         #   三选枚举与官方默认地址 + 按有效地址迁移的生效 provider 解析纯函数，agent
                         #   侧与客户端设置页共用）/ worldview / character /
                         #   character-migration（迁移记录与入参/patch 契约 + 受控字段路径枚举 +
                         #   字段读写与值校验纯函数）/ location / foreshadow / style-reference /
                         #   conflict / outline / chapter-plan / audience / outline-node）+
                         #   outline-order（buildChapterOrder 全书章序纯函数，agent 迁移链校验与
                         #   客户端共用）+ 展示视图（views）+ stdio 协议消息（protocol）+
                         #   库查询结果契约（query），agent 与客户端共同引用，零运行时依赖

apps/client/             # @novel/client：Electron 客户端（electron-vite 三段式 + React）
├── electron/
│   ├── main.ts          # 主进程：窗口（macOS 保留原生应用/编辑/窗口菜单以支持标准编辑快捷键，
│   │                    #   其他平台隐藏菜单栏；可编辑输入按 editFlags 提供原生右键菜单）+ AgentProcess 适配（注入spawn bun headless——AgentStartOptions
│   │                    #   映射 argv（create / resume / plan-chapters / regen-outline /
│   │                    #   polish-character 含表单载荷 / write-chapter 章节正文生成）、
│   │                    #   消息 zod 复验转发、hello 版本校验、退出回收）
│   │                    #   + library 查询 / 管理 IPC（spawn 一次性查询 CLI、shared
│   │                    #   schema 复验、超时兜底；角色管理 addCharacter、角色迁移 addMigration / updateMigration /
│   │                    #   confirmMigration / cancelMigration、
│   │                    #   伏笔编辑 updateForeshadow、文风管理 addStyle / updateStyle / deleteStyle）
│   │                    #   + 模型设置 IPC（settings:get/save——settings.json 三族模型（agent /
│   │                    #   writing / review）各含 provider 接口类型 + Key + 模型名 + Base URL，
│   │                    #   childEnv 经 resolveModelEnv 三级优先级注入十二个模型变量；get 另回传
│   │                    #   effectiveProviders 与 effectiveApiKeys 供设置页回显）+ 主题接线：settings.theme →
│   │                    #   applyTheme() → nativeTheme.themeSource（启动与 settings:save 后
│   │                    #   各一次，主题保存即生效）；窗口 backgroundColor 随
│   │                    #   nativeTheme.shouldUseDarkColors、updated 监听同步底色；
│   │                    #   诊断钩子 NOVEL_CLIENT_THEME=system|light|dark 强制覆盖主题
│   │                    #   + library:saveDocumentContent（正文经 stdin 传给查询 CLI、shared
│   │                    #   documentSavedSchema 复验）+ app:close 关窗回报
│   ├── agent-process.ts # 协议校验与生命周期宿主：串行停止/启动、close后退出、旧事件隔离；
│   │                    #   run_finished 已到但子进程仍驻留时宽限 2s 等自然关闭、超时终止回收（防 start 永久等待 close）
│   ├── terminate-agent.ts # 关闭 stdin 请求收尾，等待退出，超时发送 SIGKILL
│   ├── preload.ts       # contextBridge 最小 API（start（携带会话参数）/ stop / respond /
│                        #   onMessage / onExit / listNovels / getNovelDetail / rename /
│                        #   setPinned / setFavorite / delete / addCharacter / addMigration / updateMigration /
│                        #   confirmMigration / cancelMigration /
│                        #   updateForeshadow / addStyle / updateStyle / deleteStyle /
│                        #   getUiState / setLastNovelId + 诊断钩子读取）
│   ├── close-coordinator.ts # 关窗协调纯逻辑：关闭前交给渲染进程保存未保存的正文修改，
│   │                    #   回报可关闭才退出；渲染进程消失 / 询问超时未回报则放行
│   └── ui-state.ts      # 界面状态持久化（userData/ui-state.json）：lastNovelId 单字段
│                        #   （上次选中的小说，启动恢复默认选中）+ normalize/read/write 纯函数；
│                        #   与 settings.json 分离（界面痕迹 vs 配置），损坏静默回落无记录；
│                        #   不 import electron，可 bun:test 直测
├── src/                 # renderer（React）：App 页面级切换——两栏浏览主页（顶栏左上角小说切换器
│                        #   （NovelSwitcher 纯切换下拉）+ 选中后紧随的管理操作组（NovelActions），
│                        #   工作区为结构树 / 预览）↔ 书库管理整页（LibraryPage：全部小说统一管理，
│                        #   选中行下方展开同一操作组）↔ 独立创作页（CreationFlow 阶段导航 + 卡片工作台）↔ 独立章节规划页
│                        #   （ChapterPlanFlow 本幕资料/会话导航 + 卡片时间流）↔ 独立大纲重生成页
│                        #   （OutlineRegenFlow：弹框确认后进入，幕数/部数表单 + 大纲确认门）——
│                        #   三会话页共用 hooks/use-agent-session（消息订阅 / 提问队列 / 重启；
│                        #   session-timeline reducer 独立保留输入历史与活动，不改变旧 flow 契约）
│                        #   + components/library（NovelSwitcher 切换下拉 / NovelActions 选中后操作组 /
│                        #   RenameNovelDialog 重命名弹窗 / LibraryPage 书库管理整页 /
│                        #   ReadOnlyProfiles 只读分区 / 专属 CSS）：操作组重命名 / 置顶 / 收藏 /
│                        #   写作偏好（WritingPrefsDialog 弹窗）/ 删除（DeleteNovelDialog 输入小说名强确认），
│                        #   行内右键与「⋯」菜单已退役 / StructureTreePanel
│                        #   （角色与大纲分组可整组收起；角色与文风组头「＋」新增；「文风」组
│                        #   在大纲之后可整组收起、空组占位、停用条目带后缀；大纲树部/幕可
│                        #   展开收起，「大纲」组头刷新按钮 → OutlineRegenDialog 警示弹框）/
│                        #   PreviewPane（角色卡只读 + 迁移清单、新建角色态渲染表单；伏笔/文风卡带
│                        #   编辑入口与新建文风态；管理正文任务状态与恢复）/ OutlineNodeCard（幕卡
│                        #   含规划入口；章卡含正文卡与「伏笔」区块——详情 foreshadows 过滤登场/
│                        #   回收两组并解析服务角色名，`toChapterForeshadows` → `ChapterForeshadow`）/
│                        #   CharacterEditForm（仅新增：13 字段 + 7 必填校验 + AI 润色回填——基准卡只读，
│                        #   无编辑模式）/ CharacterMigrationPanel（角色卡下方「角色迁移」清单与表单：
│                        #   逐条序号/状态/修订版/字段/原值→目标值/章节区间/诱因/过渡描述 + 新增·编辑·
│                        #   确认生效·取消·复制为新草案；姓名固定，历史姓名项仅可读与取消；
│                        #   新建目标值一律必填——新增表达一次变化必须有目标，编辑可选字段留空=清空）/
│                        #   chapter-options.ts（章节点下拉选项共用）/
│                        #   character-staleness.ts（staleCastMigrations 按迁移影响范围判定章卡陈旧）/
│                        #   StyleEditForm（参考文风编辑/新建共用：
│                        #   名字 + 内容（软上限 20000 字符）+ 启用开关，编辑态附删除 confirm）/
│                        #   WritingPrefsDialog（顶栏与书库页选中操作组的「写作偏好」弹窗：加载小说现值、
│                        #   篇幅 min/max 两项编辑，留空=跟随系统设置，经
│                        #   set-writing-prefs 直写库刷新详情）/ SettingsPage（设置页——独立整页：
│                        #   左导航分类「模型设置 / 写作偏好 / 外观」（默认模型设置、会话内保持）
│                        #   + 右内容区纵向铺开、右栏底部一次保存全部，返回按钮 / Esc 回浏览页；
│                        #   模型设置 = Agent 与写作模型两组字段——各含**接口类型下拉框**
│                        #   （openai / deepseek / claude，回显生效值（可来自 .env / 继承环境），
│                        #   切换只换 Base URL 与模型名提示、不改写已填值，仅未编辑该组连接时
│                        #   保留原 provider）+ API Key + 模型名 + Base URL；写作偏好 = 篇幅三字段
│                        #   （留空=内置默认 2000~3000 / 80）+ 产物输出目录组；外观 = 主题三选，
│                        #   默认跟随系统、保存即生效；与偏好弹窗共用 writing-prefs-form 表单解析）/
│                        #   ViewCard / QuestionCard（workbench 外观委托 creation/CreationQuestion）/
│                        #   components/creation（SessionTimeline、ActivityCard、CreationQuestion、内容映射与共享 CSS）
│                        #   + hooks/use-timeline-scroll（历史阅读/跟随）
│                        #   + components/chapter-planning（章节页专属资料/导航/确认项 CSS）
│                        #   + components/chapter-writing（章内过程卡、会话模型与进度归并、正文编辑器
│                        #   ChapterDocumentEditor、草稿仓 edit-drafts、专属 CSS）
├── src/styles.css       # 样式：44 个语义 CSS 变量（:root 浅色基准——颜色语义分组 +
│                        #   圆角/阴影/控件高度/字号阶梯设计令牌）+ prefers-color-scheme
│                        #   暗色媒体查询（GitHub Primer Dark 基准），规则区零硬编码色值，
│                        #   浅色值不回归；全局统一控件规格——输入框（input/select/textarea
│                        #   除 checkbox/radio）一套高度 36px/圆角/字号 + 软色焦点环，按钮分
│                        #   标准 36px / 紧凑 30px 两档等高（.icon-btn 方形与相邻主按钮齐高）；
│                        #   字号阶梯同层级同字号（页面标题 18 / 卡片标题 15 / 正文与控件 14 /
│                        #   紧凑正文 13 / 辅助说明 12）；卡片卡壳（viewcard/question/
│                        #   character-form/设置组）圆角 + 浅阴影；详情卡分区展示（fs-pair
│                        #   表面行为/隐藏真相双面板、fs-meta 属性表（.viewcard 作用域覆盖通用 dl，
│                        #   按可用宽度等分列、窄栏退为单列，长值换行）、fs-recovery 回收计划
│                        #   ——伏笔/地点/角色预览共用）；细滚动条与 0.15s 过渡；Lucide 图标
│                        #   行内基线（.ic/.ic-after/.ic-btn——客户端图标统一 lucide-react
│                        #   矢量图标、界面零 emoji；agent 侧 notify 与 CLI renderView 文案
│                        #   不受影响，正文内排版箭头为标点保留；入口 main.tsx 先导入
│                        #   App（带各页面样式）后导入本文件，同优先级时本文件胜出——
│                        #   页面规则覆盖 .pane-hint 等全局工具类须限定根类提高优先级）
└── electron.vite.config.ts
```

## 依赖边界

- `providers/`：最底层，不依赖其他 src 目录
- `@novel/shared`（packages/shared）：纯 zod schema 包，不依赖任何工作区；apps/agent 各层经 `workspace:*` 依赖引用
- `cli/`：终端输入原语，依赖 node 内置与 `ui/aborted`（中止异常）
- `ui/`：交互通道层（UiChannel 接口与实现），依赖 `cli/`（终端原语）与 `@novel/shared`（视图类型）；业务层不得绕过通道直接触碰 `cli/prompt` 或 console 输出（ESLint 边界规则强制）
- `state/`：依赖 `@novel/shared`（schema 与纯函数类型）；migration-store 复用 character-store / outline-store 的读取（同库同连接）
- `tools/`：依赖 `cli/`（ask-user 需要读用户输入）
- `agents/`：依赖 `providers/`（模型实例）
- `workflows/`：依赖 `agents/ + tools/ + ui/ + state/ + @novel/shared + output/ + cli/ + providers/`，业务编排所在层（模块内部职责与数据流详见 `apps/agent/src/workflows/ARCHITECTURE.md`）
- 任何下层不得反向依赖上层；`apps/agent/src/index.ts` 仅依赖 `workflows/ + cli/`

## 主工作流：createNovel（src/workflows/create-novel.ts）

1. **生成 ID**：调用任何 Agent 之前 `generateNovelId()` 产出 UUIDv7，并立即写入 `novels` 表（name 用户命名或大纲标题回填，description 大纲确认后回填，author 暂未采集）；角色/世界观表经 novel_id 外键关联本表
2. **初始化与恢复**：先创建 novels 行及持久化运行记录；按 runId 或已有小说 ID 查缓存，重建内存 state、复用完成步骤。outlined 内存状态不能跳过未完成的角色/伏笔收尾；已完成运行直接返回缓存结果
3. **命名（可选）**：询问小说名称，可回车跳过——未命名时大纲确认后以大纲标题回填 novels.name；已命名时大纲 title 必须沿用该书名（novels 行创建时即携带）
4. **创作条件收集**。类型与叙事视角从预设选择或自定义输入，随后模型按类型推断受众候选供多选，作者可填写补充说明。
5. **创作条件确认**。协议 v6 的 `novel-basics` 卡片展示三项选择和补充说明。作者可逐项修改，类型变化时重新生成受众候选。
6. **创作条件入库**。确认与三项字段更新同事务提交。会话阶段产物保留草稿，供中断后继续确认。
7. **世界观**：独立 ReAct Agent（`worldview-agent`）——ask_user 工具多轮追问 → submit_worldview 终态提交（schema 校验），确认后按创作 ID upsert 入库（`worldview-store`）
8. **角色**：独立 ReAct Agent（`character-agent`）——字段协议驱动（13 个扁平字段映射到角色卡 schema）：`ask_user` 征集文本 → `save_field` 逐字段「发散丰富 → 用户确认 → 保存」（标识性字段 name/gender/narrativeRole 照存用户原词不扩写，其余描述性字段以用户描述为种子扩写成 2~4 句设定文字、不照抄原话；确认与反馈在工具 execute 内代码强制）→ 必填字段（姓名、内核三维、背景、创作目的、结局方向）齐全后 `submit_character` 组装整卡并**展示给用户做最终确认**（用户确认无补充才结束；有反馈则处理后重新提交），组装由代码完成并过 schema 校验（杜绝模型漂移）；每张角色卡确认后立即按创作 ID 写入 SQLite（增量持久化，`character-store`）；外层循环支持多角色，约束至少一名主角；内核/背景/创作目的/结局方向为生成后固定不变的属性
9. **核心冲突**。自由文本经模型整理为由来、影响与理想解决结果，作者可重新输入并确认。确认后将结构化对象写入 novels.core_conflict。
10. **大纲**：先询问幕数（askInt，3-20，直接回车默认 5）再询问部数（1~幕数，默认 1）→ ReAct Agent（`outline-agent`，配 `list_characters` 角色库查询工具——返回库内全部角色名与叙事定位，梳理新增角色须先调用；另配 `list_locations` 地点库查询工具——返回库内全部地点名与定位，梳理新增地点须先调用）基于全部参数（含叙事视角——system prompt 要求情节组织与幕结构匹配视角：限知视角注意信息遮蔽与揭示节奏、多视角轮换在幕梗概体现切换安排、全书不得漂移）生成「部 → 幕」两级大纲（用户已命名时 title 沿用书名；结构经 `outlineSchemaFor(actCount, partCount)` refine 强校验恰好 M 部共 N 幕、每部至少一幕，各部幕数由模型按剧情节奏分配；登场而角色库没有的角色列入 `newCharacters` 新增角色清单——名字 + 一句话定位，清单内名字不得重复（经 `saveOutlineInputSchemaFor` 在 save_outline 入参层强校验）、库内已有角色不得列入（提示词层约束，由编排层兜底 diff 把关）；某幕安排中若有伏笔（表面事件背后隐藏着指向后续剧情的真相）列入 `newForeshadows` 伏笔清单——表面行为 + 隐藏真相 + 读者注意度 1-10 + 服务角色名（可引用角色库或 newCharacters 清单名）+ 埋设幕名（必须为本大纲真实幕名，清单内表面行为不得重复、入参层强校验）+ 可选回收幕名 recoverActName（真相揭晓的幕——入参层 refine 强校验须为真实幕名且在埋设幕之后），伏笔挂幕不挂章——登场章在后续章节规划时绑定，回收章在该回收幕章节规划时绑定；剧情发生地的真实地理场所不在地点库中的列入 `newLocations` 新增地点清单——名字 + 一句话定位，清单内名字不得重复、库内已有地点不得列入，抽象场所与一次性路过的地点不列）→ `save_outline` 内展示「剧情梗概、主题、每部概述与每幕名称概述 + 新增角色、伏笔与新增地点清单」请用户确认——确认无修改才完成，有修改意见按反馈调整后重新提交确认（循环，清单随大纲连带确认）；确认后 `saveOutlineTree` 两级入库（部为根节点、幕为子节点，整树事务，梗概与关键情节点随节点入列——供写作期按幕内容生成章节大纲）；随后 state 收尾与回填先行完成（status → outlined；`novelStore.updateNovel`——未命名时 name = 大纲标题，description = logline，theme = 大纲主题），随后**新增地点确定性入库**（置于角色自动入库之前——毫秒级同步代码先行即「与角色同批次」，不并行避免 notify 交错；`filterNewLocations` 兜底 diff 剔除库内同名，空清单跳过，非空经 `plantNewLocations`（`workflows/location-intake.ts`）逐条 addLocation（name + description）入库并 notify），再由编排层对角色清单兜底 diff——`filterNewCharacters`（trim 全等剔除库内已有名、清单内同名去重保留首个、空名剔除，不信任模型的「新增」判定），空清单跳过（零 LLM 调用），非空经 `autoCreateCharacters`（`agents/auto-character-agent`）依据世界观与大纲自动填充角色卡并逐张入库（notify 通报进度与名单）。自动入库置于收尾回填之后；auto 块抛错时保留已确认大纲与角色清单，运行仍未完成，恢复会跳过已入库角色并继续伏笔收尾；随后**伏笔清单入库**（置于角色自动入库之后——服务角色 ID 需角色先入库，伏笔清单可能引用本轮自动入库的新角色）：非空时经 `plantOutlineForeshadows`（`workflows/foreshadow-intake.ts`）确定性创建——幕名→当前版本幕节点、回收幕名→回收幕节点（漂移不阻塞伏笔入库——回收幕留空并警告，登场幕匹配是硬条件、回收幕只是规划信息）、服务角色名→角色 ID（`resolveCharacterIds` trim 全等），幕名 / 服务角色名未匹配逐条跳过并 notify `⚠️ 伏笔跳过…`（不阻塞其余条目），入库 notify「✨ 本次大纲伏笔已入库 N 处（M 处因幕名/角色名未匹配跳过）」，空清单跳过
11. **章节规划不自动衔接**（2026-09-25 起，决策见 DECISIONS）：大纲确认入库落盘后会话即收尾（run_finished），不自动规划第一幕章节——章节规划（章名 + 剧情概述，确认后幕下事务建章）由用户在客户端幕节点卡「规划本幕章节」入口经 `planActChapters` 单幕会话逐幕手动发起（见下节）；`chapter` 阶段枚举与 `chapter-plan` 确认视图保留，归单幕规划会话使用
12. 全程通过 `NovelStateStore` 更新 state（initializing → gathering → outlined；写作状态流转待正文工作流）

## 单幕章节规划工作流（src/workflows/plan-act-chapters.ts）

客户端幕节点卡「规划本幕章节」入口的会话编排（headless `plan-chapters <novelId> <actNodeId>` 模式，决策见 DECISIONS）：

1. **前置校验**（全部抛可读错误，由协议入口转 fatal error）：小说存在 → 幕节点存在、同小说且类型为 act → 幕梗概与关键情节点非空（旧数据缺内容拒绝）→ 所属部节点存在 → 该幕尚无章节点（同一幕重复规划被唯一索引拒绝，修订流为既有待办）→ 世界观已确认（worldviews 表有记录——自动创建新角色需要世界观依据，前置拒绝避免「确认入库后才发现无法自动创建」的中间态，对齐 regen-outline / write-chapter 校验惯例）
2. **上下文组装（全取自库）**：novels.name / description（书名 / logline）+ 叙事视角（novels.narrative_pov，未采集省略——章节概述与登场安排须与该视角一致）+ 部名与部梗概 + 幕名 / 幕梗概 / 关键情节点 + 角色库已有角色行（名 + 叙事定位，与 `list_characters` 工具同源）+ 本幕「未绑登场章」的伏笔清单行（`foreshadow-store.listUnboundByAct`——act_node_id 挂本幕且 appear_chapter_id 为空，随 `planChapters` 第三参注入，prompt 以「序号. 表面行为——隐藏真相」带出，无则不带）；theme 自 novels 行读取（theme 列——大纲确认后回填，NULL 未采集省略）
3. **复用章节 Agent**：`planChapters` 配 `list_characters` 角色库查询工具（返回名 + 叙事定位），系统提示约束章节概述尽量点名出场角色（已有角色用真名、新角色用清单名）、体现伏笔表面行为、登场角色不在库中必须列入 `newCharacters`；`save_chapters` 经 `saveChaptersInputSchema` 结构化入参附顶层新增角色清单（newCharacterSchema：名字 + 一句话定位、定位注明登场章，清单内名字不得重复）、新伏笔清单（chapterNewForeshadowSchema：表面行为 + 隐藏真相 + 注意度 + 服务角色名 + 登场章名，表面行为不得重复）、登场绑定指令（foreshadowBindingSchema：回传清单序号 + 登场章名，序号不得重复——既有未绑伏笔要在本幕登场时绑定）、回收绑定指令 foreshadowRecoverBindings（同 schema 复用：序号 + 回收章名，(序号, 章名) 组合不得重复、同序号多条 = 多步回收——「本幕待回收伏笔」清单（回收幕=本幕且回收章未绑）要在本幕揭晓时绑定，回传清单带登场章信息供 LLM 判断顺序）与新增地点清单（newLocationSchema：名字 + 一句话定位，名字不得重复；另配 `list_locations` 地点库查询工具）——确认视图连带展示「✨ 本次规划新增角色（确认后自动入库）」「✨ 本次规划新增伏笔（确认后自动入库）」「🔗 伏笔绑定（确认后生效）」「✨ 本次规划新增地点（确认后自动入库）」，拒绝规划即连带作废清单重新提交
4. **入库、新增地点与新增角色自动创建**：确认后 `saveChapters` 幕下事务批量建章 → 通知入库统计 → **新增地点确定性入库**（`filterNewLocations` 兜底 diff + `plantNewLocations`，置于角色自动入库之前——同大纲流程语义，空清单跳过）→ `filterNewCharacters` 对清单兜底 diff（trim 全等剔除库内已有名、清单内同名去重保留首个、空名剔除），空清单跳过（零 LLM 调用）；非空组「部/幕」两级伪 Outline（章不进 Outline，规划产物与章节点结构不变）并经 `autoCreateCharacters`（`agents/auto-character-agent`）以世界观 + 伪 Outline + `extraContext`（本次规划的章节列表全文——章节概述是新角色言行的一手素材）自动填充角色卡逐张入库（notify「✨ 本幕规划引入了 N 个新角色…」+ 汇总名单）；随后**伏笔处理**（置于角色自动入库之后——新伏笔的服务角色名可能引用本轮自动入库的新角色）：`plantChapterForeshadows`（`workflows/foreshadow-intake.ts`）确定性执行——newForeshadows 新伏笔带登场章（章名→本次规划章节点）与幕归属（act_node_id 挂本幕）入库；登场绑定指令把回传清单中的未绑伏笔按 1-based 序号 patch `appear_chapter_id` 到登场章（**对称顺序校验**：伏笔已有回收章时新登场章须早于最早回收章，`buildChapterOrder` 全书章全局序=部sort→幕sort→章sort）；回收绑定指令把本幕待回收清单伏笔 patch `recover_chapter_ids` 到回收章（同伏笔多条合并为多步回收；登场未绑 / 回收章不晚于登场章跳过并警告）；章名 / 服务角色名未解析、序号越界逐条跳过并 notify 警告（不阻塞其余条目），notify「✨ 本次规划伏笔入库 N 处、绑定 M 处、回收绑定 K 处（X 处未匹配跳过）」；run_finished 携带小说 ID 供客户端刷新

## 大纲重新生成工作流（src/workflows/regen-outline.ts）

客户端「大纲」组头刷新按钮经警告弹框确认后的会话编排（headless `regen-outline <novelId>` 模式，决策见 DECISIONS）：

1. **前置校验**（可读错误 → fatal error）：小说存在 → 世界观已确认（worldviews 表有记录）→ 至少一名已入库角色
2. **数量表单**：askInt 幕数（3-20 默认 5）→ 部数（1~幕数 默认 1），与新建流程一致
3. **复用大纲 Agent**：`createOutline` 入参松绑为 `OutlineContext`（worldview / characters 必带，genre / narrativePov / audience / coreConflict 从 novels 读取，历史未采集项可缺失，重生成复用库内创作条件，不喂旧大纲避免新版本被旧结构锚定）→ save_outline 确认门（预览-反馈-调整循环）
4. **版本切换入库**：`saveOutlineTreeNewVersion` 单事务——该小说全部当前版本行（部/幕/章，含已生成章节）降级 `is_current_version=0` 归档为历史版本，新树以 `version=max+1` 入库为当前版本；回填 novels.description（logline）与 theme（大纲不再落 JSON 产物）；旧节点 ID 随降级失效，客户端完成后重置选中并刷新详情（新幕恢复「规划本幕章节」入口）
5. **新增角色自动入库**：同新建流程收尾动作——`filterNewCharacters` 对新版大纲 `newCharacters` 清单兜底 diff（剔除库内已有名，空清单跳过、零 LLM 调用）→ `autoCreateCharacters` 依据世界观与新版大纲自动填充角色卡并逐张入库（清单随大纲在确认门连带确认过，写库前透明可拦截）
6. **新增地点确定性入库**（同新建流程收尾动作，实际执行置于角色自动入库之前）：`filterNewLocations` 对新版大纲 `newLocations` 清单兜底 diff（剔除库内已有名——**地点只增不改**，旧版入库地点保留不动，空清单跳过）→ `plantNewLocations` 逐条 addLocation（name + description）入库并 notify
7. **伏笔清单挂接新版幕入库**：同新建流程收尾动作——`plantOutlineForeshadows` 对新版大纲 `newForeshadows` 清单确定性创建（幕名取当前版本树即新版幕节点、服务角色名→角色 ID，未匹配跳过并警告，清单已在大纲确认门连带确认过）；**旧伏笔行保留不动**——regen 只降级大纲节点，伏笔不随归档也不清理（旧伏笔 act_node_id 指向已降级的旧幕节点，悬挂但无害——`listUnboundByAct` 按当前 act 查询天然不回传旧版伏笔，伏笔数据保留在库，同「正文行与归档章关联留存」先例；决策见 DECISIONS）

## 章节正文生成工作流（src/workflows/agents/chapter-writing-agent/index.ts）

客户端章节点卡「生成本章正文」入口的会话编排（headless `write-chapter <novelId> <chapterNodeId>` 模式；写作模型未配置回落 Agent 会话模型——校验模型使用 Agent 模型，会话始终要求 AGENT_MODEL_API_KEY）：

1. **前置校验**（全部抛可读错误，由协议入口转 fatal error）：小说存在 → 章节点存在、同小说且类型为 chapter → 章剧情概述非空（旧数据缺内容拒绝）→ 所属幕与部节点存在 → 世界观已确认（worldviews 表有记录）；已有正文不再拒绝——检测到既有 document 即走重新生成路径（isRegen 分流 notify 与保存路径，流程与首次生成完全一致）
2. **上下文组装（全取自库）**：书名 / logline + 叙事视角（novels.narrative_pov，未采集零注入——随【小说】块注入并要求正文叙述全程保持该视角、人称与信息范围不得中途漂移）+ 世界观 JSON + 本章角色完整参考（全部已设定字段；人物属性与作者指导分开，基准叠加已结束迁移）+ 同大纲版本已确认的已结束完整迁移历史与本章变化计划（角色/字段/旧值→目标/起止章/诱因/过渡/序号/修订；未来、草案、取消不注入；计划区间结束不证明正文已兑现）+ 部名与部梗概 + 幕名与幕梗概及关键情节点 + 本章名与剧情概述 + 全书跨幕前后章衔接（上一章正文在 8000 字符预算内优先、缺失或超预算回退概述，下一章只取概述）+ **本章绑定伏笔（可选增强）**：`buildChapterForeshadowContext`（workflows/agents/chapter-writing-agent/foreshadow-context）——登场注入卡片、回收组按登场章全局章序升序注入卡片 + 登场章上下文（正文优先、8000 字符预算内整条注入，未生成/文件缺失/超预算降级概述）+ 多步回收既往回收章概述，【本章伏笔】块插【下一章】块后【参考文风】段前、写作要求条件附加编号顺延、生成前 notify「🔮 本章伏笔」统计与降级计数；无绑定伏笔零注入零通知 + **参考文风（可选增强）**：style_references 表按启用过滤（enabled=1），非空在 prompt 尾部【下一章】块之后插【参考文风】段（每条「（名字）\n内容」，长样本置尾不推远核心上下文且紧邻风格指令）、写作要求附模仿条（模仿叙事语言 / 句式节奏 / 描写风格，不抄袭具体情节与专有名词）、生成前 notify「🖋️ 本次参考文风：名单」；无启用文风零注入零通知（行为与无此功能逐字节一致）
3. **审校与段落修订**：写作偏好按小说级 > 系统级 > 内置默认取生效值。写作模型生成初稿，校审模型每稿一次返回内容、自洽、文风三项。通过要求内容和自洽零硬错；文风只评分记录，不参与通过判定也不产生返修项（偏差建议仍展示给作者）。未达标时写作模型最多两次提交结构化段落补丁，程序核对稿号、授权范围和原文后整批合并。有效候选稿做整章复核，可能引入硬错时回到修前稿。预算用尽或没有可执行的局部修法时保存最后已接纳的稿件，显示待复核。
   `write-progress` 以 `reviewing` 表示审校活动，结束时附当轮完整报告。保存时附实际选中稿的报告，轮次按实际尝试显示。正文写至 `<输出目录>/<小说ID>/<部名>/<章名>.md`，章名冲突时加后缀。
4. **元数据入库绑定**：首次生成走 `saveChapterDocument`、重新生成走 `replaceChapterDocument`（单事务删旧行插新行）插 documents 行（file_path 绝对路径 + 字数，内容不进库）+ 章节点回写 `document_id` 并置 `status=completed`；重生成在事务提交后清理旧正文文件（新旧路径相同——旧文件本就缺失——时跳过防误删新文件；幂等容忍缺失）；任一环节失败回滚删新文件，旧正文行与文件零影响；notify 保存路径与字数；run_finished 携带小说 ID 供客户端刷新详情（章节点 ID 稳定，选中与正文展示保持）；大纲重生成只降级归档章节点，documents 行与正文文件保留（旧正文与归档章的关联留存）

> 伏笔回收按目标章所属树的全书章序区分阶段回收与最终回收；最终章要求完整揭露真相并收尾，内容审校按同源材料检查并产出伏笔整改项。缺失/跨版回收点不猜测最终章，保留既有三轮修订与保底警告策略。详细职责与边界见 [workflows 架构：伏笔最终回收与审校](apps/agent/src/workflows/ARCHITECTURE.md#伏笔最终回收与审校2026-10-14)。

## ReAct 终态工具模式（src/agents/react.ts）

- `runReactAgent` 封装 `generateText({ tools, stopWhen })`
- 调用方定义携带 zod schema 的「终态工具」（submit_worldview / save_outline），execute 闭包记录结果
- 两种停止策略，按终态工具是否可能「被用户否决」选择：
  - 提交不会被否决的 Agent（worldview）：`stopWhen: [hasToolCall(终态工具), stepCountIs(maxSteps)]`
  - 终态工具内含用户最终确认、可能被拒需继续修订的 Agent（character / outline）：不设 stopTool，靠 `isDone` 判定 + maxSteps 兜底（hasToolCall 在工具被调用时无条件停止，无法表达「提交被拒需继续」）
- 续跑机制：传入 `isDone` 后，循环自然结束但终态未达成时（弱模型偶发「宣告调用工具却只输出文本」），自动注入提醒消息并携带完整对话历史续跑（默认 1 次）
- 优点：结果天然过 schema 校验；无需解析 toolResults 结构

## 关键约定

- 环境变量（Bun 自动加载 `.env`，参考 `.env.example`）：
  - 模型配置三来源：客户端设置页（`userData/settings.json` 明文 JSON，设置页维护）> `.env` > 继承环境变量（client 侧 childEnv 解析注入，agent 子进程无感）
  - `AGENT_MODEL_PROVIDER`：可选，Agent 接口类型（`openai` / `deepseek` / `claude`，决定调用哪家官方 SDK 与协议）；留空按有效地址迁移（DeepSeek 官方地址 → deepseek，其余 → openai；地址留空沿用 DeepSeek 官方默认 → deepseek），非法值启动即报错
  - `AGENT_MODEL_API_KEY`：必填，Agent API Key（兼容旧 `DEEPSEEK_API_KEY`）
  - `AGENT_MODEL_NAME`：可选，模型名（DeepSeek 留空默认 `deepseek-flash`，`openai` / `claude` 无默认值需填写；兼容旧 `DEEPSEEK_MODEL_NAME`）
  - `AGENT_MODEL_BASE_URL`：可选，Base URL 留空按 provider 取官方默认地址（openai `https://api.openai.com/v1` / deepseek `https://api.deepseek.com` / claude `https://api.anthropic.com/v1`）；其他兼容服务需填写对应模型名与接口地址（自定义地址须支持所选协议）
  - `WRITING_MODEL_PROVIDER`：可选，独立写作模型接口类型（同上三选）；留空按有效地址迁移（独立写作默认 `openai`），非法值在正文生成前抛可读错误
  - `WRITING_MODEL_NAME` / `WRITING_MODEL_API_KEY` / `WRITING_MODEL_BASE_URL`：可选，写作模型（模型名 / Key / Base URL 三项需同时配置）——正文创作时使用，接口类型可与 Agent 会话模型不同；任一未配置回落 Agent 会话模型，正文生成开箱即用
  - `REVIEW_MODEL_PROVIDER`：可选，独立校审模型接口类型（同上三选）；留空按有效地址迁移（独立校审默认 `openai`），非法值在审校启用前抛可读错误（首段审校调用即报出，不静默换协议）
  - `REVIEW_MODEL_NAME` / `REVIEW_MODEL_API_KEY` / `REVIEW_MODEL_BASE_URL`：可选，校审模型（三项需同时配置）——章节正文联合审校专用，接口类型可与 Agent / 写作模型不同；任一未配置回落 Agent 会话模型（providers/review-model.ts，writeChapter 缺省经 getReviewModel() 取用）
  - `NOVEL_CHAPTER_LENGTH_MIN` / `NOVEL_CHAPTER_LENGTH_MAX`：可选，写作偏好**系统级默认**（章节篇幅下限/上限字数）——客户端设置页「写作偏好（默认）」维护并经 childEnv 注入（三级优先级同模型配置），协议宿主 / CLI 可直设；未配置时正文生成用内置默认（篇幅 2000~3000 字），单本小说的书库级覆盖优先级更高（见「写作偏好两级配置」节）。历史 `NOVEL_STYLE_PASS_SCORE` 已废弃：读取时忽略，不再注入
  - `NOVEL_DB_PATH`：可选，SQLite 路径，默认 `data/novel.db`
  - `NOVEL_OUTPUT_DIR`：可选，大纲输出目录，默认 `output`；协议模式下由宿主进程传绝对路径，`hello` 消息回显校验
- SQLite：Bun 内置 `bun:sqlite`，各 store 共享默认连接（懒加载单例），`PRAGMA foreign_keys=ON` 按连接开启。**跨进程并发约定**（agent 会话写库 / 查询 CLI 子进程同时打开库）：所有连接统一 `PRAGMA busy_timeout=5000`（短锁冲突等待重试，而非默认 0 立即抛 database is locked）；`journal_mode` 与 `user_version` 的写入仅在真正需要时执行（幂等读检查 / 只在迁移分支内写）——版本匹配的纯浏览打开是零写操作，WAL 下读连接与写连接天然共存。十一张表主键均为应用层生成的 **UUIDv7**（时间有序，索引友好）：`novels`（小说信息，1 的根，`pinned` / `favorite` 为书库管理标记，置顶优先排序、收藏星标不影响排序；`chapter_length_min` / `chapter_length_max` / `style_pass_score` 为写作偏好**小说级覆盖**三可空列（19→20 增量迁移，NULL=未设置——正文生成按「小说级 > 系统设置 > 内置默认」解析生效值））；`characters` 与 characterSchema 对应（1:N，自增序 + `novel_id` 外键索引，`version` / `updated_at` 为历史元数据），创作流确认后入库 version=1 即**固定基准**——基准卡只增不改（`updateCharacter` 已退役、IPC/preload 删除、CLI 命令显式拒绝、客户端角色卡只读），人物变化一律经 `character_migrations` 表达；`character_versions` 为角色历史版本快照表（`character_id` / `novel_id` 外键 + 索引，`version` 记编辑前版本号、`character` 存整卡 JSON 文本）——运行期不再写入，仅供 18→19 升级导入与追溯；`character_migrations`（角色迁移，一行一个角色的一个字段变化：`migrate_field` 受控字段路径（历史读取覆盖全部叶子字段；新增、编辑与确认禁止姓名，应用层校验）、`old_value` 服务端派生只读、`new_value` 目标值（新增一律非空，清空可选字段经编辑 patch）、`start_chapter_id` / `end_chapter_id` 区间（结束章 NULL = 开放区间）、`trigger` / `transition_guidance` 创作计划文本（确认时必填）、`sequence` 同角色内原子分配不复用、`revision` 每次编辑或状态变更递增、`status` CHECK 草案/已确认/已取消（草案与取消项不参与角色状态解析）、`outline_version` 绑定的**全书大纲版本**（取章所在树根节点 version，非章节点自身 version；未绑定草案可空）、`group_id` 同次历史编辑的字段差异关联）；`character_migration_versions`（迁移修订快照，`migration_id` / `novel_id` 外键 + 索引，每次编辑或状态变更前整行 JSON 归档，与角色卡历史表区分）；`worldviews`（1:1，`novel_id` 唯一外键，upsert 覆盖更新，`taboos` 数组存 JSON 文本）；`outlines`（大纲树，`parent_id` 自引用外键 + `novel_id` 外键索引，`type` CHECK 部/幕/章——部/幕为大纲阶段两级，章为章节规划段在幕下批量创建；**内容随节点入库**：`summary` 为部/幕梗概与章剧情概述、`key_plot_points` 为幕级关键情节点（JSON 文本列，仅幕节点携带，schema refine 强约束），供写作期按幕内容生成章节、按章概述写正文；`character_ids` 为章级登场角色 ID 绑定（JSON 文本列，仅章节点携带，schema refine 强约束——章节规划确认、新增角色自动建卡之后由编排层名字→ID 解析回填，未绑定的旧章为 NULL=回退全库角色注入）；`status` CHECK 计划中/写作中/写作完成/已废弃，同节点多版本行并存 `version`+`is_current_version`，部分唯一表达式索引 `(novel_id, COALESCE(parent_id,''), sort) WHERE is_current_version=1` 保证同父级下当前版本 sort 唯一——根节点 parent 为 NULL，SQLite 唯一索引视 NULL 互异故 COALESCE 归一；大纲确认后经 `saveOutlineTree` 整树事务入库，重复保存被唯一索引拒绝；章节规划确认后经 `saveChapters` 幕下事务批量建章（父级须为幕且同小说，同一幕重复保存同样被唯一索引拒绝），各章登场角色绑定经 `setChapterCharacters` 单事务批量回填（置于新增角色自动建卡之后——绑定前名单中全部角色已入库、ID 必然存在）；当前版本切换由调用方先降级旧版再提升新版，`document_id` 为章节正文绑定回写列——documents 表已落地，由 `saveChapterDocument` 入库事务同指针写并置 status=completed，列上外键因 SQLite 不支持 ALTER 补加而由事务与 documents.chapter_id 外键共同保证一致性）；`documents`（章节正文元数据，一章一份：`chapter_id` 唯一外键挂 outlines 章节点、`file_path` 正文文件**绝对路径**——**内容存文件系统** `<输出目录>/<小说ID>/<部名>/<章名>.md`（顶层即创作 ID，sanitize 段清理，同名章冲突 -N 后缀；历史旧行可能存相对路径，读取层经 resolveArtifactPath 兼容解析、24→25 迁移已按 output 根存量绝对化）、`word_count` 不含空白字符字数（入库时计算）——`saveChapterDocument` 单事务「插元数据 + 回写章节点 document_id + status=completed」，重复保存被唯一索引拒绝；deleteNovel 级联时先于 outlines 删元数据行并逐文件清理；小说 rename 零文件联动（ID 文件夹与名字无关）；10→11 迁移把存量 content 内联按「小说名-ID」层级落文件）；`locations`（小说世界的地理位置，`parent_id` 自引用外键成层级（城市→大陆）+ `novel_id` 外键索引，`description` 一句话定位、坐标 `x`/`y` REAL、图层 `layer` 自由文本（天上/地面/地底等）、`population` 可空非负整数——x/y/layer/population 均可空（12→13 放宽：自动入库只产生「名字+定位」，地图向坐标留给未来地图功能编辑）——**创作流采集已接入**（大纲与章节规划确认后经 `location-intake.ts` 确定性入库），查询 CLI 已读（novelDetail.locations → 客户端结构树地点组））；`foreshadows`（伏笔，`novel_id` 外键索引：`surface_action` 表面行为 / `hidden_truth` 隐藏的真相必填，`attention_level` CHECK 1-10 读者注意度（1 易发现→10 难发现），`recovery_status` CHECK 枚举 unrecovered/partial/recovered 默认未回收，埋线方式 / 创作目的可选，`appear_chapter_id` 出现章节为可空裸列（chapter 节点写作期落地后补约束，先例 document_id），`act_node_id` 埋设幕节点与 `recover_act_node_id` 回收幕节点同为可空裸列（大纲阶段挂幕，章节规划按幕圈定回传「未绑登场章」与「待回收」伏笔并分别绑定登场/回收章；SQLite 不支持 ALTER 补外键，一致性由写入方保证，先例 outlines.document_id），`recover_chapter_ids` 回收章节 / `character_ids` 服务角色存 JSON 文本多值——完整 CRUD 支持回收状态流转，服务角色应用层校验同小说——**创作流采集与回收规划均已接入**（大纲确认挂幕与回收幕、章节规划绑定登场与回收章、编辑表单手动规划回收章），客户端浏览 UI 为后续需求）；`style_references`（参考文风，`novel_id` 外键索引：`name` 名字 / `content` 文本内容必填——**内容直接进库不落文件**（文风是喂给 LLM 的素材而非人类阅读产物、体量小而恒定、每次生成正文全量注入无懒加载空间，决策见 DECISIONS），`enabled` CHECK 0/1 启用开关默认启用——生成正文只注入启用条目——**客户端结构树「文风」组与 query CLI 三命令（add-style / update-style / delete-style）已接入**（不走创作流、无确认门，编辑表单直写库；小说改名零联动、删除随 deleteNovel 级联））。schema 变更用 `PRAGMA user_version` 版本号管理（当前 28）：**4→5 起 client 书库已投产，仅做保数据的 ALTER 增量迁移**（4→5 为 novels 增列 pinned / favorite；5→6 为 outlines 增列 summary / key_plot_points，旧行留 NULL 不回填；6→7 为纯新增 locations 表、7→8 为纯新增 foreshadows 表，均由 CREATE TABLE IF NOT EXISTS 幂等落地；8→9 为 characters 增列 version（ALTER，DEFAULT 1 旧行不回填）+ 新增 character_versions 快照表、9→10 为纯新增 documents 表（均由 CREATE TABLE IF NOT EXISTS 幂等落地）、10→11 为 documents 去 content 列改文件存储（存量行 content 先按层级落文件再 DROP 列，file_path 回填）；11→12 为 foreshadows 增列 act_node_id（守卫 `version >= 8 && version <= 11`——foreshadows 表自 v8 起已存在，8~11 的库都持无此列的旧表形态，CREATE TABLE IF NOT EXISTS 对其不生效，故守卫须覆盖整段而非仅 version === 11）；12→13 为 locations 表重建迁移——放宽 x/y/layer 可空 + 新增 description 列（SQLite 无法 ALTER 放宽 NOT NULL，按官方重建流程：FK 关闭 → 改名旧表 → 建新表 → 拷数据 → 删旧表 → FK 重开，自引用外键下拷贝顺序无关化；守卫 `version >= 7 && version <= 12`，表异常缺失时跳过重建由基线 DDL 直建新形态）；13→14 为 foreshadows 增列 recover_act_node_id（守卫 `version >= 8 && version <= 13`，表异常缺失时跳过由基线 DDL 直建，同 11→12 先例）；14→15 为纯新增 style_references 表（CREATE TABLE IF NOT EXISTS 幂等落地，无 ALTER，同 9→10 先例）；15→16 为 novels 增列 genre / audience / core_conflict（创作条件直接绑定小说，补列与版本号在 immediate 事务中原子提交、取得写锁后复查版本防并发重复迁移，段内显式写 16 供链式直升继续）；16→17 为 outlines 增列 character_ids（登场角色绑定，补列与版本同事务提交，表缺失或列已存在时只写版本标记）；17→18 为 characters 增列 updated_at（角色卡最近更新时间，补列后回填「最新编辑快照时间，从未编辑则取 created_at」——存量数据语义即末次变更时刻；段内显式写 18 供链式直升继续）；18→19 为固定角色基准与角色迁移——新增 character_migrations 与 character_migration_versions 两表（幂等建表），并在**同一 immediate 事务**内完成「version>1 的角色从 character_versions 第 1 版快照恢复基准写入主行（id / novel_id / created_at / version / updated_at 稳定）+ 沿『快照版本升序 + 当前卡』变化链逐字段比较，改动项各建一条 draft 迁移（同次编辑的多个字段共用 group_id，未改字段不建迁移；历史草案不猜测起始章 / 结束章 / 诱因 / 过渡过程）」；找不到或校验不过第一版时**抛错回滚**（绝不把当前卡冒充第一版），建表 / 恢复 / 导入与版本推进原子提交、导入前复查迁移表为空保证重复打开不重复导入；旧正文文件与章节不被改写；19→20 为 novels 增列写作偏好三列（chapter_length_min / chapter_length_max / style_pass_score——小说级覆盖，NULL=未设置即「跟随系统设置」语义、不回填；补列与版本同 immediate 事务原子提交、锁内复查防并发，表缺失或列已存在时只写版本标记，段内显式写 20 供链式直升继续）；20→21 为 novels 增列 narrative_pov（叙事视角创作条件，NULL=未采集——历史小说与大纲重生成按缺省省略；同款 immediate 事务补列 + 锁内复查 + 段内显式写 21）；21→22 为纯新增三张旧运行缓存表（v26 退役，仅保留迁移链）；22→23 为 foreshadows 增列 recover_act_node_ids JSON 数组与 edit_revision（旧单幕迁单元素数组）；23→24 为 novels 增列 theme（大纲主题——大纲 JSON 产物退役后随确认回填，NULL=未采集）；24→25 为 documents.file_path 存量绝对化（相对路径以 output 根 resolve 成绝对路径回填、已是绝对路径跳过，读取层对未迁移相对行保留兼容解析）；25→26 为建 `workflow_instances` 并删除三张旧运行表（旧运行记录全部舍弃、业务数据与正文文件完整保留）；26→27 为纯新增 `llm_token_usage` 用量账本（2026-11-30）；27→28 为放宽 `idx_workflow_instances_root_target`（谓词加 `AND kind != 'polish-character'`，允许同小说并存多个未完成润色根；DROP 后按基线 DDL 重建，只放宽不收紧）；迁移分支按版本链式逐级补列——每段显式写各自目标版本号（非 SCHEMA_VERSION），否则链式直升时后续段会被短路——每段以来源版本守卫（`version === 4` / `version <= 5`），已是目标形态的段不重放，否则重复 ALTER 报 duplicate column），DROP 重建仅保留给开发期旧库（<4）与异常版本的兜底。NovelState 保留内存接口，由持久化主步骤结果在恢复时重建；整本删除（书库管理）由 `deleteNovel` 单事务级联清各表（outlines / locations 自引用树单语句整删；character_migration_versions 先于 character_migrations、character_migrations 与 character_versions 先于 characters 删除——migration_id / character_id 外键约束；style_references 无文件联动直接随级联清理）并由查询入口逐文件清理正文产物与历史大纲 JSON 残留（`outlineFilePath`）
- stdio JSON 协议（协议模式入口 `headless.ts`，Electron 等宿主 spawn）：消息 schema 定义在 `@novel/shared`（protocol.ts）；启动 `hello` 握手回显数据绝对路径与协议版本；提问 request / 应答 response 按自增 id 关联，无效应答（类型不符 / 越界 / 空 required）以新 id 重问（对齐 CLI 校验循环）；并发 request 由 client 按到达顺序排队呈现；stdin EOF / SIGTERM 即会话结束（state 已增量落库，无需善后；EOF 后 line 提问得 null、其余提问抛 UserAbortedError，与 CLI 语义一致）；协议消息不合法 fail-fast（发 error 消息后退出）。会话模式经 argv 选择（client 侧 `AgentStartOptions` 类型与之一一对应）：无参 = 新建小说全流程；`plan-chapters <novelId> <actNodeId>` = 单幕章节规划；`regen-outline <novelId>` = 大纲重新生成；`polish-character <novelId> [characterId] <formJson>` = 角色 AI 润色（表单 JSON 随 argv，结果经新增 polish-result 消息先行回传）——run_finished 为一次会话正常结束（四种模式共用，携带小说 ID）；会话入参不合法走 stderr NOVEL_AGENT_FATAL + 退出 1，会话内校验失败发 fatal error 消息后退出 1（客户端错误视图）
- Electron 客户端（apps/client）：main 进程 spawn agent 经 `electron/agent-bin.ts` 双态解析（`resolveAgentSpawnCommand`，纯函数、上下文注入可测）——开发态 `bun run apps/agent/src/headless.ts`（cwd=推断出的仓库根；该根里没有源码入口时改用本仓库入口绝对路径——`bun run dev:client` 以 apps/client 为 cwd 时 app 路径的上两级只是 apps/，历史实现会让查询子进程报 Module not found，需本机安装 Bun）；打包态（app.isPackaged）直接执行 extraResources 内编译二进制（`bun run build:agent` 产物，Bun runtime 与 bun:sqlite 内嵌、目标机零依赖，electron-builder extraResources 扁平落安装包 resources/bin/，平台映射与文件名共用 shared `agent-bin.ts`——win32 带 .exe；未映射平台 / 二进制缺失抛可读错误，打包态 cwd 取二进制所在目录）；模型配置经 childEnv() → resolveModelEnv 三级优先级注入——userData/settings.json（设置页维护，明文 JSON，三族模型各含 provider 接口类型：agent / writing / review——校审用于章节正文联合审校，未配齐回落 Agent 模型）> 根 `.env` > 继承环境变量，空值键删除（provider 同款逐层下探，留空不遮蔽下层已配置值，由 agent 侧按最终生效地址迁移）；写作偏好系统级默认经 resolveWritingEnv 同款三级优先级注入 NOVEL_CHAPTER_LENGTH_MIN/MAX + NOVEL_STYLE_PASS_SCORE（只输出已解析到值的键）；`NOVEL_DB_PATH` / `NOVEL_OUTPUT_DIR` 传绝对路径——**按运行态双态**：打包态（app.isPackaged）库固定 `userData/novel.db`（系统标准数据目录，安装目录 Program Files 不可写）并跳过仓库 .env 读取，产物目录经 `resolveOutputDir` 三级优先级解析（设置页「产物输出目录」> .env NOVEL_OUTPUT_DIR > 继承环境变量 > 默认 `userData/output`）；开发态保持仓库 `data/novel.db` 与 `output/`（开发态数据根以 app 路径为起点逐级向上找同时含 data/ 与 apps/agent 的目录，找不到时沿用 app 路径上两级）；设置页的目录选择走 `dialog:pick-output-dir` IPC——主进程 `dialog.showOpenDialog` + 可写性探针（写删临时文件验证，不可写返回错误不采纳），settings:get 一并回传 defaultOutputDir 供设置页展示默认值）；`agent:start` IPC 携带 `AgentStartOptions`（新建小说 / `plan-chapters` 单幕规划 / `regen-outline` 大纲重生成 / `polish-character` 角色润色——含表单 JSON 载荷 / `write-chapter` 章节正文生成）映射为 spawn 参数；agent 消息经 zod 复验后 IPC 转发 renderer，hello 时校验协议版本（不匹配拒绝继续）；中断 = 终止子进程（v1 无优雅取消协议）；agent 非零退出 → 错误视图 + 重启按钮（已完成部分已落库）；书库浏览与管理走一次性查询 CLI——`library:*` IPC spawn 查询 CLI（同款 agent-bin 双态解析；stdout JSON 经 shared query schema 复验，8s 超时兜底；管理命令 rename / pin / unpin / favorite / unfavorite / delete / set-writing-prefs（写作偏好小说级覆盖，library:setWritingPrefs IPC） / add-character / save-migration / add-migration / update-migration / confirm-migration / cancel-migration / add-style / update-style / delete-style，查询入口统一走 openDatabase 连接以顺带完成版本迁移）；renderer 为页面级切换：两栏浏览主页（顶栏左上角小说切换器 NovelSwitcher——纯切换下拉、常显当前小说名 /「选择小说」占位、当前项高亮勾选、↑↓/Enter/Esc 键盘可达；**选中后紧随 NovelActions 管理操作组**——重命名 / 置顶 / 收藏 / 写作偏好 / 删除，未选中不渲染；行内右键与「⋯」菜单已退役，原 LibraryManager 弹层与 NovelListPanel 删除；顶栏「书库」入口进入独立整页 LibraryPage（全部小说列表，选中行下方展开同款操作组，与浏览页共用选中态，Esc / 返回回浏览页）；选中小说经 `electron/ui-state.ts` 的 `ui-state:get` / `ui-state:set-last-novel` 持久化到 userData/ui-state.json——启动先读书库与该记录，命中才自动选中、记录失效则清空；工作区为世界观·地点·角色·伏笔·大纲·文风结构树 + 右栏预览——伏笔组「伏笔」在角色与大纲之间（按埋设幕两级树：幕顺序对齐当前大纲树、未绑幕与归档旧幕伏笔归「未绑幕」组；组头与幕分组均可收起、会话内保持，点击伏笔叶右栏预览）；文风组「文风」在大纲之后（设定→规划→结构→写作素材），组头可整组收起（默认展开、会话内保持）且带「＋」新建入口（进入右栏新建文风态）、空组「（暂无文风）」占位、叶子禁用条目带「（已停用）」后缀，点击叶子右栏预览——角色与大纲分组可整组收起、角色组头「＋」进入右栏新建角色态，改选节点即退出）↔ 独立创作页（CreationFlow 挂载即发起会话，整页呈现、头部返回按钮终止 agent 返回书库；run_finished 后回浏览页刷新书库并选中新作）↔ 独立章节规划页（ChapterPlanFlow：幕节点卡「规划本幕章节」入口进入，`plan-chapters` 模式 spawn，与 CreationFlow 共用 useAgentSession 会话泵；本幕资料/会话导航与共享卡片流，活动/回答历史可回看，窄窗资料折叠、无新建小说阶段条；run_finished 后回浏览页刷新详情并保持选中该幕）↔ 独立大纲重生成页（OutlineRegenFlow：「大纲」组头刷新按钮 → OutlineRegenDialog 警示弹框——告知旧大纲与已生成章节将归档清空——确认后进入，`regen-outline` 模式 spawn，run_finished 后回浏览页刷新详情并重置选中——旧节点 ID 已降级失效）↔ 独立设置页（SettingsPage：左导航分类「模型设置 / 写作偏好 / 外观」+ 右设置项纵向铺开，返回按钮 / Esc 回浏览页，纯客户端不改库）。大纲浏览读 outlines 表当前版本节点——结构树按 parentId 建树（部▸/幕·/章），「大纲」组头切换钮可整组收起/展开（默认展开、会话内保持），部/幕节点可展开收起（Chevron 切换与节点选中解耦，默认全展开、会话内保持），点击节点右栏 OutlineNodeCard 展示该节点 summary 与 keyPlotPoints，幕卡对未规划幕显示「规划本幕章节」入口（已规划的幕隐藏 / 旧数据幕禁用并提示原因），章卡对无正文章显示「生成本章正文」入口、有正文章显示「重新生成」入口（write-chapter 内联会话由 PreviewPane 收口：目标章 id 记录生成态、各章入口禁用、run_finished 后刷新详情，卸载即 agent:stop——对齐角色润色订阅模式；重生成经 ChapterRegenDialog 弹框确认覆盖——告知旧正文不归档不可恢复与真实模型开销——后复用同一会话，进度区块与正文卡并存展示），有正文时正文卡展示约 N 字全文（详情 documents 按 chapterId 匹配、content 查询时读文件，缺失为 null 占位），历史数据（6 版迁移前入库）两列为 null 时展示空占位；章节点绑定登场角色时以「登场人物」区块展示（characterIds 经详情 characters 解析名字，未匹配兜底原 ID；未绑定的旧章不渲染）；已生成正文的章若其登场角色存在**影响本章**的迁移修订（当前或修改前已确认范围起始章序 ≤ 本章章序，且修改时间晚于正文生成时间），正文卡顶部给「登场角色的迁移计划已更新（名字 字段 第 N 条）——建议重新生成」提示（起始章更晚的迁移不会让早期章节显示过时、绑定归档旧版大纲的迁移不混入新版；只提示不自动重写——已生成正文为冻结产物）；本章涉及的伏笔以「伏笔」区块展示——详情 foreshadows 过滤登场（appearChapterId 命中本章）/ 回收（recoverChapterIds 含本章）两组（同一伏笔可两组各一条），服务角色 ID 经详情 characters 解析名字（未匹配兜底原 ID），逐条「[登场/回收] 表面行为 ⇢ 隐藏真相（注意度 N，服务：名字…）」、无则不渲染；角色节点右栏为**只读**角色卡（固定基准，无编辑入口）+「角色迁移」清单 → CharacterMigrationPanel（逐条展示序号 / 状态 / 修订版 / 字段 / 原值→目标值 / 章节区间 / 诱因 / 过渡描述，提供新增·编辑·确认生效·取消·复制为新草案（归档旧版方案重新绑定）；旧值只读由服务端派生、起止章下拉用当前大纲章列表、客户端预校验必填与起止顺序、服务端错误原样回显、成功刷新详情、取消零写入）；「＋」新建角色仍用 CharacterEditForm（空初始值，13 字段、7 必填校验、AI 润色回填，提交入库 version=1 即基准，提交后自动选中新角色）；伏笔节点右栏为全字段只读卡（表面行为 / 隐藏真相 / 注意度 / 回收状态中文 / 埋设幕名 / 登场章名（未绑定占位）/ 服务角色名 / 埋线方式 / 创作目的——幕/章/角色 ID 解析名字，未匹配兜底原 ID）+「编辑伏笔」入口 → ForeshadowEditForm（全字段含登场章下拉单选——选项为当前版本章节点「部/幕/章」名，可清空——与服务角色多选、注意度 1-10 整数与必填校验；提交经 query CLI `update-foreshadow` 直写库——完整卡转 patch：可选空=null 清空、回收章不入 patch 保留现值；成功刷新详情（伏笔 id 稳定选中不失效）、取消零副作用）；文风节点右栏为只读卡（名字 + 启用徽标「启用中/已停用」+ 内容全文 pre-wrap 滚动阅读，不展示 id）+「编辑文风」入口 → StyleEditForm（新建/编辑共用：名字与内容必填、内容软上限 20000 字符超限禁提交、启用开关；编辑态附「删除」confirm 确认；提交经 query CLI 三命令直写库，成功刷新详情、取消零副作用——新建成功自动选中新条目、删除成功重置选中）；大纲 JSON 产物已退役（大纲只入库，theme 存 novels 行）；GPU/sandbox 禁用开关**仅 WSL 检测命中时生效**（`/proc/version` 含 microsoft——WSL2 GPU 子进程启动即崩，禁用后软件渲染；真实桌面恢复硬件渲染与沙箱）；诊断钩子 `NOVEL_CLIENT_AUTOSTART=1`（renderer 自动打开创作覆盖层）/ `NOVEL_CLIENT_SELECT=<novelId>`（自动选中并预览）/ `NOVEL_CLIENT_SETTINGS=1`（自动打开设置页）/ `NOVEL_CLIENT_SCREENSHOT=<path>`（无头冒烟 / 截图存盘退出）/ `NOVEL_CLIENT_THEME=system|light|dark`（强制覆盖外观主题，仅显式设置时生效——无头双主题截图验证用）
- deepseek-flash 对主角归一化存在改写漂移，已通过「强约束 prompt + 用户确认门」缓解（见 DECISIONS）

## 客户端打包分发（electron-builder，2026-11-20）

`bun run dist`（根入口）= `build:agent` 编译全平台 agent 二进制 → electron-vite build（主/预加载/渲染三段 bundle 到 `out/`）→ electron-builder 打包，产物落 `apps/client/release/`（gitignore）。配置 `apps/client/electron-builder.yml`：

- **files 只带 `out/**`**——三段进程均经 electron-vite bundle，无运行时 node_modules，app.asar 约 41MB。
- **agent 二进制经 extraResources 随包**：`from: resources/bin/${os}-${arch}` → `to: bin`——electron-builder 宏按当前构建平台选暂存目录（`scripts/build-agent.ts` 产物，目录名 win/mac 为宏命名，见 shared `agent-bin.ts`）并**扁平**落安装包 `resources/bin/`（asar 内无法 exec 可执行文件）；可执行位在打包中保留，客户端 `electron/agent-bin.ts` 按该路径 spawn（见关键约定 Electron 节）。
- **平台目标**：Linux=AppImage（`--dir` 出 `linux-unpacked/` 供冒烟）；Windows=zip（NSIS 安装器在 Linux 构建需 wine——`signAndEditExecutable: false` 只能跳过 rcedit，NSIS 自身仍需；正式安装包在 win/mac 机器构建时把 target 改回 nsis）；macOS=dmg 配置先行（需 mac 机器）。图标按用户指示暂缺，沿用 Electron 默认（electron-builder 警告不阻塞）。
- **打包态身份**：`apps/client/package.json` 的 `productName: novel-agent` 决定 Electron 应用名与 userData 目录名（缺省会回退 `@novel/client`——Linux 可执行名同理显式 `executableName`）；版本号与根对齐 1.0.0。
- **GPU/sandbox 条件化**：禁用开关仅在 WSL 检测（`/proc/version` 含 microsoft）命中时生效——WSL2 开发环境保持软件渲染可用，分发的安装包在真实桌面恢复正常硬件渲染与沙箱。

打包产物冒烟（WSL2 本机验证路径）：隔离 `XDG_CONFIG_HOME` 运行 `linux-unpacked/novel-agent`——浏览首屏 `library:list` 经打包态 query 二进制建库（user_version 迁移链）、`NOVEL_CLIENT_AUTOSTART` 创作会话经打包态 headless 二进制写 novels/workflow_instances 行、spawn 日志命中 `resources/bin/novel-headless`、截图有效、原用户配置零污染。win/darwin 产物仅验证结构与打包流程，运行验证待真机/CI。签名公证与自动更新为后续独立需求。

## 小说创作条件持久化

`packages/shared/src/novel.ts` 定义四项可空创作条件与部分更新契约。NovelStore 负责字段校验和 JSON 编解码。数据库 15→16 补 genre / audience / core_conflict 三列，20→21 补 narrative_pov 列，历史 NULL 表示未填写。书库选中小说后默认打开「小说信息」，由 `NovelInfo` 展示详情并通过 IPC 和 `set-novel-creation-params` 保存编辑字段。创建流程在生成大纲前重新读取小说行，大纲重生成同样读取库内现值。


## 角色迁移修改与回归边界（2026-10-14）

- `migration-store.saveMigration` 以 immediate 事务承载表单新建/编辑及可选确认；嵌套存取产生的主行、序号分配与修订快照一起提交或回滚。已确认编辑重新校验完整确认条件并保持状态，不重复确认。
- 确认或编辑已确认迁移后，在提交前校验同字段整条旧值链。插入/重排/改绑大纲版本改变下游依据时拒绝并回滚，不自动改写已确认计划；跨版本编辑同时检查来源链与目标链。
- 详情增加 `migrationVersions`：被修改前的迁移状态与修改发生时间。客户端陈旧提示使用正文生成后发生的修订，取当前确认范围与旧确认范围并集；取消或后移仍提示旧影响范围，重生成后提示消失。历史载荷缺省空列表。
- `CharacterMigrationPanel` 区分新建/编辑状态；复制只提供初始内容，保存创建新行且不修改源记录。表单统一经 `save-migration` CLI 与 `library:saveMigration` IPC 提交，确认失败零写入。
- v18 升级缺少历史表时检查是否有 version>1 角色；有则报出角色 ID 并回滚，不将当前编辑卡视为基准。
- `happy-dom` 是客户端测试开发依赖，交互测试运行真实 React + DOM 并接真实 SQLite；定向入口 `bun run test:character-migrations`，完整回归矩阵见 [角色迁移测试流程](docs/character-migration-testing.md)。

## Agent 模型配置与历史兼容（2026-10-16）

`providers/model-factory.ts` 按所选 provider 调用对应官方 SDK：OpenAI 显式 `chat(model)` 走 Chat Completions（provider 默认的 Responses API 不适用于自定义兼容地址）、DeepSeek 用官方包（`convert-to-deepseek-chat-messages` 在 json 响应格式下自动注入 JSON 指令与 schema——通用兼容接口不注入，DeepSeek 服务端会以 400 拒绝「prompt 不含 json 字样」的 json_object 请求，即此前报错的根因）、Claude 走 Anthropic Messages 协议（鉴权 `x-api-key` + `anthropic-version`，结构化输出经 `output_config` 或强制 json 工具）。业务侧只见统一的 `LanguageModelV4`。

配置解析：`resolveAgentModelConfig` 输出 `{ provider, apiKey, modelName, baseUrl }`——provider 显式值优先，缺省按有效地址迁移（`shared/model-provider.ts` 的 `resolveAgentModelProvider` / `resolveWritingModelProvider` / `resolveReviewModelProvider`，客户端设置页回显生效选项用同一组纯函数）；地址留空按 provider 取官方默认；模型名留空仅 DeepSeek 有默认值。非法 provider / 非 DeepSeek 缺模型名的可读错误由 `describeAgentModelConfigError` 交 index.ts 与 headless.ts 的启动检查打印退出（module 级 `model` 常量创建于 import 期，故解析函数本身不抛错）；写作与校审模型的非法 provider 分别在 `resolveWritingModelConfig` / `resolveReviewModelConfig` 直接抛错（启用前即报出）。客户端 settings 的 `agentModel` / `writingModel` / `reviewModel` 均为 `provider + 三字段`，provider 空串 = 历史配置未设置且**不做地址推断**（否则会遮蔽 `.env` / 继承环境里已配置的值）；`resolveModelEnv` 输出十二个模型变量供 childEnv 注入，空串键删除。设置页经 `settings:get` 回传的 `effectiveProviders`（`resolveEffectiveModelSettings` 复用三级优先级与 shared provider 推断）显示**生效**接口类型；保存时，编辑该组任一连接字段（接口类型 / Key / 模型名 / Base URL）即保存当前显示的 provider，防止自定义地址再次推断为其他协议；该组连接未编辑时写回设置文件原值（空串保持「按地址迁移」），仅修改外观或写作偏好不遮蔽环境配置。校审模型已接入章节正文联合审校：REVIEW_MODEL_* 三项齐全用独立校审模型，任一未配置整体回落 Agent 会话模型。

`@ai-sdk/openai` / `@ai-sdk/deepseek` / `@ai-sdk/anthropic` 与 `ai` 在 apps/agent 中**锁定具体版本**（不用 `^` 范围）：四者的 `@ai-sdk/provider` / `@ai-sdk/provider-utils` 依赖须落在同一副本上，且 DeepSeek 的 JSON 指令注入行为与版本绑定——升级需整组一起升并复跑 provider 协议回归。

设置页默认掩码展示各模型组的生效 API Key，并在输入框内提供独立显隐按钮。生效值按设置文件、开发态 `.env`、继承环境变量依次解析。表单保留设置文件原值，只有编辑 Key 字段才修改该组保存值，环境提供的 Key 可继续由环境维护。

## 模型连通性测试（2026-12-07）

设置页三个模型组各带一个「测试连接」按钮，用**真实 SDK 发一次最小请求**验证填写的连接是否可用——只做静态配置检查（`describeAgentModelConfigError`）无法发现错误的 Key、失效的地址或不存在模型名，而这些错误都要到运行期才暴露。

- **分层**：客户端不依赖 `@novel/agent`，主进程也不能直调 providers，因此链路是 renderer（按钮）→ IPC `settings:testModel`（`electron/main.ts`，shared schema 双向复验）→ `query test-model`（连接 JSON 经 stdin，与 `save-document-content` 同一载荷传递方式）→ `providers/model-test.ts` 的 `testModelConnection`。该命令**不读库也不写库**，库损坏或首次启动时也能验证配置。
- **超时与重试**：探测自身总超时 20s（`MODEL_TEST_TIMEOUT_MS`），IPC 侧 `runLibraryQuery` 给 30s——宿主超时必须大于探测超时，否则宿主先杀进程会把「超时」误报成命令失败。SDK 默认重试会把 429 拖到 6s 且 `AI_RetryError` 丢掉 `statusCode`，故显式 `maxRetries: 0`，让失败分类准确。
- **本地先检**：四个连接字段都能成功创建模型实例（错误全在运行期），因此先做本地校验——非法 provider、空 API Key、非 DeepSeek 缺模型名都直接给 `kind: "config"` 与可操作提示，不发请求。
- **结果契约**（`packages/shared/src/model-test.ts`）：`ok: true` 带 `provider / modelName / elapsedMs / totalTokens`；`ok: false` 带 `kind`（config / auth / model / rate-limit / network / timeout / server / unknown）、`message`、`statusCode`。分类按 `statusCode` 优先（401/403 → auth、400/404/422 → model、429 → rate-limit、≥500 → server）、再按错误名（TimeoutError / AbortError → timeout）、最后按网络措辞（`NETWORK_HINTS` 含 errno 系列与两套 fetch 实现的措辞——Bun/undici 的 `fetch failed`、macOS Open 实现的 `Cannot connect to API`）。
- **业务失败仍 exit 0**：`test-model` 只在用法/schema 错误时非零退出；探测失败是**结论**而非故障，非零退出会让宿主丢掉 `kind` 分类、只剩一句 stderr。
- **设置页**：`model-test-state.ts` 纯逻辑负责「测哪一组」（本组三项齐全就测本组，否则回落测实际会使用的 Agent 模型并在结果下注明）、耗时文案、失败分类的中文标签与建议、状态到展示的映射；`SettingsPage` 用 `testRunId` 递增丢弃在途旧结果——任一连接字段一改，上一次结论即作废回到 idle。**测试通过不自动保存**：设置页仍需点「保存」才落盘。
- **验证**：`providers/model-test.test.ts` 在独立子进程里拦截 `globalThis.fetch`，按 mode 覆盖三种 provider 的成功路径、请求形态（Bearer / `x-api-key`）与八类失败；`query.test.ts` 用 `Bun.serve` 起本地 OpenAI 协议端点跑真实 CLI（必须用异步 `Bun.spawn`，`spawnSync` 阻塞事件循环会让同进程端点收不到请求）；真实 Electron 隔离环境用假端点 + CDP 驱动三组按钮，确认成功 / 404 / 网络不可达 / 回落四种结果与浅暗主题、宽窄窗口下的排版。

## 写作偏好两级配置（2026-10-14）

章节篇幅按「小说级 > 系统级 > 内置默认」解析，正文生成（writeChapter）在组上下文前解析一次生效值：篇幅条直接进写作 prompt（`篇幅约 X~Y 字`）。**文风自 2026-12-07 起不再有合格线**，只按宽松量表评分并把分数落库（见「文风评分只记录不设阈值」节）。

- **小说级**：novels 表两可空列（chapter_length_min / chapter_length_max，19→20 迁移、NULL=跟随系统设置；`style_pass_score` 在 28→29 迁移中物理删除），客户端书库管理弹层「写作偏好」经 WritingPrefsDialog → set-writing-prefs 直写库（全量替换、schema 成对校验）；小说级覆盖生效时生成前 notify 通报。
- **系统级**：settings.json `writing` 组（normalizeSettings 逐字段校验、非法归 null），childEnv 经 resolveWritingEnv 三级优先级（设置 > .env > 继承环境变量）注入 NOVEL_CHAPTER_LENGTH_MIN/MAX；agent 侧 `providers/writing-prefs.ts` 读取（非法值静默归 null），协议宿主 / CLI 亦可直设。历史 `NOVEL_STYLE_PASS_SCORE` 已不再注入，agent 侧也忽略该变量。
- **内置默认**：篇幅 2000~3000 字（沿用历史值）。
- 解析规则（shared `writing-prefs.ts` 纯函数）：篇幅 min/max 为**一个整体**覆盖——某级只有一半或 min > max 时该级整体视为未设置（不拼接两级端点）。
- 客户端刷新：保存偏好始终刷新书库，仅目标为当前选中小说时重载详情；详情刷新完成或失败时复查最新选中 ID，切换后丢弃迟到响应。WritingPrefsDialog 加载失败显示原始错误与取消按钮，仅加载成功后显示保存入口。

## 文风评分只记录不设阈值（2026-12-07）

用户决定删掉「文风合格线」这一设置项：文风相似度不是可判定的硬标准，把它当通过/返修门槛会迫使模型为凑分改写本来合适的段落。改为**只评分、只展示**。

- **审校侧**（`workflows/agents/chapter-writing-agent/chapter-review.ts`）：prompt 不再给合格线，只要求「依据量表独立给参考文风打分（仅记录，不作为是否通过或返修的判据）」；`passed` 只看内容约束与章内自洽；`repairs` 过滤掉全部 `kind === "style"` 项，文风偏差不触发定点修订，但 `style.issues` 里的偏差建议仍在过程卡展示。
- **落库**：`writeChapter` 保存正文时把 `report.style.skipped ? null : report.style.score` 作为 `styleScore` 传给 `saveChapterDocument / replaceChapterDocument`，写进 `documents.style_score`（0~100 或 NULL）。NULL 的三种来源——未配置参考文风（skipped）、审校依据不足（score 为 null）、正文被手动改写（`updateDocumentContent` 显式置 NULL，旧分数不再代表当前内容）。
- **展示**：只在章节页章卡正文行——`OutlineNodeCard` 同时满足「`styleScore !== null`」与「本小说有启用的参考文风样本」（`PreviewPane` 传 `styleEnabled`）才渲染 ` · 文风评分 N 分`；进度卡把文风阶段改为「有分数即完成、依据不足标待复核」，文案 `${score} 分（仅供参考）`。
- **协议与迁移**：`write-progress` 去掉 `stylePassScore` 字段（PROTOCOL_VERSION 仍为 6，历史消息中的该字段被忽略）；schema 28→29 删除 `novels.style_pass_score` 并在 `documents` 增列 `style_score`。
- **客户端原地更新**：`App.handleDocumentContentSave` 在保存成功后必须同时把详情的 `styleScore` 置 null——详情不回全量，否则章卡会继续显示旧分数（真实 Electron 隔离验证发现的缺陷，`App.interaction.test.tsx` 有回归）。

## 分层运行实例与恢复（2026-11-26）

设计见 [`docs/superpowers/specs/2026-11-26-workflow-recovery-design.md`](docs/superpowers/specs/2026-11-26-workflow-recovery-design.md)。

`WorkflowInstanceStore` 使用与 `NovelStore.database` 相同的 SQLite 连接。25→26 迁移在 immediate 事务内建 `workflow_instances` 并删除 `workflow_runs` / `workflow_steps` / `agent_message_traces`（旧运行记录全部舍弃，业务数据保留），锁内复查版本。

`workflow_instances` 一次逻辑调用一行：`kind` 决定阶段枚举与合法子类型，`status` 三态（pending / complete / failure）与 `reason` 两值由 CHECK 联合约束，`(parent_id, parent_stage, call_key)` 唯一保证同一调用位置只有一个子行，`UNIQUE(id, novel_id)` + 复合自引用外键禁止跨小说挂接。执行权只在根（`owner_pid` / `owner_token`），后代写入校验根 token；活进程拒绝第二执行者，死进程可接管。载荷只接受普通 JSON。

阶段原语 `WorkflowContext.runStage` 命中已提交结果即复用；提供 `commit` 时副作用与阶段结果同事务原子提交。`runChild` 按「父实例 + 父当前阶段 + 调用位置」递归驱动子实例：complete 交付 `delivery`、pending 递归执行、failure 交显式重试。终态工具的接纳凭据（`__accepted`）在用户确认成功时即落库，断电恢复不必重新确认。

根调度 `runWorkflow`：查找/创建/领取同事务；已完成根返回 `final`；失败根经 `retryRoot` 翻回 pending 后重新领取。用户主动取消（`SessionCancellation`：CLI Ctrl+C/Ctrl+D、stdin EOF、Electron stop/SIGTERM）保持 pending 且不写 failure；程序或模型故障由 `failChain` 标记异常节点与待定祖先。`classifyFailure` 在模型调用边界识别 llm error，其余归 workflow error。

Electron 停止时先关闭 agent 的 stdin，等待取消收尾释放根锁。CLI 收到 SIGINT 时结束正在等待的读取。ReAct 从最后一次完整轮次恢复，旧断点中的取消工具结果随所属轮次裁掉。正文生成、审校和修订共用会话取消信号，并在正文落盘前设取消检查。

`agents/react.ts` 每个 SDK step 结束把已发送消息写入当前实例；回调内写入失败主动中断请求（SDK 的 `notify` 会吞掉回调异常）。`workflows/resume-workflow.ts` 只接根 runId 分发四类编排。书库恢复入口来自 query `pendingRuns`（只列根）。正文生成与角色润色的运行持久化仍是独立待办。

## 伏笔多幕回收规划（2026-10-16）

shared `outlineNewForeshadowSchema` 要求 `recoverActNames` 非空且不重复；`chapterNewForeshadowSchema` 要求 `recoveryPlan`（回收幕 + 章名清单）。注意度保持 1 易发现、10 难发现；更难发现可回收更晚是节奏指导。Agent 确认前校验真实、唯一的幕章引用及顺序，回收幕不得早于登场幕，同幕具体回收章必须更晚。章节 Agent 获得完整当前大纲，既有本幕登场/回收清单必须覆盖；新伏笔对未规划后幕先确定幕，章名留空，已有幕则选真实章。多幕计划在前幕保留核心真相、最后计划幕完整揭露。

22→23 增量迁移在 immediate 事务内新增 `foreshadows.recover_act_node_ids` JSON 数组与 `edit_revision` 整数，旧单幕转单元素数组、无则 []，旧编辑版本 0，原时间戳与注意度不变；锁内复查，失败回滚。store 保留旧 singular 读取为数组首项，add 第四参兼容字符串/数组。查询详情新增 `recoverActNodeIds`（契约可选供旧载荷兼容），不暴露内部编辑计数。每幕按自己的章绑定识别未细化任务，自动回收绑定追加去重并按全书章序排列。

主流程恢复既保存确认产物，也固定确认时清单序号映射。未确认子步骤重跑刷新本幕两清单及当前大纲；已确认缓存沿用原映射。`foreshadow-plan.ts` 将普通编辑修订与工作流绑定追加区分：用户显式更新递增 `editRevision`，自动绑定指定 workflow 来源保持计数；只有核心设定不变、绑定单调增加且编辑版本一致的新快照可合并，旧无版本快照保守保护。原空章回收幕在暂停期间已规划时，通过受限细化步骤选择真实章，再确认并缓存后入库，不丢弃已确认伏笔。

React/CLI 确认门展示全部回收计划，预览逐幕列已绑定章或待细化。`agents/chapter-writing-agent/foreshadow-context.ts` 根据目标树版本与后续计划幕检查最终回收；仍有更晚计划幕未细化时只给阶段回收，写作和审校继续复用同源材料。工作流实现与边界详见模块 ARCHITECTURE.md。

### Provider 审查修复（2026-10-16）

角色润色使用本地 polishedCharacterSchema 输出契约：顶层与 basicInfo 的全部字段必填，满足 OpenAI strict json_schema 的 required 要求；输入与持久化仍使用原 characterSchema，可选字段语义保留，不关闭严格输出、不改写角色基准。协议回归经真实工作流、三家 SDK 和内存 SQLite 执行，仅替换网络边界。SettingsPage 的 modelTouched 按模型组跟踪四个连接字段，编辑时固化当前显示的 provider；主题与写作偏好不触碰模型组。

## 正文模型诊断与缓存（2026-11-26）

初稿在 Claude 请求上沿用默认缓存设置。联合审校的静态资料和当前稿分成两个消息块，Claude 显式断点在静态资料末尾。其他 provider 依其前缀缓存机制处理。补丁请求只带本轮问题、授权段及相关证据、邻段和必要创作资料。

`onUsage` 上报初稿、段落补丁和联合审校的模型、轮次、输入输出 token、缓存读写计数和 API 耗时。缺失计数记 null。headless 通过 stderr 记录 `chapter-writing-usage`；日志仅含诊断元数据。线上缓存、费用及文学质量以实际回放为准。
