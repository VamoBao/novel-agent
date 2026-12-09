# novel-agent

一个基于 Bun + TypeScript 构建的交互式小说创作 AI Agent 应用（Bun workspaces monorepo：CLI 应用 `apps/agent` + 共享 schema 包 `packages/shared`，Electron 客户端 `apps/client` 建设中）：通过类型 / 叙事视角 / 受众问答、世界观 / 角色 / 核心冲突的多轮收集确认、两级大纲（部→幕）生成确认入库（大纲 Agent 经 `list_characters` 查询角色库、save_outline 结构化入参附新增角色清单（名字+一句话定位）、未创建伏笔清单（表面行为+隐藏真相+注意度+服务角色名+埋设幕名+必填回收幕名清单——可多幕，须为真实幕名且不早于埋设幕）与新增地点清单（名字+一句话定位），随大纲进确认门连带确认，确认入库后编排层兜底 diff 并自动填充角色卡入库、伏笔清单经确定性创建挂幕入库——幕名/服务角色名未匹配逐条跳过并 notify、新计划回收幕无效时拒绝，旧确认缓存保留兼容警告，新增地点清单经确定性入库（名字+一句话定位，置于角色自动入库之前）），完成小说前期设定与写作准备（类型、叙事视角和受众经汇总确认后一起入库，核心冲突单独确认；四项均在小说信息展示与维护，大纲读取库内条件），并按 UUIDv7 创作 ID 持久化到 SQLite（大纲只入库——title/logline/theme 回填 novels 行，大纲 JSON 产物已退役不再落盘）；**角色首次入库的第一版即固定基准、只增不改**——人物变化一律经角色迁移（`character_migrations`，一行一个字段变化：受控字段路径 + 服务端派生的只读旧值 + 目标新值（新增时一律非空，清空可选字段经编辑）+ 起止章区间 + 诱因 + 过渡描述 + 序号 + 修订版 + 草案/已确认/已取消）表达，章节绑定校验同小说/同一全书大纲版本/章节点与同字段区间不重叠、后续依赖时不得改新值或取消，客户端角色卡改只读并由迁移清单（新增/编辑/确认/取消/复制为新草案）维护人物线，18→19 升级把 version>1 的角色主行恢复为第一版基准并把历史编辑差异逐字段导入草案（找不到/损坏第一版则拒绝猜测并回滚）；大纲确认（及新增角色自动入库）后会话即收尾，章节规划（章名 + 剧情概述与逐章登场角色清单——库内与新角色全列、全员带一句话 role，本幕「未绑登场章」的伏笔随规划上下文回传 LLM，save_chapters 结构化入参附新伏笔清单（表面行为+隐藏真相+注意度+服务角色名+登场章名）、伏笔绑定指令（回传清单序号+登场章名）与新增地点清单（名字+一句话定位），随规划进确认门连带确认——新增角色由逐章清单对角色库派生展示；确认后幕下建章、派生新角色经兜底 diff 自动填充角色卡入库、各章登场名单名字→ID 单事务回填绑定到章节点 character_ids（绑定前全部角色已入库），新伏笔带登场章入库、既有未绑伏笔按绑定指令绑定登场章、新增地点确定性入库（确定性代码，章名/角色名/序号未匹配逐条跳过并 notify），世界观未确认时前置拒绝）不自动衔接，由幕节点「规划本幕章节」入口逐幕手动发起；章节正文经章节点「生成本章正文」入口由写作模型（接口类型可与 Agent 不同，未配置时回落 Agent 模型）按章节概述生成（叙事视角随【小说】块注入并要求全程保持；篇幅要求按**写作偏好两级配置**解析——小说级（novels 表可空列，书库管理弹层「写作偏好」维护；文风合格线已于 2026-12-07 删除，只保留篇幅两项）> 系统设置（客户端 settings.json writing 组，经 NOVEL_CHAPTER_LENGTH_MIN/MAX + NOVEL_STYLE_PASS_SCORE 环境变量注入）> 内置默认 2000~3000 字 / 80 分；篇幅 min/max 为整体覆盖、半设或乱序的级防御性跳过；【登场角色参考】按章节点 character_ids 绑定收窄注入本章阵容，未绑定旧章回退全库注入并 notify）（库内启用的参考文风——`style_references` 表经结构树「文风」组维护、内容直接进库——非空时随上下文注入 prompt 并要求模仿其文风，无启用文风零改动；本章绑定伏笔同样随上下文注入——登场伏笔注入卡片、回收伏笔注入卡片+登场章上下文（正文优先、概述兜底、8000 字符预算护栏，`workflows/agents/chapter-writing-agent/foreshadow-context.ts` 纯函数组装），无绑定伏笔零注入，伏笔设定由此对未写章节滚动生效），**生成后、落盘前联合审校和段落修订**（每稿一次查内容、文风和自洽，按段号与原文证据返回修订目标；最多两次定点补丁，每个有效候选整章复核，可能引入硬错则退回修前稿，保底标待复核），**内容存文件**（`<输出目录>/<小说ID>/<部名>/<章名>.md`——顶层文件夹即小说创作 ID、首次生成正文时创建、改名零文件联动；documents 表只留 file_path **绝对路径**元数据——用户中途更换输出目录后旧正文仍指向真实位置，读取层兼容历史相对行；章节点绑定 document_id）并在章卡展示；已有正文的章可经「重新生成」入口（弹框确认覆盖——旧正文不归档、不可恢复）重走同一流程，新正文通过校验后覆盖替换（同事务换库行、提交后清理旧文件，失败旧正文零影响）；**草稿与定稿的正文可在章卡内手动编辑**（「编辑正文」入口——已发布 / 正文文件缺失 / 本章生成中禁用并说明原因；编辑中隐藏「重新生成」、禁用重试生成与状态下拉），支持定时自动保存（系统设置「写作偏好 → 正文编辑」间隔，默认 2 分钟、1~60 分钟整数）与 Ctrl / ⌘ + S 手动保存，离开编辑器、切换章节或关闭窗口前自动保存未保存的修改，保存失败时草稿保留、章卡横幅提示可继续编辑；保存新建人工修订版并提升为当前（旧版正文、引文与问题快照保留可回溯；正文本 ID 与修订号随之变化，作者标记状态按基版最新值继承、生成时间沿用——「迁移计划已更新」提示以生成时间为基准），本章校审进行中拒绝保存（共用校审写锁），正文内容经 stdin 传给查询 CLI（不进命令行参数）；已入库大纲可经「大纲」刷新入口重新生成（新版本入库、旧版与旧章归档为历史版本，新版大纲的新增角色与伏笔清单同样经确认门连带确认后自动入库——伏笔挂接新版幕节点）。CLI 入口 `apps/agent/src/index.ts`。

## 正文五阶段校审与版本管理（2026-12-07）

正文初稿先写独立文件并登记 SQLite。基础、逻辑分别审初稿，程序持久化问题队列，写作与审校 Agent 分别逐项修复和验收。每轮验收保存完整版本，默认每项最多修复三次，文风仅评最终稿。章卡可读当前正文、查看历史并整版切回。作者的自动暂存和「暂存」写入非当前版，「保存修订」同事务更新正文与本版问题状态。离开有待提交修订的编辑器时可保存、放弃或继续。v30 迁移保留旧正文文件、ID、评分与发布状态。下文涉及旧联合审校、覆盖式重生成和原地保存的日期条目为历史实现。新数据流见 [模块架构](apps/agent/src/workflows/ARCHITECTURE.md#正文五阶段校审与修订版本)。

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

每份当前稿一次联合审校，独立返回内容约束、文风和章内自洽。报告的段号和原文短引由程序核对；写作模型最多两次返回定点补丁，编排层仅修改获准位置并复核整章。疑有新硬错时回退到修前稿，保底时保存最后已接纳稿与其报告。通过条件只看内容约束与章内自洽（2026-12-07 起文风不再设合格线）：措辞、节奏和描写仍以宽松档位评分并记入 `documents.style_score`，偏差建议展示给作者但不触发返修。协议 v4 的章内过程卡标出稿号、退回和保存结果；协议 v5 给 `polish-result` 加 `runId`（结果据此绑定到发起它的表单，迟到的旧请求不覆盖另一份表单）。职责与验证见两级 ARCHITECTURE.md / PROGRESS.md。

## 书库、结构与预览界面（2026-11-13）

浏览页以 `App` 的 `browse-app` 根类承接两栏面板（结构树 + 预览），专属样式位于 `apps/client/src/components/library/library-workspace.css`；小说切换收进顶栏左上角——`NovelSwitcher.tsx` 纯切换下拉（常显当前小说名 /「选择小说」占位、当前项高亮 + 勾选、↑↓/Enter/Esc 键盘可达、空/加载/错误态面板内呈现），相邻 `NovelActions.tsx` 是**选中小说后才出现**的管理操作组（重命名 / 置顶 / 收藏 / 写作偏好 / 删除——图标按钮，标题与 aria-label 带书名，置顶与收藏以 `aria-pressed` 表达开关态，删除以分隔线区隔；重命名经 `RenameNovelDialog.tsx` 弹窗提交，Enter 提交 / Esc 取消 / trim 非空校验；写作偏好与删除沿用 `WritingPrefsDialog` 与 `DeleteNovelDialog` 强确认）。全部小说的统一管理在独立整页 `library/LibraryPage.tsx`（顶栏右上「书库」入口：返回按钮 / 计数 / 刷新 / 列表，行点击即选中，**选中行下方展开同一组操作**，空/加载/错误态页面内呈现，Esc 或返回回浏览页；与浏览页共用同一选中态）。**行内右键与「⋯」菜单已退役**（原 `LibraryManager` 弹层与 `NovelListPanel` 已移除）。选中小说记入 `userData/ui-state.json`（`electron/ui-state.ts`，明文 JSON 与 settings.json 分离，`lastNovelId` 单字段 + 归一/读/写纯函数 + `ui-state:get` / `ui-state:set-last-novel` IPC）——启动时先读书库列表与该记录，命中列表才自动选中，记录指向已删除小说则清空；每次切换写回，诊断钩子 `NOVEL_CLIENT_SELECT` 优先。顶栏以小说名替换应用名（OS 标题栏保留 novel-agent）。结构按资料类型分组并保留折叠/新增/刷新入口。`ReadOnlyProfiles.tsx` 负责浏览专用世界背景/禁忌与角色身份/内核/经历/创作方向分区，角色固定基准与迁移维护语义保持；共享 `ViewCard` 仍服务创作确认视图。正文通过主预览区完整滚动阅读，窄窗口自适应。视觉与交互约定见根 `DESIGN.md`，数据接口和 Agent 协议不受此展示优化影响。

## 设置页 Token 用量（2026-11-30）

「设置 → Token 用量」展示今日全模型统计、可切年的年度每日总 Token 热力图及近七日按模型名汇总的环形图。CLI/headless 统一启动 SDK 用量中间件，在每次实际响应返回时按设备本地日期写入 v27 的 SQLite 全局账本。缺失值与真实 0 分开保存，今日命中率按已知缓存读数的输入 Token 加权。Electron 通过 `query token-usage [year]` 及 shared 契约读取，ECharts 按需加载。[架构与读写边界](apps/client/ARCHITECTURE.md#设置页-token-用量2026-11-30)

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

## 架构文档（先读索引）

代码结构、模块边界、数据表与配置项以根 [ARCHITECTURE.md](ARCHITECTURE.md) 的「文档目录」为唯一入口：先按任务定位对应模块文档，再改代码；本文件不再重复模块细节。新增目录 / 模块、调整边界或跨端契约时，同步更新模块架构文档并在根索引登记。

## 工作流（Agent 必读）

每次执行用户需求前，按以下顺序工作：

1. **远程分支同步（编码前强制）**：在开始实施或修改任何代码之前，必须先核对当前分支的上游远程分支是否有新提交，避免在过期基线上写代码、事后合并冲突或覆盖他人改动。
   - 检查：`git fetch <remote>` 后用 `git status -sb` 或 `git rev-list --left-right --count @{u}...HEAD` 比较本地与上游。无跟踪分支时先确认应跟踪的远程分支。
   - 有更新且本地工作区干净：先 `git pull --ff-only` 完成同步，再进入后续步骤（同步可能更新状态文档与依赖锁，故本步先于读文档）。
   - 有更新但本地有未提交改动，或本地与远程已分叉（ahead 与 behind 均不为 0）：**不要**强行 pull / rebase / merge，向用户说明情况，由用户在「先提交或暂存后同步 / 在新分支继续 / 在独立 worktree 继续」中选择。
   - **没有 pull 权限时**（凭据缺失、网络不可达、远端拒绝、分支受保护等）：**停止编码**，如实向用户报告错误信息，并让用户选择是否改为在新的分支或独立 `git worktree` 中继续；用户明确选择前不得开始写代码。
2. 先读根 [ARCHITECTURE.md](ARCHITECTURE.md) 的架构索引了解项目结构与模块边界，再读本文件了解工作约定，最后读取状态文档：项目级进度在仓库根目录 `PROGRESS.md`；需求落在已建立模块文档的目录时，同时读取该模块目录内的 ARCHITECTURE / PROGRESS。缺失则视为新建模块 / 新层级，在任务过程中按需创建
3. 需求涉及客户端界面、交互、布局、样式、主题或用户可见文案时，**必须先读取根目录 [`DESIGN.md`](DESIGN.md)**，按其中的卡片组织、视觉令牌、输入与操作、AI 过程展示和可访问性约定实施。客户端设计文档的维护也以此为依据；新建页面按任务选择结构，沿用统一视觉语言。
4. 按任务类型读取对应指引：
   - 新需求开发：[`docs/feature-check-guide.md`](docs/feature-check-guide.md)
   - 修复 Bug / 处理报错：[`docs/bug-fix-guide.md`](docs/bug-fix-guide.md)
   - 执行提交前读取 [`docs/git-commit-guide.md`](docs/git-commit-guide.md)（需求完成后 Agent 自动执行原子提交时同样遵循）
5. 客户端界面改动完成前，对照 [`DESIGN.md` 的实现与验收清单](DESIGN.md#10-实现与验收) 检查受影响状态；视觉变更补做 Electron 浅暗主题与宽窄窗口验证，并说明实际验证范围。
6. 完成后按指引要求同步更新状态文档（见下方约定）；若形成新的客户端公共设计约定或调整全局令牌，同步更新 `DESIGN.md`，页面专属决策保留在对应设计规格中。

## 状态文档约定

状态文档分两级维护，由 Agent 在任务过程中按需创建与更新：项目级放仓库根目录；结构与职责足够独立、已建立模块文档的模块目录（当前为 `apps/agent/`、`apps/client/`、`packages/shared/`、`apps/agent/src/workflows/`）内放模块级同名文档：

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

### 写作偏好两级配置（2026-10-14，2026-12-07 起只剩篇幅）

章节篇幅（原 prompt 硬编码 2000~3000 字）改为两级可配置：小说级（novels 表可空列，19→20 迁移，书库管理弹层「写作偏好」经 set-writing-prefs 直写库）> 系统设置（settings.json writing 组，childEnv 经 NOVEL_CHAPTER_LENGTH_MIN/MAX 注入）> 内置默认 2000~3000 字。shared `writing-prefs.ts` 承载默认值、边界 schema 与解析纯函数——篇幅 min/max 作为整体覆盖（半设/乱序的级防御性跳过，不拼接两级端点）；writeChapter 解析生效值（篇幅条进 prompt），小说级覆盖生效时 notify 通报。设置页与偏好弹窗共用 `writing-prefs-form.ts` 表单解析（成对填写、下限 ≤ 上限、整数边界），服务端 schema 双保险。

文风合格线在 2026-12-07 删除：`novels.style_pass_score` 在 28→29 迁移中物理删除，`WritingPrefsSettings` / `novelWritingPrefsSchema` / 系统环境变量都不再接受该项（旧 settings.json 与旧载荷里的残留值静默忽略）；文风改为**只记录评分**，审校分数落 `documents.style_score`，仅在章节页章卡展示（详见 ARCHITECTURE「文风评分只记录不设阈值」）。`write-progress` 消息不再携带 `stylePassScore`（旧消息残留字段被忽略），进度卡的文风阶段以「有分数即完成、依据不足标待复核」呈现，偏差建议始终展示。偏好保存仅重载当前选中小说详情，迟到响应不得覆盖切换后的页面；偏好加载失败显示错误与取消入口。

### 叙事视角创作条件（2026-10-15）

以下为首次引入叙事视角时的历史记录，收集与编辑方式已由「小说信息与创作条件确认」更新。叙事视角作为第五项创作条件放进 agent 创作流程（用户确认的选型：与类型/受众/核心冲突同类，不放设置——它是故事身份而非生成过程参数）：createNovel 在「类型」之后新增【2/6】步骤（静态菜单 第一人称 / 第三人称限知 / 第三人称全知 / 多视角轮换 + 自定义，askSelect 选完即存 novels.narrative_pov，无确认门），后续步骤序号顺延为 x/6；stage 枚举在 type 之后增 `pov`，客户端 StageBar 由六阶段变七阶段。消费端：大纲 Agent 的创作参数 JSON 自动携带（system prompt 增视角要求——限知视角的信息遮蔽与揭示节奏、多视角轮换在幕梗概体现、全书不得漂移）、OutlineContext 增可选字段（regen-outline 复用库内值、历史省略）、章节规划 prompt 增视角行、write-chapter prompt【小说】块增视角行（未采集零注入）。视角不做事后编辑入口（与类型/受众/核心冲突一致），视角一致性校验维度留待后续需求。

### 数据布局改造：大纲去 JSON 化 + 打包态标准数据目录 + 产物目录可配置（2026-10-17）

面向安装包分发的数据布局重构（两项决策经用户确认，见 DECISIONS）：①**大纲不再落 JSON 产物**——大纲只入库，title/logline/theme 确认后回填 novels 行（theme 为 23→24 迁移新增列，NULL=未采集），单幕章节规划的 theme 改从 novels 行读取（readOutlineTheme 退役），run_finished 协议去 outputPath（PROTOCOL_VERSION 1→2），delete 小说仍顺手清理历史残留 `output/<id>.json`；②**file_path 改存绝对路径**——正文落盘 `<输出目录>/<小说ID>/<部名>/<章名>.md`（顶层即小说创作 ID：首次生成正文时创建、同名小说天然分属不同文件夹、改名零文件联动），24→25 迁移把存量相对路径按 output 根绝对化，读取层 `resolveArtifactPath` 对历史相对行兼容解析（isAbsolute 原样、相对 join 输出根）——用户中途更换输出目录后旧正文留在原位照常可读、新正文写新目录；rename 不再移动文件（顺带消除「rename 更新 documents.updated_at 误清迁移陈旧提示」已知 Bug），moveDocumentArtifact / updateFilePaths 退役。客户端：childEnv 按运行态双态注入——打包态 `NOVEL_DB_PATH` 固定 `userData/novel.db`（安装目录 Program Files 不可写）并跳过仓库 .env，`NOVEL_OUTPUT_DIR` 经 resolveOutputDir 三级优先级（设置页「产物输出目录」> .env > 继承环境变量 > 默认 `userData/output`）；开发态保持仓库 `data/` 与 `output/` 不变。设置页新增「产物输出目录」组（只读路径 + 浏览按钮经 `dialog:pick-output-dir` IPC 走系统选择器 + 可写性探针——写删临时文件验证，不可写返回错误不采纳；恢复默认清空回落场景默认），保存后下一次会话生效；正文写失败包「输出目录不可写」上下文直达 fatal error。electron-builder 打包配置与 agent 二进制化（bun build --compile）为后续独立需求。

### 正文修订请求组装与缓存（2026-10-18）

`agents/chapter-writing-agent/index.ts` 初稿以单条 `ModelMessage`（`[{role:"user", content: initialPrompt}]`）经 `generateText` 提交一次。修订**不是**追加式对话历史：每轮由 `generateObject`（`chapterPatchSchema`）独立发起请求，重新携带本轮观察到的问题、获准目标段、邻段与只读创作资料，不重放前轮 message；正文本身作为数据在 prompt 中传递，而非依赖 SDK 对话上下文。审校同样独立调用，每次只接收当前稿。最多 3 稿（`MAX_REVIEW_ROUNDS`，即两次定点补丁）与落盘/覆盖失败保护不变。写作与审校的 Claude 内容块显式设 `providerOptions.anthropic.cacheControl = ephemeral`，其他 provider 忽略该键、沿用自身前缀缓存，独立写作与回落 Agent 均适用。

新增 `WriteChapterUsage` / `onUsage`，headless 在 stderr 记录 type=`chapter-writing-usage` 的每次成功写作调用 JSON（输入/输出/缓存读写/耗时和轮次模型）；以原始允许字段判断缺失再使用 SDK 标准计数，未知为 null、真实零为 0，不输出 raw/正文/报告/密钥/地址，不改 stdout 协议或 UI。单次耗时不含审校/落盘，失败请求无用量事件。SDK 集成测试位于 `workflows/agents/chapter-writing-agent/sdk.test.ts`；实际缓存与节费提速需线上测量，详见根和 workflows 架构文档。
