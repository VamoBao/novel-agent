# novel-agent

一个基于 Bun + TypeScript 构建的交互式小说创作 AI Agent 应用（Bun workspaces monorepo：CLI 应用 `apps/agent` + 共享 schema 包 `packages/shared`，Electron 客户端 `apps/client` 建设中）：通过类型 / 叙事视角 / 受众问答、世界观 / 角色 / 核心冲突的多轮收集确认、两级大纲（部→幕）生成确认入库（大纲 Agent 经 `list_characters` 查询角色库、save_outline 结构化入参附新增角色清单（名字+一句话定位）、未创建伏笔清单（表面行为+隐藏真相+注意度+服务角色名+埋设幕名+必填回收幕名清单——可多幕，须为真实幕名且不早于埋设幕）与新增地点清单（名字+一句话定位），随大纲进确认门连带确认，确认入库后编排层兜底 diff 并自动填充角色卡入库、伏笔清单经确定性创建挂幕入库——幕名/服务角色名未匹配逐条跳过并 notify、新计划回收幕无效时拒绝，旧确认缓存保留兼容警告，新增地点清单经确定性入库（名字+一句话定位，置于角色自动入库之前）），完成小说前期设定与写作准备（类型、叙事视角和受众经汇总确认后一起入库，核心冲突单独确认；四项均在小说信息展示与维护，大纲读取库内条件），并按 UUIDv7 创作 ID 持久化到 SQLite（大纲只入库——title/logline/theme 回填 novels 行，大纲 JSON 产物已退役不再落盘）；**角色首次入库的第一版即固定基准、只增不改**——人物变化一律经角色迁移（`character_migrations`，一行一个字段变化：受控字段路径 + 服务端派生的只读旧值 + 目标新值（新增时一律非空，清空可选字段经编辑）+ 起止章区间 + 诱因 + 过渡描述 + 序号 + 修订版 + 草案/已确认/已取消）表达，章节绑定校验同小说/同一全书大纲版本/章节点与同字段区间不重叠、后续依赖时不得改新值或取消，客户端角色卡改只读并由迁移清单（新增/编辑/确认/取消/复制为新草案）维护人物线，18→19 升级把 version>1 的角色主行恢复为第一版基准并把历史编辑差异逐字段导入草案（找不到/损坏第一版则拒绝猜测并回滚）；大纲确认（及新增角色自动入库）后会话即收尾，章节规划（章名 + 剧情概述与逐章登场角色清单——库内与新角色全列、全员带一句话 role，本幕「未绑登场章」的伏笔随规划上下文回传 LLM，save_chapters 结构化入参附新伏笔清单（表面行为+隐藏真相+注意度+服务角色名+登场章名）、伏笔绑定指令（回传清单序号+登场章名）与新增地点清单（名字+一句话定位），随规划进确认门连带确认——新增角色由逐章清单对角色库派生展示；确认后幕下建章、派生新角色经兜底 diff 自动填充角色卡入库、各章登场名单名字→ID 单事务回填绑定到章节点 character_ids（绑定前全部角色已入库），新伏笔带登场章入库、既有未绑伏笔按绑定指令绑定登场章、新增地点确定性入库（确定性代码，章名/角色名/序号未匹配逐条跳过并 notify），世界观未确认时前置拒绝）不自动衔接，由幕节点「规划本幕章节」入口逐幕手动发起；章节正文经章节点「生成本章正文」入口由写作模型（接口类型可与 Agent 不同，未配置时回落 Agent 模型）按章节概述生成（叙事视角随【小说】块注入并要求全程保持；篇幅要求与文风合格线按**写作偏好两级配置**解析——小说级（novels 表三可空列，书库管理弹层「写作偏好」维护）> 系统设置（客户端 settings.json writing 组，经 NOVEL_CHAPTER_LENGTH_MIN/MAX + NOVEL_STYLE_PASS_SCORE 环境变量注入）> 内置默认 2000~3000 字 / 80 分；篇幅 min/max 为整体覆盖、半设或乱序的级防御性跳过；【登场角色参考】按章节点 character_ids 绑定收窄注入本章阵容，未绑定旧章回退全库注入并 notify）（库内启用的参考文风——`style_references` 表经结构树「文风」组维护、内容直接进库——非空时随上下文注入 prompt 并要求模仿其文风，无启用文风零改动；本章绑定伏笔同样随上下文注入——登场伏笔注入卡片、回收伏笔注入卡片+登场章上下文（正文优先、概述兜底、8000 字符预算护栏，`workflows/agents/chapter-writing-agent/foreshadow-context.ts` 纯函数组装），无绑定伏笔零注入，伏笔设定由此对未写章节滚动生效），**生成后、落盘前联合审校和段落修订**（每稿一次查内容、文风和自洽，按段号与原文证据返回修订目标；最多两次定点补丁，每个有效候选整章复核，可能引入硬错则退回修前稿，保底标待复核），**内容存文件**（`<输出目录>/<小说ID>/<部名>/<章名>.md`——顶层文件夹即小说创作 ID、首次生成正文时创建、改名零文件联动；documents 表只留 file_path **绝对路径**元数据——用户中途更换输出目录后旧正文仍指向真实位置，读取层兼容历史相对行；章节点绑定 document_id）并在章卡展示；已有正文的章可经「重新生成」入口（弹框确认覆盖——旧正文不归档、不可恢复）重走同一流程，新正文通过校验后覆盖替换（同事务换库行、提交后清理旧文件，失败旧正文零影响）；已入库大纲可经「大纲」刷新入口重新生成（新版本入库、旧版与旧章归档为历史版本，新版大纲的新增角色与伏笔清单同样经确认门连带确认后自动入库——伏笔挂接新版幕节点）。CLI 入口 `apps/agent/src/index.ts`。

## 小说信息与创作条件确认（2026-11-30）

书库选中小说后默认展示「小说信息」。结构树入口与编辑表单支持小说类型、叙事视角、目标受众和核心冲突。详情查询返回原生字段，编辑经 `library:setNovelCreationParams` 和 `set-novel-creation-params` 部分更新。

新建会话在「创作条件」阶段连续收集类型、视角和受众，再用协议 v6 的 `novel-basics` 卡片合并确认。可单独重选类型、视角或受众，也可重填补充说明。类型变化时刷新受众候选。最近完成的草稿保存在会话阶段结果，三项业务字段与 `confirm_basics` 的确认结果同事务入库。核心冲突单独展示、修改与确认。创建流程在生成大纲前读取库内已保存的条件。

## 新建小说卡片工作台（2026-11-09）

新建/恢复创作页 `CreationFlow` 使用阶段导航与卡片时间流，问题、已提交答案、成果、通知、工具及子 Agent 执行均由卡片展示；调用详情可展开，运行/等待输入/完成/失败/中断状态按真实事件更新。专属组件、文案与样式位于 `apps/client/src/components/creation/`，`hooks/session-timeline.ts` 管理有序历史，共享 `useAgentSession` 保留其他会话页原 flow 契约；当前页面保留交互历史，恢复流程复用业务缓存而不完整重放旧会话。shared `activity.ts` 定义快照，stdio 协议 v3 新增 activity 与 request.activityId；agent `agents/activity.ts` 经 SDK 工具生命周期回调和 `ui/activity-scope.ts` ALS 关联工具内部提问，ProtocolChannel 转发、FakeChannel 记录、CLI 保留原输出。世界观/角色/大纲/角色补全及受众分析/冲突整理已接通。完整结构与验证见根 ARCHITECTURE.md / PROGRESS.md。

## 章节规划卡片工作台（2026-11-11）

`ChapterPlanFlow` 采用与新建小说一致的双栏卡片工作台：左栏展示本幕梗概、关键情节点与会话定位导航，右栏保存当前页面问答历史、完整章节方案和真实 Agent/工具活动；960px 以下资料默认折叠、导航横排。`creation/SessionTimeline.tsx` 与 `hooks/use-timeline-scroll.ts` 由两页共用，前者保持活动原位更新和输入关联，后者保障历史阅读不强制跟随、提供回到最新入口。章节专属样式位于 `components/chapter-planning/`；App 复用已有详情传幕资料，确认/入库/恢复/完成契约不变。单幕任务不套用新建小说阶段条。设计与验收见根 ARCHITECTURE.md / PROGRESS.md。

## 正文生成章内过程卡（2026-11-11）

正文生成保留章内入口，`components/chapter-writing/` 负责过程卡、会话模型与进度归并、专属样式。卡片在章资料前方呈现准备/生成/三项校验/修订/保存及完成/失败，轮次与耗时来自本次会话，审校报告按轮保留，保存事件不提前视为完成；run_finished 后才显示已保存，完成后过程默认收起、可展开记录。PreviewPane 的稳定订阅以目标章隔离会话，启动拒绝与异常退出可重试、旧进程退出不误伤新任务。重生成仍先覆盖确认，旧正文保留，失败重试再次确认。当前页面会话历史不跨任务持久化；Agent/protocol/模型与入库规则保持。架构与验证见根状态文档。

## 正文状态（2026-11-30）

已有正文的章卡提供「正文状态」下拉框，可手动切换草稿、定稿和已发布，选择成功后即时保存。状态按正文 ID 存入 `document_statuses`，没有记录时显示草稿。成功重生成替换正文 ID，新稿显示草稿。编辑状态保留正文文件和生成时间。

## 正文联合审校与段落修订（2026-11-26）

每份当前稿一次联合审校，独立返回内容约束、文风和章内自洽。报告的段号和原文短引由程序核对；写作模型最多两次返回定点补丁，编排层仅修改获准位置并复核整章。疑有新硬错时回退到修前稿，保底时保存最后已接纳稿与其报告。文风合格线继续取小说级 > 系统级 > 默认 80，措辞、节奏和描写以宽松档位评分。协议 v4 的章内过程卡标出稿号、退回和保存结果；协议 v5 给 `polish-result` 加 `runId`（结果据此绑定到发起它的表单，迟到的旧请求不覆盖另一份表单）。职责与验证见两级 ARCHITECTURE.md / PROGRESS.md。

## 书库、结构与预览界面（2026-11-13）

浏览页以 `App` 的 `browse-app` 根类承接两栏面板（结构树 + 预览），专属样式位于 `apps/client/src/components/library/library-workspace.css`；小说切换收进顶栏左上角——`NovelSwitcher.tsx` 纯切换下拉（常显当前小说名 /「选择小说」占位、当前项高亮 + 勾选、↑↓/Enter/Esc 键盘可达、空/加载/错误态面板内呈现），相邻 `NovelActions.tsx` 是**选中小说后才出现**的管理操作组（重命名 / 置顶 / 收藏 / 写作偏好 / 删除——图标按钮，标题与 aria-label 带书名，置顶与收藏以 `aria-pressed` 表达开关态，删除以分隔线区隔；重命名经 `RenameNovelDialog.tsx` 弹窗提交，Enter 提交 / Esc 取消 / trim 非空校验；写作偏好与删除沿用 `WritingPrefsDialog` 与 `DeleteNovelDialog` 强确认）。全部小说的统一管理在独立整页 `library/LibraryPage.tsx`（顶栏右上「书库」入口：返回按钮 / 计数 / 刷新 / 列表，行点击即选中，**选中行下方展开同一组操作**，空/加载/错误态页面内呈现，Esc 或返回回浏览页；与浏览页共用同一选中态）。**行内右键与「⋯」菜单已退役**（原 `LibraryManager` 弹层与 `NovelListPanel` 已移除）。选中小说记入 `userData/ui-state.json`（`electron/ui-state.ts`，明文 JSON 与 settings.json 分离，`lastNovelId` 单字段 + 归一/读/写纯函数 + `ui-state:get` / `ui-state:set-last-novel` IPC）——启动时先读书库列表与该记录，命中列表才自动选中，记录指向已删除小说则清空；每次切换写回，诊断钩子 `NOVEL_CLIENT_SELECT` 优先。顶栏以小说名替换应用名（OS 标题栏保留 novel-agent）。结构按资料类型分组并保留折叠/新增/刷新入口。`ReadOnlyProfiles.tsx` 负责浏览专用世界背景/禁忌与角色身份/内核/经历/创作方向分区，角色固定基准与迁移维护语义保持；共享 `ViewCard` 仍服务创作确认视图。正文通过主预览区完整滚动阅读，窄窗口自适应。视觉与交互约定见根 `DESIGN.md`，数据接口和 Agent 协议不受此展示优化影响。

## 设置页 Token 用量（2026-11-30）

「设置 → Token 用量」展示今日全模型统计、可切年的年度每日总 Token 热力图及近七日按模型名汇总的环形图。CLI/headless 统一启动 SDK 用量中间件，在每次实际响应返回时按设备本地日期写入 v27 的 SQLite 全局账本。缺失值与真实 0 分开保存，今日命中率按已知缓存读数的输入 Token 加权。Electron 通过 `query token-usage [year]` 及 shared 契约读取，ECharts 按需加载。[架构与读写边界](ARCHITECTURE.md#设置页-token-用量2026-11-30)

## 技术栈

- 运行时：Bun 1.4（`bun.lock` 锁定依赖，`bun install` 安装）
- 仓库结构：Bun workspaces monorepo（根 `package.json` 编排 `apps/*` 与 `packages/*`，共享编译选项收敛于 `tsconfig.base.json`）
- 语言：TypeScript 6（`tsconfig.json` 开启 `strict`、`noUncheckedIndexedAccess`、`noImplicitOverride` 等严格选项）
- LLM 接入：Vercel AI SDK 7（`ai`）+ 官方 `@ai-sdk/openai` / `@ai-sdk/deepseek` / `@ai-sdk/anthropic`（Agent 会话 / 写作 / 校审三族模型各按 AGENT_MODEL_PROVIDER / WRITING_MODEL_PROVIDER / REVIEW_MODEL_PROVIDER 所选接口类型调用对应官方 provider——校审模型用于章节正文联合审校：REVIEW_MODEL_* 三项齐全用独立校审模型，任一未配置整体回落 Agent 会话模型），工具参数 schema 用 zod 4。message 一律为 SDK 原生 `ModelMessage`（落库经 `modelMessageSchema` 校验），厂商 wire format 由官方包内部转换，仓内零手写 HTTP、零自定义 `LanguageModel` 实现；生成只用 `generateText` / `generateObject`（无 `streamText`）。仅 `runReactAgent` 累积多轮对话，其余调用（受众、冲突、写作、修订补丁、审校、润色）均为单次无状态请求。唯一 provider 相关业务代码是硬编码的 `providerOptions.anthropic.cacheControl`（其他 provider 忽略）
- 数据库：SQLite（Bun 内置 `bun:sqlite`，库文件 `data/novel.db`，路径可用 `NOVEL_DB_PATH` 覆盖；打包客户端固定注入 Electron userData 标准数据目录 `userData/novel.db`——安装目录不可写，开发态保持仓库路径）
- 静态检查：ESLint 10 + typescript-eslint 8（`eslint.config.js` 扁平配置）
- 测试：Bun 内置测试运行器（`bun:test`，测试文件命名为 `*.test.ts`）

## 常用命令

| 用途 | 命令 |
| --- | --- |
| 安装依赖 | `bun install` |
| 运行入口 | `bun run dev` |
| 恢复主流程 | `bun run dev resume <runId>` |
| 查询未完成流程 | `bun run apps/agent/src/query.ts list-runs [novelId]` |
| 协议模式运行 | `bun run headless` |
| 编译 agent 二进制 | `bun run build:agent` |
| Electron 客户端 | `bun run dev:client` |
| 打包分发（当前平台安装包） | `bun run dist` |
| 打包分发（unpacked 目录，调试用） | `bun run dist:dir` |
| 类型检查 | `bun run typecheck` |
| Lint 检查 | `bun run lint` |
| 单元测试 | `bun run test` |

## 目录结构与模块划分

项目为 Bun workspaces monorepo，两个工作区按职责分层（Electron 客户端 `apps/client` 建设中）：

- `apps/agent/`：`@novel/agent`——小说创作 CLI 应用（原 `src/` 整体迁入，内部分层与依赖边界不变）
  - `src/index.ts`：CLI 应用入口（Key 检查、触发主工作流，不承载业务逻辑）
  - `src/headless.ts`：协议模式入口——stdio JSON 行协议（hello 握手、消息分发、EOF/SIGTERM 收尾），由 Electron 等宿主进程 spawn；argv 选会话模式（无参 = 新建小说全流程，`plan-chapters <novelId> <actNodeId>` = 单幕章节规划，`regen-outline <novelId>` = 大纲重新生成新版本入库，`polish-character <novelId> [characterId] <formJson>` = 角色 AI 润色——结果经 polish-result 协议消息回传，`write-chapter <novelId> <chapterNodeId>` = 章节正文生成——写作模型生成 → 联合审校 + 修订循环（最多 3 稿，进度经 write-progress 消息实时回传）→ 落文件 + 元数据入库并绑定 document_id；校验优先独立校审模型（REVIEW_MODEL_* 三项齐全时启用，未配齐回落 Agent 会话模型——故本会话始终需要 AGENT_MODEL_API_KEY））
  - `src/query.ts`：库查询与管理入口——一次性 CLI（查询：`list` 列小说 / `get <novelId>` 取世界观+角色+大纲节点+章节正文+伏笔+地点+参考文风资料——大纲读 outlines 表当前版本节点、正文读 documents 表并在查询时读文件拼 content、伏笔读 foreshadows 表全量行按入库顺序（章卡按 appearChapterId / recoverChapterIds 取用）、地点读 locations 表全量行按入库顺序（结构树地点组取用）、文风读 style_references 表全量行按入库顺序（结构树文风组与正文生成注入取用）；管理：`rename` / `pin` / `unpin` / `favorite` / `unfavorite` / `delete` / `set-writing-prefs` 写作偏好小说级覆盖（篇幅 min/max + 文风合格线三项全量替换，null=清空回落系统设置）/ `add-character` 新增角色 / `update-character`（已退役，显式拒绝：基准卡不可直接编辑）/ `update-foreshadow` 编辑伏笔 / `add-migration` / `update-migration` / `confirm-migration` / `cancel-migration` 角色迁移 CRUD（旧值由服务端派生）——完整卡 JSON 入参转 patch（可选空=清空、回收章随编辑覆盖或清空、回收幕不受编辑影响）/ `add-style` / `update-style` / `delete-style` 参考文风管理），stdout 单行 JSON（契约见 shared query.ts），即起即退
  - `src/cli/prompt.ts`：终端输入原语（TTY/管道双模式，EOF 优雅中止，并发读取串行化）
  - `src/ui/`：交互通道层——`channel.ts` UiChannel 接口 + `aborted.ts` 中止异常 + `cli-channel.ts` 终端实现（含角色卡/大纲等视图渲染）+ `protocol-channel.ts` stdio JSON 协议实现 + `fake-channel.ts` 测试替身；业务层交互与输出的唯一出口（ESLint 边界规则强制）
  - `src/providers/`：LLM 接入层（`model-factory.ts`：`createProviderModel` 按所选 provider 调用对应官方 SDK——OpenAI 显式 `chat(model)` 走 Chat Completions、DeepSeek 官方包（结构化输出自动注入 JSON 指令与 schema）、Claude 走 Messages 协议，Base URL 留空按 provider 取官方默认地址；`agent-model.ts`：`resolveAgentModelConfig` 解析 `AGENT_MODEL_PROVIDER`（openai / deepseek / claude，缺省按有效地址迁移、地址留空沿用 DeepSeek 官方默认）/ `AGENT_MODEL_API_KEY` / `AGENT_MODEL_NAME`（留空仅 DeepSeek 默认 `deepseek-flash`）/ `AGENT_MODEL_BASE_URL`（trim，空白视为未配置），兼容旧 `DEEPSEEK_API_KEY` / `DEEPSEEK_MODEL_NAME`；`describeAgentModelConfigError` 供入口启动检查报非法 provider / 缺模型名；`createAgentModel` 创建实例，导出的 `model` 供 ReAct、归一化、润色与校审回落共用；`writing-model.ts`：写作模型惰性工厂 `getWritingModel(): LanguageModelV4`，`resolveWritingModelConfig` 解析 `WRITING_MODEL_PROVIDER`（缺省按有效地址迁移、独立写作默认 openai）+ 模型名 / Key / Base URL 三项（齐才启用独立模型，任一未配置回落同一 Agent model 实例；非法 provider 抛可读错误）；`review-model.ts`：校审模型惰性工厂 `getReviewModel(): LanguageModelV4`（章节正文联合审校专用，writeChapter 的缺省校审模型），`resolveReviewModelConfig` 解析 `REVIEW_MODEL_PROVIDER`（缺省按有效地址迁移、独立校审默认 openai）+ 模型名 / Key / Base URL 三项（齐才启用独立模型，任一未配置回落同一 Agent model 实例；非法 provider 抛可读错误）；`writing-prefs.ts`：系统级写作偏好读取 `resolveSystemWritingPrefs`——`NOVEL_CHAPTER_LENGTH_MIN/MAX` + `NOVEL_STYLE_PASS_SCORE` 环境变量（客户端 childEnv 注入），非法值静默归 null、与小说级共同交 shared 解析纯函数按「小说级 > 系统级 > 内置默认」取生效值）
  - `src/agents/react.ts`：通用 ReAct Agent 运行器（终态工具模式 + 未完成自动续跑），是**唯一累积 `ModelMessage[]` 对话历史**的执行器：每个 SDK step 结束把已发送消息写入所属 `react-loop` 子实例（`workflow_instances.messages`），写入失败即用自持 AbortController 打断本次请求（SDK 的 `notify` 会吞掉回调异常）；工具内抛「用户中止」时同样立即打断，避免 SDK 把它包装成 tool-error 交回模型重试；配套 `workflow-context.ts`（阶段执行原语 `runStage` / `runStageTx` / `runChild` / `runReactLoop` 与当前节点 ALS）、`workflow-runner.ts`（根调度与错误分类）、`cancellation.ts`（统一取消信号）
  - `src/tools/`：提供给 LLM 使用的通用工具（`ask-user.ts` 工厂函数，按 Agent 标签生成），经 `tools/index.ts` 汇总导出；workflow 私有终态工具在对应 agent 文件内定义
  - `src/state/`：小说创作状态与持久化（`NovelStateStore` 接口 + 内存实现 + UUIDv7 生成；`db.ts` 建库建表（novels / characters / character_versions / worldviews / outlines / documents / locations / foreshadows / style_references，外键关联），`novel-store.ts`/`character-store.ts`/`worldview-store.ts`/`outline-store.ts`/`document-store.ts`/`location-store.ts`/`foreshadow-store.ts`/`style-reference-store.ts`/`migration-store.ts` 按 UUIDv7 创作 ID 落 SQLite——novel-store 含 genre / narrativePov / audience / coreConflict 创作条件（受众与冲突存 JSON，读写过共享 schema，15→16 保数据迁移、旧值 NULL；叙事视角 20→21 保数据迁移、旧值 NULL=未采集）与写作偏好小说级覆盖三列 chapter_length_min / chapter_length_max / style_pass_score（19→20 保数据迁移、旧值 NULL=跟随系统设置，updateWritingPrefs 全量替换 + 成对校验）；outline-store 含 saveChapters 幕下批量建章与 setChapterCharacters 登场角色绑定批量回填（character_ids JSON 文本列仅章节点携带，16→17 保数据迁移、旧行 NULL=未绑定）；character-store 为固定基准（只 add/get/list，`updateCharacter` 已移除——基准不可覆盖；character_versions 运行期不再写入、仅供 18→19 升级导入与追溯），migration-store 为角色迁移存取与链校验（add/update/confirm/cancel + 服务端旧值派生 + 章节与区间校验 + 同字段重叠/开放区间/后续依赖守卫 + 修订快照与角色内原子 sequence），18→19 建 character_migrations / character_migration_versions 两表并恢复基准、导入草案，document-store 的 saveChapterDocument 单事务「插正文 + 章节点绑 document_id + 状态 completed」，style-reference-store 的参考文风 CRUD（名字+内容+启用开关，内容直接进库不落文件））
  - `src/output/`：产物落盘原语（`OUTPUT_DIR` 输出根常量 = `NOVEL_OUTPUT_DIR ?? "output"`；`document-writer.ts` 章节正文写/读/删 + `resolveArtifactPath` file_path 绝对/相对兼容解析；`outline-writer.ts` 仅剩 `outlineFilePath`——历史大纲 JSON 残留的清理路径，大纲产物已退役、theme 改存 novels 行）
  - `src/workflows/`：工作流编排（`create-novel.ts` 新建小说主流程——大纲确认入库后对新增角色清单兜底 diff 并自动创建、伏笔清单确定性挂幕入库 + `plan-act-chapters.ts` 单幕章节规划会话（世界观前置校验；本幕未绑伏笔随规划上下文回传 LLM；确认入库后对逐章登场清单派生的新角色兜底 diff 并自动创建，随后各章登场名单名字→ID 单事务回填绑定到章节点 character_ids（`agents/chapter-agent/chapter-cast-intake.ts` bindChapterCasts——置于建卡之后，绑定前全部角色已入库），新伏笔带登场章入库、既有未绑伏笔绑定登场章，同大纲收尾动作）+ `regen-outline.ts` 大纲重新生成会话（版本切换入库，新增角色与伏笔自动入库同新建流程——伏笔挂接新版幕节点）+ `agents/character-polish-agent/index.ts` 角色 AI 润色（表单值+世界观单轮全字段润色，无确认门）+ `agents/chapter-writing-agent/index.ts` 章节正文生成会话（叙事视角随【小说】块注入并要求全程保持——人称与信息范围不漂移；库内组上下文——登场角色按章节点 character_ids 绑定收窄注入本章阵容（`agents/chapter-writing-agent/chapter-context.ts`：基准卡 + 已结束迁移组成本章角色参考、进行中/结束章的变化作为独立计划块，未绑定旧章回退全库注入并 notify）+ 前后章按全书章序（可跨幕）衔接（上一章正文在 8000 字符预算内整条注入、超出/缺失回退概述，下一章只取概述）+ 本章绑定伏笔注入（`agents/chapter-writing-agent/foreshadow-context.ts` 纯函数：登场卡片 / 回收卡片+登场章上下文——正文优先、概述兜底、8000 字符预算护栏，无绑定零注入零通知）+ 启用参考文风注入（style-reference-store 过滤 enabled，非空注入【参考文风】段+模仿要求+notify 名单，无启用零改动）→ 写作偏好生效值解析（`providers/writing-prefs.ts` 环境变量读系统级 + shared resolveChapterLength / resolveStylePassScore——小说级 > 系统级 > 内置默认 2000~3000 / 80，篇幅条进 prompt、合格线贯穿评分 prompt 与通过判定，小说级覆盖生效时 notify 通报）→ 写作模型生成 → **校验-修订循环**（chapter-review.ts 联合审校与宽松文风评分，chapter-patch.ts 建段落索引及验证补丁，index.ts 控制两次局部尝试、整章复核与回退；headless 透传审校报告和最终稿号）→ 入库绑定——该章已有正文时为**重新生成**：流程完全一致，落库走覆盖替换（document-store replaceChapterDocument 单事务删旧行插新行，事务提交后清理旧正文文件；任一环节失败旧正文零影响））+ `agents/chapter-writing-agent/chapter-context.ts` 章节上下文纯函数模块（buildCharacterStateContext 角色状态与迁移阶段——阶段相对目标章计算、基准卡+已结束迁移组成参考、进行中/结束章变化进独立计划块、创作指导字段声明；buildNeighborChapterContext 全书章序前后章与上一章正文预算回退）+ `agents/chapter-writing-agent/chapter-review.ts` 每稿一次联合审校、原文证据核对与文风阈值判定 + `agents/chapter-writing-agent/chapter-patch.ts` 无损段落索引与补丁应用 + `foreshadow-intake.ts` 确定性伏笔入库模块（resolveCharacterIds 角色名→ID trim 全等解析、plantOutlineForeshadows / plantChapterForeshadows 大纲/章节两路径创建与绑定——幕名/章名/角色名/绑定序号未匹配逐条跳过并 notify 警告，不阻塞其余条目）+ `location-intake.ts` 确定性地点入库模块（filterNewLocations 兜底 diff：trim 全等剔除库内已有名/清单内去重/空名剔除；plantNewLocations 逐条 addLocation（名字+一句话定位）并 notify——三编排确认后、角色自动入库之前调用，空清单整块跳过）+ `agents/chapter-agent/chapter-cast-intake.ts` 确定性登场角色绑定回填模块（bindChapterCasts：规划逐章登场清单与 saveChapters 节点按序 index 对齐，resolveCharacterIds 名字→ID 后 setChapterCharacters 单事务回填 character_ids，未匹配逐章剔除并警告、解析后为空的章保持 null 未绑定）+ `agents/` 按一个 Agent 一个目录组织（入口 `index.ts`、专属辅助模块与测试同目录，外部按目录导入；章节规划为 chapter-agent，正文生成及上下文/审校为 chapter-writing-agent，角色表单润色为 character-polish-agent；公共伏笔/地点入库与跨流程编排保留 workflows 顶层）；worldview / character / outline / chapter 四个 subAgent（大纲与章节 Agent 均含 `list_characters` 角色库查询工具与 `list_locations` 地点库查询工具；save_outline 结构化入参附新增角色、伏笔与地点清单，save_chapters 附逐章登场角色清单（chapters[].characters——库内与新角色全列、全员必填 role，顶层新增角色清单已取消——确认视图由 execute 内派生）+ 新伏笔与地点清单及既有伏笔绑定指令，随确认门连带确认；章节概述尽量点名出场角色、体现伏笔表面行为；叙事视角随创作条件进大纲 Agent 上下文与章节 Agent prompt——限知视角不得概述视角外信息、多视角轮换注明本章视角人物）+ `agents/auto-character-agent/index.ts` 角色自动创建 Agent（ReAct + save_character 终态工具逐卡入库，isDone 按清单数量判定，增可选 `extraContext` 附加上下文，导出 `autoCreateCharacters` / `filterNewCharacters` / `collectChapterCharacters`——逐章登场清单→幕级并集纯函数，确认视图派生与编排层建卡共用）；本模块已建立模块级状态文档 `apps/agent/src/workflows/ARCHITECTURE.md` 与 `PROGRESS.md`）
  - `packages/shared/`：`@novel/shared`——双端共享的纯 zod 层：领域 schema（novel（novelCreationParamsSchema：类型/叙事视角/受众/核心冲突可空创作条件）/ worldview / character / character-migration（characterMigrationSchema 迁移记录 + newCharacterMigrationSchema / characterMigrationPatchSchema / characterMigrationEntrySchema 与受控字段路径枚举、字段读写与校验纯函数）/ outline-order（buildChapterOrder 全书章序纯函数，agent 与客户端共用）/ location（含 newLocationSchema 新增地点清单项——名字+一句话定位）/ foreshadow（含 newForeshadowSchema 未创建伏笔基型 + outlineNewForeshadowSchema / chapterNewForeshadowSchema 大纲/章节两变体——埋设幕名+回收幕名清单 / 登场章名+回收规划，及 foreshadowBindingSchema 既有伏笔绑定指令——回传清单序号+章名，登场与回收绑定共用）/ style-reference（styleReferenceSchema 参考文风——名字+内容+启用开关）/ review（reviewReportSchema 章节正文校验报告——content/consistency 问题列表（类别含 character 角色变化 + 描述 + 建议）、styleReviewSchema 文风段（skipped 或 score+评语+建议）、轮次与通过标记）/ writing-prefs（写作偏好——内置默认 2000~3000 字 / 80 分 + 边界 schema + novelWritingPrefsSchema 全量提交契约（篇幅成对校验）+ resolveChapterLength / resolveStylePassScore「小说级 > 系统级 > 内置默认」解析纯函数，篇幅 min/max 整体覆盖、半设乱序防御性跳过）/ conflict / outline（含 newCharacterSchema 新增角色清单项——名字+一句话定位）/ chapter-plan（chapters[] 含逐章登场角色清单——名字+role、每章至少 1 人、章内名不重复）/ audience / outline-node（outlineNodeSchema 含 characterIds 登场角色 ID 绑定——仅章节点、null=未绑定），原 `src/schemas/` 迁出）+ 展示视图 schema（views.ts，大纲与章节规划确认视图含可选 newCharacters / newForeshadows 清单与 foreshadowBindings 绑定指令）+ stdio JSON 协议消息 schema（protocol.ts，含 `AgentStartOptions` 会话启动参数类型与 `write-progress` 正文生成流程进度消息——chapterNodeId/round/totalRounds/phase + 可选 report）+ 库查询结果契约（query.ts，novelDetail.novel 含 genre / narrativePov / audience / coreConflict 与写作偏好三字段 chapterLengthMin / chapterLengthMax / stylePassScore（旧载荷缺省 null），大纲节点条目（outlineNodeEntrySchema）含 characterIds 登场角色绑定（仅章节点、旧数据 null），novelDetail 含 foreshadows 伏笔条目——`foreshadowSchema.extend({ id, actNodeId, recoverActNodeId })`——与 locations 地点条目——`locationEntrySchema`——与 styleReferences 文风条目——`styleReferenceEntrySchema`）+ agent 二进制目标映射（agent-bin.ts——platform-arch → bun --target 目录名与文件名（Windows 带 .exe），根 scripts/build-agent.ts 编译与客户端 agent-bin.ts spawn 解析共用）；agent 与客户端共同引用，零运行时依赖
- `apps/client/`：`@novel/client`——Electron 桌面客户端（electron-vite 三段式 + React，两栏浏览（顶栏切换/管理）+ 整页会话创作 / 章节规划 / 大纲重生成）
  - `electron/main.ts`：主进程——窗口管理（macOS 保留原生 appMenu / editMenu / windowMenu 以支持标准编辑快捷键，其他平台隐藏菜单栏；可编辑输入按 editFlags 提供原生右键编辑菜单并绑定所属窗口 / frame）+ `agent-process.ts` 中的 AgentProcess（入口注入 spawn——命令经 `electron/agent-bin.ts` 双态解析：开发态 `bun run apps/agent/src/headless.ts`（cwd 仓库根），打包态直接执行 extraResources 内编译二进制（`bun run build:agent` 产物，内嵌 Bun runtime 与 bun:sqlite，目标机无需安装 Bun；平台映射与文件名共用 shared `agent-bin.ts`，未映射平台 / 二进制缺失给可读错误）——`AgentStartOptions` 映射 argv 选会话模式（create / resume / plan-chapters / regen-outline / polish-character 含表单载荷 / write-chapter 章节正文生成）、协议消息 zod 复验后 IPC 转发、hello 协议版本校验、退出回收）+ library 查询 / 管理 IPC（spawn 查询 CLI——同款双态解析，shared schema 复验、超时兜底）+ 模型设置 IPC（settings:get/save——`electron/settings.ts` 读写 userData/settings.json 明文 JSON（外观主题 theme + 三族模型字段（agentModel / writingModel / reviewModel——校审用于章节正文联合审校，未配齐回落 Agent 模型） + writing 写作偏好系统级默认组（三字段可空，非法值归 null）+ outputDir 产物输出目录（空=未设置）），childEnv() 经 resolveModelEnv 三级优先级「设置 > .env > 继承环境变量」注入子进程模型变量（`AGENT_MODEL_*` / `WRITING_MODEL_*` / `REVIEW_MODEL_*` 十二字段）、经 resolveWritingEnv 同款三级优先级注入 NOVEL_CHAPTER_LENGTH_MIN/MAX + NOVEL_STYLE_PASS_SCORE，Agent 经通用环境变量读取；数据路径双态注入——打包态（app.isPackaged）NOVEL_DB_PATH 固定 `userData/novel.db` 并跳过仓库 .env 读取、NOVEL_OUTPUT_DIR 经 resolveOutputDir 三级优先级（设置 outputDir > .env > 继承环境变量 > 默认 `userData/output`），开发态保持仓库 `data/` 与 `output/`）+ `dialog:pick-output-dir` 目录选择 IPC（dialog.showOpenDialog + 可写性探针——写删临时文件验证，不可写返回错误不采纳；settings:get 回传 defaultOutputDir 供弹窗展示默认值）+ library:setWritingPrefs 写作偏好小说级覆盖 IPC+ 主题接线（settings.theme → applyTheme() → `nativeTheme.themeSource`，启动与 settings:save 后各一次、主题保存即生效；窗口 `backgroundColor` 随 `nativeTheme.shouldUseDarkColors`、`updated` 监听同步底色防白闪）；WSL2 需禁 GPU/sandbox；`NOVEL_CLIENT_AUTOSTART` / `NOVEL_CLIENT_SELECT` / `NOVEL_CLIENT_SETTINGS` / `NOVEL_CLIENT_SCREENSHOT` / `NOVEL_CLIENT_THEME` 为诊断钩子（自动开创作页 / 自动选中预览 / 自动打开设置页 / 无头截图 / 强制覆盖外观主题——无头双主题截图）
  - `electron/preload.ts`：contextBridge 暴露最小 API（start（携带会话参数）/ stop / respond / onMessage / onExit / listNovels / getNovelDetail / renameNovel / setNovelPinned / setNovelFavorite / setWritingPrefs / deleteNovel / getSettings / saveSettings / pickOutputDirectory 产物目录选择（主进程探针验证）/ 诊断钩子读取）
  - `src/`：renderer（React）——App 页面级切换：两栏浏览主页（顶栏左上角小说切换器 `components/library/NovelSwitcher` 纯切换下拉——常显当前小说名 /「选择小说」占位、当前项高亮 + 勾选、↑↓/Enter/Esc 键盘可达、空/加载/错误态面板内呈现；**选中后紧随 `components/library/NovelActions` 管理操作组**——重命名（RenameNovelDialog 弹窗）/ 置顶 / 收藏 / 写作偏好（WritingPrefsDialog 弹窗——加载小说现值、三项编辑、留空=跟随系统设置，经 set-writing-prefs 直写库刷新详情）/ 删除（DeleteNovelDialog 输入小说名强确认），未选中时不出现；小说选择与界面状态经 `getUiState` / `setLastNovelId`（`electron/ui-state.ts` → userData/ui-state.json）在启动时恢复上次选中、每次切换写回；书上右键与「⋯」菜单已退役；另经顶栏「书库」入口进入独立书库管理整页 `components/library/LibraryPage`——全部小说列表、选中行下方展开同款操作组、与浏览页共用选中态；顶栏以小说名替换应用名——OS 标题栏保留 novel-agent；工作区为世界观·地点·角色·伏笔·大纲·文风结构树——地点组在世界观与角色之间（「地点」按入库顺序平铺，组头可收起，空组「（暂无地点）」占位，点击叶子右栏只读卡——名字+定位+已设定可选字段，不展示 id，编辑为后续需求）；伏笔组在角色与大纲之间（「伏笔」按埋设幕两级树：幕顺序对齐大纲树、未绑幕与归档旧幕伏笔归「未绑幕」组；组头与幕分组均可收起，点击伏笔叶右栏预览并可编辑）；文风组在大纲之后（「文风」按入库顺序平铺，组头可收起且带「＋」新建入口、空组「（暂无文风）」占位、停用条目叶子带「（已停用）」后缀，点击叶子右栏预览并可编辑）——大纲读 outlines 表节点，部/幕节点可展开收起（默认全展开），「大纲」组头切换钮可整组收起/展开（默认展开），组头刷新按钮经 OutlineRegenDialog 警示弹框进入重生成，点击节点右栏按节点展示，幕卡对未规划幕显示「规划本幕章节」入口；右栏预览）↔ 独立创作页（CreationFlow 问答流，整页呈现、头部返回书库）↔ 独立章节规划页（ChapterPlanFlow：本幕资料/会话导航 + 卡片时间流）↔ 独立大纲重生成页（OutlineRegenFlow：幕数/部数表单 + 大纲确认门，完成后旧节点 ID 随版本降级失效故重置选中）↔ 独立设置页（SettingsPage：左导航分类 + 右设置项，纯客户端无 agent 会话，返回后浏览页状态保持）——三会话页共用 hooks/use-agent-session 会话泵 + 正文生成内联会话（PreviewPane 收口 write-chapter：目标章 id 记录生成态，write-progress 消息驱动章卡过程卡（真实状态/轮次/耗时 + 五步流程 + 分项结果与各轮审校记录，完成默认收起），run_finished 后刷新详情、卸载即 agent:stop，对齐角色润色订阅模式）+ components/library/（NovelSwitcher 纯切换下拉 / NovelActions 选中后操作组 / RenameNovelDialog 重命名弹窗 / LibraryPage 书库管理整页 / ReadOnlyProfiles 只读分区 / library-workspace.css 专属样式）/ StructureTreePanel / PreviewPane / OutlineNodeCard 大纲节点卡（幕卡含规划入口：已规划隐藏 / 旧数据禁用；章卡无正文时「生成本章正文」入口（生成中禁用+显示进度区块）、有正文时正文卡展示约 N 字全文（若登场角色存在影响本章的已确认迁移（起始章序 ≤ 本章且确认时间晚于本章正文生成），正文卡顶部给「登场角色的迁移计划已更新（名字 字段 第 N 条）——建议重新生成」提示，不做自动重写；起始章更晚的迁移不会让早期章节显示过时）+ 「重新生成」入口（ChapterRegenDialog 弹框确认覆盖后发起同一 write-chapter 会话，生成中一并禁用；进度区块与正文卡并存）（content 查询时读文件，缺失 null 占位；落盘路径与 ID 等库内元数据不进 UI——客户端所有页面只展示内容不展示 ID）、绑定登场角色时「登场人物」区块展示（characterIds 经详情 characters 解析名字、未匹配兜底原 ID，未绑定旧章不渲染）、另有伏笔时「伏笔」区块展示本章涉及的伏笔——登场/回收两组过滤（同一伏笔双徽标各一条）+ 服务角色名解析（`[登场/回收] 表面行为 ⇢ 隐藏真相（注意度 N，服务：…）`，无则不渲染）） / CharacterEditForm 新增角色表单（13 字段、7 必填校验、AI 润色回填可重复触发、提交入库 version=1、取消零副作用；无编辑模式——基准卡只读）/ CharacterMigrationPanel 角色迁移清单与表单（基准卡下方的「角色迁移」区块：逐条展示序号/状态/修订版/字段/原值→目标值/章节区间/诱因/过渡描述，新增·编辑·确认生效·取消·复制为新草案（归档旧版方案重新绑定）；旧值只读由服务端派生、起止章下拉按当前大纲章列表、客户端预校验（新建目标值一律必填、编辑必填字段不可清空）与起止章顺序、服务端错误原样回显、成功刷新详情、取消零写入） / ForeshadowEditForm 伏笔编辑表单（全字段含登场章下拉单选、回收章多选——选项按全书章序过滤为登场章之后、登场未绑禁用并提示、切换登场章自动剔除失效已选、清空登场章联动清空回收章——与服务角色多选、注意度 1-10 与必填校验、提交经 update-foreshadow 直写库刷新详情、取消零副作用；伏笔节点右栏为分区详情卡（「表面行为 / 隐藏真相」并排双面板——内幕强调底+左色条 + 属性表——注意度/回收状态徽标/登场章/回收章/服务角色/埋线方式/创作目的 + 回收计划逐幕分组）+ 「编辑伏笔」入口，幕/章/角色 ID 解析名字未匹配兜底原 ID） / StyleEditForm 文风编辑新建共用表单（名字 + 内容 textarea（必填、软上限 20000 字符超限禁提交）+ 启用开关，编辑态附「删除」confirm；提交经 add-style / update-style 直写库、删除经 delete-style，成功刷新详情、取消零副作用；文风节点右栏为只读卡——名字+启用徽标+内容全文滚动阅读；新建成功自动选中新条目、删除成功重置选中） / DeleteNovelDialog 删除强确认 / OutlineRegenDialog 重生成警示弹框 / SettingsPage 设置页（头部设置入口进入的独立整页：左导航分类「模型设置 / 写作偏好 / 外观」（默认模型设置、会话内保持）+ 右内容区纵向铺开、右栏底部一次保存全部，返回按钮 / Esc 回浏览页——「模型设置」分类 = Agent 会话、写作与校审三组字段——各含**接口类型下拉框**（OpenAI / DeepSeek / Claude，回显 settings:get 回传的生效值——可来自 .env / 继承环境，切换只换 Base URL 与模型名提示而不改写已填值，未触碰时保存不写入该项以免固化推断值）+ API Key（password 输入）+ 模型名 + Base URL（写作 / 校审两组提示「三项需同时配置才启用，留空回落 Agent 模型」；校审组注明章节正文联合审校专用、保存后下一次生成正文时生效），明文存 userData、下一次会话生效；「写作偏好」分类 = 篇幅 min/max 与文风合格线三字段（留空=内置默认 2000~3000 / 80，客户端与服务端双层成对校验）+ 产物输出目录组——路径只读展示（placeholder 显默认目录）+「浏览…」（经 pickOutputDirectory 系统选择器 + 探针验证，不可写报错不采纳）+「恢复默认」，保存后下一次会话生效、更换目录后既有正文保留原位置仍可读；「外观」分类 = 主题三选——默认跟随系统，保存即生效）/ WritingPrefsDialog 小说写作偏好弹窗（顶栏与书库页选中操作组入口）/ StageBar 七阶段进度（类型 / 视角 / 受众 / 世界观 / 角色 / 冲突 / 大纲）/ ViewCard 只读视图（章节规划确认视图逐章渲染登场名单（登场：A、B）；大纲与章节规划确认视图渲染新增角色与伏笔及绑定清单——「✨ 本次大纲新增角色（确认后自动入库）」/「✨ 本次大纲伏笔（确认后自动入库）」/「✨ 本次规划新增角色（确认后自动入库——由逐章登场清单对角色库派生）」/「✨ 本次规划新增伏笔（确认后自动入库）」/「🔗 伏笔绑定（确认后生效）」/「✨ 本次大纲新增地点（确认后自动入库）」/「✨ 本次规划新增地点（确认后自动入库）」） / QuestionCard 五类提问输入；样式 styles.css 语义变量化（44 个语义 CSS 变量 = 颜色语义分组 + 圆角/阴影/控件高度/字号阶梯设计令牌 + prefers-color-scheme 暗色媒体查询——输入框 input/select/textarea 全软件一套规格（36px 高、统一圆角字号 + 软色焦点环，checkbox/radio 豁免）、按钮分标准 36px / 紧凑 30px 两档等高（.icon-btn 方形与相邻主按钮齐高）、同视觉层级同字号（页面标题 18 / 卡片标题 15 / 正文与控件 14 / 紧凑正文 13 / 辅助说明 12）、卡片卡壳（viewcard/question/character-form/设置组）圆角+浅阴影）——主题默认跟随系统，设置页「外观」三选，保存即生效；图标体系统一为 Lucide 矢量图标（lucide-react 依赖，styles.css `.ic`/`.ic-after`/`.ic-btn` 行内对齐与间距类、尺寸随字号 1em 缩放）——界面零 emoji，确认视图清单标题等共享文案以图标替代 emoji 前缀、文字不变（agent 侧 notify 与 CLI renderView 文案不受影响；正文文本内的排版箭头 →/⇢ 为标点保留）
- `docs/`：Agent 工作流指导文档（需求 / 提交 / 修 Bug 三份指引）；`docs/superpowers/specs/` 存放前期设计规格（如 monorepo 与 Electron 客户端设计，状态以文首标注为准）
- `scripts/`：根级构建脚本——`build-agent.ts` 经 `bun build --compile` 把 agent 两个 CLI 入口（headless / query）编译为全平台独立二进制（内嵌 Bun runtime 与 bun:sqlite，目标机零依赖），产物按 electron-builder 宏命名暂存 `apps/client/resources/bin/<os>-<arch>/`（gitignore），当前平台产物构建后自动冒烟（hello 握手 + query 读同一临时库）；`bun run build:agent` 入口
- `files/`：本地参考资料（`prompt.md` 原始工作流需求、`role.md` 角色属性设计参考），已 gitignore
- `.env.example`：环境变量样例（`.env` 已 gitignore，Bun 自动加载）
- `docker-compose.yaml`：本地辅助——sqlite-web 网页查看 `data/novel.db`（宿主 8081 端口，非应用运行时依赖）
- `eslint.config.js`、`tsconfig.base.json`：根统一静态检查与共享编译配置（各工作区 `tsconfig.json` 继承 base）
- `apps/client/electron-builder.yml`：安装包打包配置（产物 `apps/client/release/`，gitignore）——`bun run dist` 一条命令 = build:agent 编译二进制 → electron-vite build → electron-builder；agent 二进制经 extraResources 以 `${os}-${arch}` 宏按平台选暂存目录并**扁平**落安装包 `resources/bin/`（asar 内无法 exec，客户端 agent-bin.ts 按此 spawn）；win target 为 zip（NSIS 在 Linux 需 wine，正式安装包在 win/mac 机器构建）、mac 配置先行需 mac 机器；图标暂缺沿用 Electron 默认（用户确认）；GPU/sandbox 禁用开关已条件化为仅 WSL 检测命中（真实用户恢复正常渲染与沙箱）

依赖方向（apps/agent 内）：`workflows/ → agents/ + tools/ + ui/ + state/ + @novel/shared + output/ + cli/ + providers/`，下层不得反向依赖上层；`ui/`（交互通道层）依赖 `cli/`（终端原语）与 `@novel/shared`（视图类型），`cli/` 仅依赖 node 内置与 `ui/aborted`；`@novel/shared` 不依赖任何工作区（详见根目录 `ARCHITECTURE.md`）。

### 分层运行实例与恢复（2026-11-26）

设计见 [`docs/superpowers/specs/2026-11-26-workflow-recovery-design.md`](docs/superpowers/specs/2026-11-26-workflow-recovery-design.md)，计划与验收见 [`docs/superpowers/plans/2026-11-26-workflow-recovery.md`](docs/superpowers/plans/2026-11-26-workflow-recovery.md)。schema v26 起替代原 `workflow_runs` / `workflow_steps` / `agent_message_traces` 三表机制。

- `state/workflow-instance-store.ts`：`workflow_instances` 一次逻辑调用一行，父子按 `parent_id` 组织。根四类（create / plan-chapters / regen-outline / polish-character），子七类（worldview / character / outline / chapter-plan / auto-characters / refine-recoveries / react-loop）。`kind` 决定阶段枚举与合法子类型（`shared/workflow-instance.ts` 的 `WORKFLOW_STAGES` / `WORKFLOW_CHILD_KINDS`）；`status` 三态与 `reason` 两值由 DB CHECK 联合约束；`(parent_id, parent_stage, call_key)` 唯一保证同一调用位置只有一个子行；`UNIQUE(id, novel_id)` + 复合自引用外键禁止跨小说挂接。执行权只在根（`owner_pid` / `owner_token`），后代写入校验根 token；死进程可接管，活进程拒绝第二执行者。
- `agents/workflow-context.ts`：节点运行原语。`runStage(stage, input, action, commit?)` 命中已提交结果直接复用并回退阶段指针，未命中则记录阶段入口（换阶段重置 messages）、执行、写阶段产物；提供 `commit` 时副作用与阶段结果**同事务**原子提交（确定性入库与阶段推进一起成功或回滚）。`runChild` 按「父实例 + 父当前阶段 + 调用位置」查找或创建子实例：已 complete 返回交付值（`delivery` 键，模型调用为零），pending 递归执行，failure 抛错交显式重试。`acceptedResult` / `acceptResult` 是终态接纳凭据——终态工具确认成功即落库，断电恢复不必重新确认。
- `agents/workflow-runner.ts`：根调度器。查找/创建/领取同事务；未传 `resumeRunId` 时先按「kind + 小说 + 目标」接续未完成根，`reusePending: false` 关闭这一步（**单次请求型编排如角色润色必须传**——否则用户停止或失败后改了输入再点，会接上旧根并复用其已提交的阶段结果）；已完成根返回 `final` 交付值；失败根经 `retryRoot`（只翻失败节点、清 reason、递增 attempt、重置消息）后重新领取。收尾三态：正常完成标 complete；**用户主动取消保持 pending、reason 为空、释放锁**；故障由 `failChain` 标记异常节点与待定祖先并释放锁。`classifyFailure` 在模型调用边界识别 llm error（SDK API / 结构化输出错误），其余归 workflow error。
- `agents/cancellation.ts`：`SessionCancellation` 统一取消信号——CLI Ctrl+C/Ctrl+D、协议 stdin EOF、Electron stop / SIGTERM 走同一路径，经 AbortSignal 打断模型调用。主动停止不写 failure，避免恢复列表把用户取消误报成错误。
- `agents/react.ts`：`runReactAgent` 每个 SDK step 结束把已发送消息写入所属 `react-loop` 子实例；写入失败会记录并主动中止本次请求（SDK 的 `notify` 会吞掉回调异常，不主动中止会让模型在无断点的情况下继续推进）。循环的消息与接纳凭据都落在该循环行上：恢复时提示词未变则从最后完整 step 续跑，提示词变了（库内输入已变）换新上下文重跑；未交终态的循环行复位重跑。工具内的「用户中止」在回调里还原性质并打断请求，不交给模型当作普通失败重试。
- `workflows/resume-workflow.ts`：按根 runId 分发到四类编排，不接受调用方另指定目标；润色的种子表单存于 `validate_form` 阶段产物（`seedForm`），重连可重发结果。CLI `resume <runId>`、headless `resume <runId>`、shared `AgentStartOptions.mode=resume` 共用；`workflow-run` 协议消息供客户端保留恢复标识，`polish-result` 带 `runId` 供表单绑定本次结果。
- 书库恢复入口来自 query `pendingRuns`（`listPendingRoots`：`parent_id IS NULL AND status != 'complete'`），摘要含 `kind` / `targetId` / `stage` / `status` / `reason`。只列根，子节点不进入入口。`list-runs [novelId]` 同源。
- 升级策略（2026-11-26 已确认）：25→26 在同一 immediate 事务内建新表并删除三张旧表，**旧运行记录全部舍弃**、已提交业务数据（小说/角色/大纲/章节/伏笔绑定/正文文件）完整保留；旧 run ID 失效。v22 历史建表段保留仅为迁移链完整（低版本库先建旧表再由 25→26 删）。
- 正文生成（`write-chapter`）与其审校/补丁/落盘恢复仍是独立待办，见 [`apps/agent/src/workflows/agents/chapter-writing-agent/PROGRESS.md`](apps/agent/src/workflows/agents/chapter-writing-agent/PROGRESS.md)。

### 伏笔多幕回收规划（2026-10-16）

- 注意度继续沿用 **1 最容易发现、10 最难发现**，分数越高可安排越长回收跨度；历史值不改。大纲新增伏笔必填 `recoverActNames` 非空唯一数组，回收幕必须真实、同幕或之后；同幕回收章严格晚于登场章。
- 章节 Agent 注入完整当前大纲（按部/幕排序，包含幕梗概、情节点、已有章名与概述），优先完整处理本幕既有登场/回收任务。新伏笔必填 `recoveryPlan: [{ actName, chapterNames }]`：本幕与已有后幕选真实章，尚未规划后幕留空章列表；确认前校验覆盖、唯一引用及顺序。多幕回收在较早幕推进线索、最后计划幕揭露真相。
- SQLite 22→23 为伏笔增加 `recover_act_node_ids` JSON 数组与 `edit_revision`，旧单幕迁为单元素数组，兼容字段 `recoverActNodeId` 为首项。按幕独立查询尚未细化的回收任务；绑定合并全部幕章，不覆盖前幕。
- `workflows/foreshadow-plan.ts` 集中解析计划、计算幕序及判断缓存绑定可否安全恢复；普通编辑增加修订号，自动绑定不增加，其他幕自动追加可合并，用户显式修改继续优先。未确认重试刷新清单，确认产物连同序号映射持久化；恢复时发现原空章回收幕已被规划，经 `agents/chapter-agent/foreshadow-refinement.ts` 仅细化相关伏笔回收章并重新确认。
- 确认视图、CLI 和伏笔预览展示全部回收幕、已绑定章及待细化状态。写作/审校在后续计划幕尚未绑定章时保持阶段回收，防止把当前已知最晚章误作最终收尾。

> **维护约定**：当项目发生重大修改（新增目录或模块、调整模块职责与边界、技术栈变动）时，Agent 须同步更新本节，保持入口文档与项目实际结构一致。

## 工作流（Agent 必读）

每次执行用户需求前，按以下顺序工作：

1. **远程分支同步（编码前强制）**：在开始实施或修改任何代码之前，必须先核对当前分支的上游远程分支是否有新提交，避免在过期基线上写代码、事后合并冲突或覆盖他人改动。
   - 检查：`git fetch <remote>` 后用 `git status -sb` 或 `git rev-list --left-right --count @{u}...HEAD` 比较本地与上游。无跟踪分支时先确认应跟踪的远程分支。
   - 有更新且本地工作区干净：先 `git pull --ff-only` 完成同步，再进入后续步骤（同步可能更新状态文档与依赖锁，故本步先于读文档）。
   - 有更新但本地有未提交改动，或本地与远程已分叉（ahead 与 behind 均不为 0）：**不要**强行 pull / rebase / merge，向用户说明情况，由用户在「先提交或暂存后同步 / 在新分支继续 / 在独立 worktree 继续」中选择。
   - **没有 pull 权限时**（凭据缺失、网络不可达、远端拒绝、分支受保护等）：**停止编码**，如实向用户报告错误信息，并让用户选择是否改为在新的分支或独立 `git worktree` 中继续；用户明确选择前不得开始写代码。
2. 先读本文件了解项目结构与约定，再读取状态文档：项目级状态文档在仓库根目录（`ARCHITECTURE.md` 与 `PROGRESS.md`）；需求落在已建立模块文档的目录（当前为 `apps/agent/src/workflows/`）时，同时读取该模块目录内的同名文档。缺失则视为新建模块/新层级，在任务过程中按需创建
3. 需求涉及客户端界面、交互、布局、样式、主题或用户可见文案时，**必须先读取根目录 [`DESIGN.md`](DESIGN.md)**，按其中的卡片组织、视觉令牌、输入与操作、AI 过程展示和可访问性约定实施。客户端设计文档的维护也以此为依据；新建页面按任务选择结构，沿用统一视觉语言。
4. 按任务类型读取对应指引：
   - 新需求开发：[`docs/feature-check-guide.md`](docs/feature-check-guide.md)
   - 修复 Bug / 处理报错：[`docs/bug-fix-guide.md`](docs/bug-fix-guide.md)
   - 执行提交前读取 [`docs/git-commit-guide.md`](docs/git-commit-guide.md)（需求完成后 Agent 自动执行原子提交时同样遵循）
5. 客户端界面改动完成前，对照 [`DESIGN.md` 的实现与验收清单](DESIGN.md#10-实现与验收) 检查受影响状态；视觉变更补做 Electron 浅暗主题与宽窄窗口验证，并说明实际验证范围。
6. 完成后按指引要求同步更新状态文档（见下方约定）；若形成新的客户端公共设计约定或调整全局令牌，同步更新 `DESIGN.md`，页面专属决策保留在对应设计规格中。

## 状态文档约定

状态文档分两级维护，由 Agent 在任务过程中按需创建与更新：项目级放仓库根目录；结构与职责足够独立、已建立模块文档的模块目录（当前为 `apps/agent/src/workflows/`）内放模块级同名文档：

- `ARCHITECTURE.md`：模块架构蓝图、文件职责与依赖边界
- `PROGRESS.md`：进度与已知 Bug（含「进行中」任务清单、「已完成」总结与「历史归档」滚动摘要；已完成仅保留最近 5 条；时间格式统一为 `YYYY-MM-DD`）
- `DECISIONS.md`：重大决策记录（决策背景、备选方案、权衡依据与结论）


### 新增角色迁移目标值非空（2026-10-15）

新增迁移的目标值一律不可为空（不区分必填 / 可选字段）：shared `newMigrationValueError` 纯函数 + store `addMigration` 先字段级必填校验（保留精确文案）再一律非空校验 + 客户端新建表单预校验同规则；「清空可选字段」语义保留在编辑 patch（留空=清空），历史空目标值记录不受影响。

### 角色迁移修复与测试补充（2026-10-14）

角色迁移表单统一经 shared `saveCharacterMigrationSchema` → preload/main `library:saveMigration` → query `save-migration` → `CharacterMigrationStore.saveMigration` 提交，新建/编辑与确认共用 immediate 事务，失败零写入。已确认编辑须保持起始章、诱因和过渡描述完整；插入/重排/换版时在提交前检查来源与目标的同字段链，不允许破坏下游旧值依据。角色迁移详情同时返回 `migrationVersions`，陈旧提示综合当前和修订前已确认范围，覆盖取消与后移。复制为新草案不更新源行，已确认编辑显示「保存修改」；每条正文迁移计划明确角色归属。

客户端新增 `CharacterMigrationPanel.interaction.test.tsx`，以仅开发依赖 happy-dom 运行真实 React 表单并接临时 SQLite；定向检查 `bun run test:character-migrations`，完整测试流程见 [docs/character-migration-testing.md](docs/character-migration-testing.md)。

### Agent 模型通用配置（2026-10-14）

客户端三族模型（agentModel / writingModel / reviewModel）设置为 `{ provider, apiKey, modelName, baseUrl }`（provider 空串 = 历史配置未设置，由 agent 侧按有效地址迁移；设置层不做地址推断以免遮蔽 `.env` / 继承环境里已配置的值），旧 `deepseek` 组仅在新组缺失时迁移读取。环境变量逐字段按「设置 > .env > 继承环境」解析（provider 同款逐层下探），同来源内通用变量先于旧变量，子进程统一接收 `AGENT_MODEL_*` / `WRITING_MODEL_*` / `REVIEW_MODEL_*` 十二字段。设置保存后下一次会话生效。正文审校自 2026-11-13 起优先独立校审模型（REVIEW_MODEL_* 三项齐全启用，未配齐回落 Agent 会话模型）；独立写作模型回落逻辑保留。Base URL 留空按接口类型取官方默认地址；非 DeepSeek 接口类型的模型名无默认值，需按所接服务填写。

### 姓名固定与正文角色上下文（2026-10-14）

姓名暂为固定项：新建、编辑、确认、复制姓名迁移均禁止；完整字段枚举保留历史读取，历史姓名项可取消但不自动删改。`CHARACTER_MIGRATION_FIELD_PATHS` 为去除姓名后的新建选项。正文参考补全全部已设定字段，创作目的/轨迹/结局方向单独标为作者指导（不等于角色知情或结局已发生）；同大纲版本已确认的全部已结束迁移历史与本章计划同源传给写作和内容审校，包含角色、字段、旧值→目标、起止章、诱因、过渡、序号、修订。未开始/草案/取消不注入，计划区间结束不代表正文已兑现。

### 写作偏好两级配置（2026-10-14）

章节篇幅（原 prompt 硬编码 2000~3000 字）与文风合格线（原硬编码 90 分）改为两级可配置：小说级（novels 表三可空列，19→20 迁移，书库管理弹层「写作偏好」经 set-writing-prefs 直写库）> 系统设置（settings.json writing 组，childEnv 经 NOVEL_CHAPTER_LENGTH_MIN/MAX + NOVEL_STYLE_PASS_SCORE 注入）> 内置默认 2000~3000 字 / 80 分（文风默认按用户要求由 90 调整为 80）。shared `writing-prefs.ts` 承载默认值、边界 schema 与解析纯函数——篇幅 min/max 作为整体覆盖（半设/乱序的级防御性跳过，不拼接两级端点），文风合格线独立覆盖；writeChapter 解析生效值（篇幅条进 prompt、合格线贯穿 chapter-review 评分 prompt / isReportPassing / formatRevisionBlock），小说级覆盖生效时 notify 通报。设置页与偏好弹窗共用 `writing-prefs-form.ts` 表单解析（成对填写、下限 ≤ 上限、整数边界），服务端 schema 双保险。

正文 `write-progress` 消息携带会话生效的 `stylePassScore`（shared 协议可选、旧消息默认 80），章卡阶段警告和建议同审核阈值判定；偏好保存仅重载当前选中小说详情，迟到响应不得覆盖切换后的页面；偏好加载失败显示错误与取消入口。

### 叙事视角创作条件（2026-10-15）

以下为首次引入叙事视角时的历史记录，收集与编辑方式已由「小说信息与创作条件确认」更新。叙事视角作为第五项创作条件放进 agent 创作流程（用户确认的选型：与类型/受众/核心冲突同类，不放设置——它是故事身份而非生成过程参数）：createNovel 在「类型」之后新增【2/6】步骤（静态菜单 第一人称 / 第三人称限知 / 第三人称全知 / 多视角轮换 + 自定义，askSelect 选完即存 novels.narrative_pov，无确认门），后续步骤序号顺延为 x/6；stage 枚举在 type 之后增 `pov`，客户端 StageBar 由六阶段变七阶段。消费端：大纲 Agent 的创作参数 JSON 自动携带（system prompt 增视角要求——限知视角的信息遮蔽与揭示节奏、多视角轮换在幕梗概体现、全书不得漂移）、OutlineContext 增可选字段（regen-outline 复用库内值、历史省略）、章节规划 prompt 增视角行、write-chapter prompt【小说】块增视角行（未采集零注入）。视角不做事后编辑入口（与类型/受众/核心冲突一致），视角一致性校验维度留待后续需求。

### 数据布局改造：大纲去 JSON 化 + 打包态标准数据目录 + 产物目录可配置（2026-10-17）

面向安装包分发的数据布局重构（两项决策经用户确认，见 DECISIONS）：①**大纲不再落 JSON 产物**——大纲只入库，title/logline/theme 确认后回填 novels 行（theme 为 23→24 迁移新增列，NULL=未采集），单幕章节规划的 theme 改从 novels 行读取（readOutlineTheme 退役），run_finished 协议去 outputPath（PROTOCOL_VERSION 1→2），delete 小说仍顺手清理历史残留 `output/<id>.json`；②**file_path 改存绝对路径**——正文落盘 `<输出目录>/<小说ID>/<部名>/<章名>.md`（顶层即小说创作 ID：首次生成正文时创建、同名小说天然分属不同文件夹、改名零文件联动），24→25 迁移把存量相对路径按 output 根绝对化，读取层 `resolveArtifactPath` 对历史相对行兼容解析（isAbsolute 原样、相对 join 输出根）——用户中途更换输出目录后旧正文留在原位照常可读、新正文写新目录；rename 不再移动文件（顺带消除「rename 更新 documents.updated_at 误清迁移陈旧提示」已知 Bug），moveDocumentArtifact / updateFilePaths 退役。客户端：childEnv 按运行态双态注入——打包态 `NOVEL_DB_PATH` 固定 `userData/novel.db`（安装目录 Program Files 不可写）并跳过仓库 .env，`NOVEL_OUTPUT_DIR` 经 resolveOutputDir 三级优先级（设置页「产物输出目录」> .env > 继承环境变量 > 默认 `userData/output`）；开发态保持仓库 `data/` 与 `output/` 不变。设置页新增「产物输出目录」组（只读路径 + 浏览按钮经 `dialog:pick-output-dir` IPC 走系统选择器 + 可写性探针——写删临时文件验证，不可写返回错误不采纳；恢复默认清空回落场景默认），保存后下一次会话生效；正文写失败包「输出目录不可写」上下文直达 fatal error。electron-builder 打包配置与 agent 二进制化（bun build --compile）为后续独立需求。

### 正文修订请求组装与缓存（2026-10-18）

`agents/chapter-writing-agent/index.ts` 初稿以单条 `ModelMessage`（`[{role:"user", content: initialPrompt}]`）经 `generateText` 提交一次。修订**不是**追加式对话历史：每轮由 `generateObject`（`chapterPatchSchema`）独立发起请求，重新携带本轮观察到的问题、获准目标段、邻段与只读创作资料，不重放前轮 message；正文本身作为数据在 prompt 中传递，而非依赖 SDK 对话上下文。审校同样独立调用，每次只接收当前稿。最多 3 稿（`MAX_REVIEW_ROUNDS`，即两次定点补丁）与落盘/覆盖失败保护不变。写作与审校的 Claude 内容块显式设 `providerOptions.anthropic.cacheControl = ephemeral`，其他 provider 忽略该键、沿用自身前缀缓存，独立写作与回落 Agent 均适用。

新增 `WriteChapterUsage` / `onUsage`，headless 在 stderr 记录 type=`chapter-writing-usage` 的每次成功写作调用 JSON（输入/输出/缓存读写/耗时和轮次模型）；以原始允许字段判断缺失再使用 SDK 标准计数，未知为 null、真实零为 0，不输出 raw/正文/报告/密钥/地址，不改 stdout 协议或 UI。单次耗时不含审校/落盘，失败请求无用量事件。SDK 集成测试位于 `workflows/agents/chapter-writing-agent/sdk.test.ts`；实际缓存与节费提速需线上测量，详见根和 workflows 架构文档。
