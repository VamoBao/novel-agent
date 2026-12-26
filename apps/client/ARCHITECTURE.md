# Electron 客户端架构

[根架构索引](../../ARCHITECTURE.md) · [Agent 运行时](../agent/ARCHITECTURE.md) · [工作流](../agent/src/workflows/ARCHITECTURE.md) · [设计规范](../../DESIGN.md)

本文件覆盖 `apps/client`：Electron 主进程 / preload / React 渲染层的进程边界、页面工作台、与 agent 的 stdio 接入及打包分发。Agent 侧运行时见 [Agent 架构](../agent/ARCHITECTURE.md)。

## 角色归并与章卡

`ViewCard` 用确认视图的目录和声明显示已有、拟新增、逐章作用和伏笔用途。作者选否后，可提交修改意见或指定要归并的声明与已有角色。同章重复时先输入合并作用，再复核全案。CLI 与 Electron 共用这套问答。`OutlineNodeCard` 按 `cast` 的顺序列出姓名和作用，缺名单时保留旧正文阅读与编辑并禁用新生成。迁移陈旧性按同一名单的 ID 判断。

## 进程与目录

```text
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
├── src/                 # renderer（React）：App 页面级切换——两栏浏览主页（顶栏左上角依次为
│                        #   结构侧栏切换钮、小说切换器（NovelSwitcher 纯切换下拉）、选中后紧随的
│                        #   管理操作组（NovelActions），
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
│                        #   展开收起，「大纲」组头刷新按钮 → OutlineRegenDialog 警示弹框；
│                        #   整栏收起由 App 顶栏的切换钮控制，面板自身不感知）/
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

## 页面与工作台

### macOS 原生窗口移动边界（2026-11-11）

- 客户端使用 Electron 默认标题栏，拖动由 Chromium / AppKit 处理，应用未实现移动回调或手动定位。macOS 27.2 的 `Window move completed without beginning` 已在最小窗口和真实客户端隔离运行中复现，当前作为未解决的环境兼容问题跟踪；未改变窗口实现。证据、验证限制与恢复步骤见 [PROGRESS.md](../../PROGRESS.md) 已知 Bug（原排查记录已清理，原文见 Git 历史）。

### 新建小说卡片工作台（2026-11-09）

- 继续创作时，阶段消息可携带已保存成果。时间流将成果附在原步骤卡，以默认收起的只读区复用 `ViewCard`。已保存的角色可以在角色阶段尚未结束时回看。展开历史会暂停自动跟随，当前问题仍由会话队列处理。

- shared `activity.ts` 定义调用快照，stdio 协议升级 v3，新增 activity 消息与 request.activityId；Electron 继续使用 shared schema 校验后原样转发。
- `agents/activity.ts` 观察 Agent/工具边界：SDK 的 onToolExecutionStart/End 分别在真实执行前后报告，工具 execute 经 `ui/activity-scope.ts` 的 AsyncLocalStorage 关联内部提问；协议通道在 request 建立时捕获作用域，重问保留关联。输入输出摘要限 12000 字符并过滤标识、路径和连接凭据，不发送 system/隐藏推理。
- 世界观、角色、大纲、角色补全四个业务 Agent，以及主流程的受众分析和核心冲突整理接入活动；CLI 仍保持原有文本交互与确认门语义。
- renderer `hooks/session-timeline.ts` 以稳定 key 保存阶段/通知/成果/请求与回答，以活动 id 原位更新调用；共享会话泵另保留旧 flow，供大纲重生成等旧页兼容。首个待答请求经 ref 同步领取防重复提交，发送失败、fatal/exit 会收尾未完成活动，重试清空旧执行、按已缓存 runId 恢复。
- `CreationFlow` 为顶部状态 + 阶段导航 + 卡片流；`components/creation/` 承载专属输入控件、调用详情、文案映射和样式。调用详情默认折叠，按 request.activityId 关联等待输入状态；回答原位保留。用户翻看历史不强制跟随；960px 以下导航转横向步骤条。状态保存在当前页面会话，不承诺重新进入后的完整交互重放。

### 剧情走向与大纲提示

- 协议 v10 沿用 `plot-direction` 阶段与提问：`ask` 携带当前方式、草稿表单、描述、可恢复原稿、允许动作与暂存/中断提示；应答为 `saveDraft / switchMode / restore / retry / generate / polish / submit` 动作联合，暂存同时传递描述和草稿，润色携带当前描述。主进程/preload 用 shared `clientAnswerSchema` 复验，不把对象塞进文本答案。
- `components/creation/PlotDirectionForm.tsx` 在新建工作台内渲染五字段表单：三段多行文本、关键帧和约束可逐项增删与上下移，约束方向与内容一起移动、暂存、AI 生成、润色、恢复 AI 前内容、重试和确认提交。提交/润色前用 shared schema 本地预检并就地标注错误；切换方式、恢复、重试或重新生成前若有未提交修改，先以卡内提示确认覆盖范围；提交后按钮锁防重复。`creation-content.ts` 与阶段导航加入步骤，`SessionTimeline` 把动作联合转为中文摘要，`ViewCard` 渲染提交后的只读成果。
- 创建时可通过通用单选跳过剧情。书库结构树在「世界观」下方始终提供同级的「剧情走向」节点。空态允许添加第 1 版，创建未完成时显示禁用原因。补填后按 none 来源提示原大纲未使用剧情，作者可主动重生成。`PlotVersions` 管理当前版、历史预览和原位编辑，复用创建流程的 `PlotFields`。保存确认绑定编辑基版。冲突保留手稿，回执丢失按指定版本回查。导航和关窗均经过编辑离开保护。
- 当前版与历史版预览共用 `PlotDirectionProfile`。关键帧经 `NumberedTextList` 渲染，约束行以绿色圆勾和红色禁止标记表达方向，图标带读屏名称。
- 剧情页、结构树及大纲预览使用同一来源状态。警告与恢复入口复用重生成确认框，主进程向 headless 传入预期版本和已确认替换的任务 ID。旧书未采集剧情时也能从书库确认替换过期任务。已换版待收尾的任务使用原运行恢复。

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
- `TreeNode` 的层级只经内联 `--tree-depth` 交给样式表：`.tree-node` 左内边距 = 横向内边距（`--tree-pad-x`，浏览页 9px）+ 层级 × 16px，右内边距同取 `--tree-pad-x`。不在内联样式里写 `padding`——层级为 0 的入口（小说信息 / 世界观 / 剧情走向）会因此丢掉横向内边距，选中态内容贴住高亮边框。独立入口卡不设专属内边距，沿用 `.structure-group` 的 4px：悬浮 / 选中底色与分组内的叶子条目等宽（距卡片边框左右各 9px）；带展开箭头的行（大纲树、伏笔幕分支）底色按层级缩进，箭头留在底色之外。
- 结构侧栏可整栏收起（2026-12-16，同日按作者反馈由「窄条」改为完全收起）：`App` 以 `structureCollapsed` 持有收起状态（会话内保持，与分组折叠一样不入 `ui-state.json`），收起时给根节点加 `structure-collapsed`。切换钮渲染在顶栏左侧操作区首位、小说切换器之前——它是布局控件，与属于当前小说的切换器和管理操作组分开，收放前后位置不动；名称随状态切换（「收起 / 展开结构侧栏」），带 `aria-expanded` 与指向 `nav#structure-pane` 的 `aria-controls`。侧栏始终挂载，收起只做视觉隐藏：`.structure-collapsed` 下 `--structure-width` 与 `--structure-gap` 归 0，`.tree-pane` 淡出并在过渡结束后 `visibility: hidden`（不可见、不可聚焦），树节点、分组折叠、滚动位置与「继续上次创作」入口全部保留，`StructureTreePanel` 不感知收起状态。过渡只走 CSS：`.workspace` 的 `grid-template-columns` / `gap` 与 `.tree-pane` 的 `opacity` 同为 `--structure-motion`（0.2s）；侧栏内容包在固定宽度的 `.tree-pane-content`（滚动容器，宽度取展开时的 `--structure-width-open`）里，收放过程中随侧栏被裁切而不回流；「减少动态效果」下由文件末尾的通用规则关闭过渡、即时切换。各断点的展开宽度仍为 284 / 254 / 220 / 180px，预览列始终是 `minmax(0, 1fr)`。
- `components/library/ReadOnlyProfiles.tsx` 承载浏览专用的角色与世界观分区。`PreviewPane` 用角色身份/内核/经历/创作方向及世界背景/禁忌替代长字段连排，全部已设字段保留；迁移面板与伏笔/文风编辑、地点、大纲/章节、正文生成订阅与确认弹框保持。共享 `ViewCard` 的世界观确认视图按首轮与修订轮分别展示编号禁忌、未设定项、本轮改动（响应的反馈短句序号与新旧值）与未采纳项；大纲、章节等既有确认视图不变。
- 「世界禁忌」与「关键帧」的编号列表共用 `components/library/NumberedTextList.tsx`：只接收 `items`，`<ol>` 语义、自绘两位起编号对读屏隐藏、按输入顺序保留原文与换行，空列表不渲染（两个入口的 schema 都保证非空，调用方不设空态）。样式是 `library-workspace.css` 里唯一的 `.numbered-text-list`：每行两列网格，编号列 `max-content` + `nowrap`——预览卡的 `overflow-wrap: anywhere` 会继承到编号，编号列一旦可收缩，`01` 会被压成两行；正文列 `minmax(0, 1fr)` + `pre-wrap` 承接全部折行。当前版、历史版预览与编辑冲突横幅里的最新剧情预览都经 `PlotDirectionProfile` 复用；创作确认与恢复预览的 `ViewCard`、编辑表单与带方向图标的「约束限制」沿用各自组件。
- 专属样式显式保留局部按钮的键盘焦点环，属性区域随字段数量换行填满剩余宽度；规范与来源链接见根 `DESIGN.md`。

## 设置页 Token 用量（2026-11-30）

- CLI 和 headless 启动时从 `apps/agent/src/token-usage.ts` 注册 AI SDK `wrapGenerate` 中间件。已有 Agent 单例在启动时包装，独立写作和校审由模型工厂包装，回落共用 Agent 实例。每次 SDK 模型响应返回即取设备本地日期并独立入账，覆盖 ReAct 每步、正文初稿与补丁、校审和其他单次模型调用。
- `state/token-usage-store.ts` 写入本地 SQLite 的全局 `llm_token_usage`，v26→27 在同一事务创建账本、日期索引并推进版本。表保留模型名、响应时间、日期、输入 Token、输出 Token、缓存命中 Token、缓存命中率和总 Token。已知的 0 与缺失值分开保存。
- `query token-usage [year]` 在一个读事务内聚合今日、所选年按日及近七日按模型用量。Electron 复用查询子进程，通过 `usage:get` 和 shared `token-usage.ts` 契约向「设置 → Token 用量」提供数据。
- `apps/client/src/components/token-usage/` 负责三块用量视图。热力图用可键盘操作的 HTML 日历格，七日环形图按需加载 ECharts，HTML 图例保留完整模型名和计数。打开、刷新、重新聚焦和本地零点触发重读。设计与边界见根 [DECISIONS.md](../../DECISIONS.md) 的 Token 用量记录。

## Agent 接入与运行约定

- stdio JSON 协议（协议模式入口 `headless.ts`，Electron 等宿主 spawn）：消息 schema 定义在 `@novel/shared`（protocol.ts）；启动 `hello` 握手回显数据绝对路径与协议版本；提问 request / 应答 response 按自增 id 关联，无效应答（类型不符 / 越界 / 空 required）以新 id 重问（对齐 CLI 校验循环）；并发 request 由 client 按到达顺序排队呈现；stdin EOF / SIGTERM 即会话结束（state 已增量落库，无需善后；EOF 后 line 提问得 null、其余提问抛 UserAbortedError，与 CLI 语义一致）；协议消息不合法 fail-fast（发 error 消息后退出）。会话模式经 argv 选择（client 侧 `AgentStartOptions` 类型与之一一对应）：无参 = 新建小说全流程；`plan-chapters <novelId> <actNodeId>` = 单幕章节规划；`regen-outline <novelId>` = 大纲重新生成；`polish-character <novelId> [characterId] <formJson>` = 角色 AI 润色（表单 JSON 随 argv，结果经新增 polish-result 消息先行回传）——run_finished 为一次会话正常结束（四种模式共用，携带小说 ID）；会话入参不合法走 stderr NOVEL_AGENT_FATAL + 退出 1，会话内校验失败发 fatal error 消息后退出 1（客户端错误视图）
- Electron 客户端（apps/client）：main 进程 spawn agent 经 `electron/agent-bin.ts` 双态解析（`resolveAgentSpawnCommand`，纯函数、上下文注入可测）——开发态 `bun run apps/agent/src/headless.ts`（cwd=推断出的仓库根；该根里没有源码入口时改用本仓库入口绝对路径——`bun run dev:client` 以 apps/client 为 cwd 时 app 路径的上两级只是 apps/，历史实现会让查询子进程报 Module not found，需本机安装 Bun）；打包态（app.isPackaged）直接执行 extraResources 内编译二进制（`bun run build:agent` 产物，Bun runtime 与 bun:sqlite 内嵌、目标机零依赖，electron-builder extraResources 扁平落安装包 resources/bin/，平台映射与文件名共用 shared `agent-bin.ts`——win32 带 .exe；未映射平台 / 二进制缺失抛可读错误，打包态 cwd 取二进制所在目录）；模型配置经 childEnv() → resolveModelEnv 三级优先级注入——userData/settings.json（设置页维护，明文 JSON，三族模型各含 provider 接口类型：agent / writing / review——校审用于章节正文联合审校，未配齐回落 Agent 模型）> 根 `.env` > 继承环境变量，空值键删除（provider 同款逐层下探，留空不遮蔽下层已配置值，由 agent 侧按最终生效地址迁移）；写作偏好系统级默认经 resolveWritingEnv 同款三级优先级注入 NOVEL_CHAPTER_LENGTH_MIN/MAX + NOVEL_STYLE_PASS_SCORE（只输出已解析到值的键）；`NOVEL_DB_PATH` / `NOVEL_OUTPUT_DIR` 传绝对路径——**按运行态双态**：打包态（app.isPackaged）库固定 `userData/novel.db`（系统标准数据目录，安装目录 Program Files 不可写）并跳过仓库 .env 读取，产物目录经 `resolveOutputDir` 三级优先级解析（设置页「产物输出目录」> .env NOVEL_OUTPUT_DIR > 继承环境变量 > 默认 `userData/output`）；开发态保持仓库 `data/novel.db` 与 `output/`（开发态数据根以 app 路径为起点逐级向上找同时含 data/ 与 apps/agent 的目录，找不到时沿用 app 路径上两级）；设置页的目录选择走 `dialog:pick-output-dir` IPC——主进程 `dialog.showOpenDialog` + 可写性探针（写删临时文件验证，不可写返回错误不采纳），settings:get 一并回传 defaultOutputDir 供设置页展示默认值）；`agent:start` IPC 携带 `AgentStartOptions`（新建小说 / `plan-chapters` 单幕规划 / `regen-outline` 大纲重生成 / `polish-character` 角色润色——含表单 JSON 载荷 / `write-chapter` 章节正文生成）映射为 spawn 参数；agent 消息经 zod 复验后 IPC 转发 renderer，hello 时校验协议版本（不匹配拒绝继续）；中断 = 终止子进程（v1 无优雅取消协议）；agent 非零退出 → 错误视图 + 重启按钮（已完成部分已落库）；书库浏览与管理走一次性查询 CLI——`library:*` IPC spawn 查询 CLI（同款 agent-bin 双态解析；stdout JSON 经 shared query schema 复验，8s 超时兜底；管理命令 rename / pin / unpin / favorite / unfavorite / delete / set-writing-prefs（写作偏好小说级覆盖，library:setWritingPrefs IPC） / add-character / save-migration / add-migration / update-migration / confirm-migration / cancel-migration / add-style / update-style / delete-style，查询入口统一走 openDatabase 连接以顺带完成版本迁移）；renderer 为页面级切换：两栏浏览主页（顶栏左上角小说切换器 NovelSwitcher——纯切换下拉、常显当前小说名 /「选择小说」占位、当前项高亮勾选、↑↓/Enter/Esc 键盘可达；**选中后紧随 NovelActions 管理操作组**——重命名 / 置顶 / 收藏 / 写作偏好 / 删除，未选中不渲染；行内右键与「⋯」菜单已退役，原 LibraryManager 弹层与 NovelListPanel 删除；顶栏「书库」入口进入独立整页 LibraryPage（全部小说列表，选中行下方展开同款操作组，与浏览页共用选中态，Esc / 返回回浏览页）；选中小说经 `electron/ui-state.ts` 的 `ui-state:get` / `ui-state:set-last-novel` 持久化到 userData/ui-state.json——启动先读书库与该记录，命中才自动选中、记录失效则清空；工作区为世界观·地点·角色·伏笔·大纲·文风结构树 + 右栏预览——伏笔组「伏笔」在角色与大纲之间（按埋设幕两级树：幕顺序对齐当前大纲树、未绑幕与归档旧幕伏笔归「未绑幕」组；组头与幕分组均可收起、会话内保持，点击伏笔叶右栏预览）；文风组「文风」在大纲之后（设定→规划→结构→写作素材），组头可整组收起（默认展开、会话内保持）且带「＋」新建入口（进入右栏新建文风态）、空组「（暂无文风）」占位、叶子禁用条目带「（已停用）」后缀，点击叶子右栏预览——角色与大纲分组可整组收起、角色组头「＋」进入右栏新建角色态，改选节点即退出）↔ 独立创作页（CreationFlow 挂载即发起会话，整页呈现、头部返回按钮终止 agent 返回书库；run_finished 后回浏览页刷新书库并选中新作）↔ 独立章节规划页（ChapterPlanFlow：幕节点卡「规划本幕章节」入口进入，`plan-chapters` 模式 spawn，与 CreationFlow 共用 useAgentSession 会话泵；本幕资料/会话导航与共享卡片流，活动/回答历史可回看，窄窗资料折叠、无新建小说阶段条；run_finished 后回浏览页刷新详情并保持选中该幕）↔ 独立大纲重生成页（OutlineRegenFlow：「大纲」组头刷新按钮 → OutlineRegenDialog 警示弹框——告知旧大纲与已生成章节将归档清空——确认后进入，`regen-outline` 模式 spawn，run_finished 后回浏览页刷新详情并重置选中——旧节点 ID 已降级失效）↔ 独立设置页（SettingsPage：左导航分类「模型设置 / 写作偏好 / 外观」+ 右设置项纵向铺开，返回按钮 / Esc 回浏览页，纯客户端不改库）。大纲浏览读 outlines 表当前版本节点——结构树按 parentId 建树（部▸/幕·/章），「大纲」组头切换钮可整组收起/展开（默认展开、会话内保持），部/幕节点可展开收起（Chevron 切换与节点选中解耦，默认全展开、会话内保持），点击节点右栏 OutlineNodeCard 展示该节点 summary 与 keyPlotPoints，幕卡对未规划幕显示「规划本幕章节」入口（已规划的幕隐藏 / 旧数据幕禁用并提示原因），章卡对无正文章显示「生成本章正文」入口、有正文章显示「重新生成」入口（write-chapter 内联会话由 PreviewPane 收口：目标章 id 记录生成态、各章入口禁用、run_finished 后刷新详情，卸载即 agent:stop——对齐角色润色订阅模式；重生成经 ChapterRegenDialog 弹框确认覆盖——告知旧正文不归档不可恢复与真实模型开销——后复用同一会话，进度区块与正文卡并存展示），有正文时正文卡展示约 N 字全文（详情 documents 按 chapterId 匹配、content 查询时读文件，缺失为 null 占位），历史数据（6 版迁移前入库）两列为 null 时展示空占位；章节点绑定登场角色时以「登场人物」区块展示（characterIds 经详情 characters 解析名字，未匹配兜底原 ID；未绑定的旧章不渲染）；已生成正文的章若其登场角色存在**影响本章**的迁移修订（当前或修改前已确认范围起始章序 ≤ 本章章序，且修改时间晚于正文生成时间），正文卡顶部给「登场角色的迁移计划已更新（名字 字段 第 N 条）——建议重新生成」提示（起始章更晚的迁移不会让早期章节显示过时、绑定归档旧版大纲的迁移不混入新版；只提示不自动重写——已生成正文为冻结产物）；本章涉及的伏笔以「伏笔」区块展示——详情 foreshadows 过滤登场（appearChapterId 命中本章）/ 回收（recoverChapterIds 含本章）两组（同一伏笔可两组各一条），服务角色 ID 经详情 characters 解析名字（未匹配兜底原 ID），逐条「[登场/回收] 表面行为 ⇢ 隐藏真相（注意度 N，服务：名字…）」、无则不渲染；角色节点右栏为**只读**角色卡（固定基准，无编辑入口）+「角色迁移」清单 → CharacterMigrationPanel（逐条展示序号 / 状态 / 修订版 / 字段 / 原值→目标值 / 章节区间 / 诱因 / 过渡描述，提供新增·编辑·确认生效·取消·复制为新草案（归档旧版方案重新绑定）；旧值只读由服务端派生、起止章下拉用当前大纲章列表、客户端预校验必填与起止顺序、服务端错误原样回显、成功刷新详情、取消零写入）；「＋」新建角色仍用 CharacterEditForm（空初始值，13 字段、7 必填校验、AI 润色回填，提交入库 version=1 即基准，提交后自动选中新角色）；伏笔节点右栏为全字段只读卡（表面行为 / 隐藏真相 / 注意度 / 回收状态中文 / 埋设幕名 / 登场章名（未绑定占位）/ 服务角色名 / 埋线方式 / 创作目的——幕/章/角色 ID 解析名字，未匹配兜底原 ID）+「编辑伏笔」入口 → ForeshadowEditForm（全字段含登场章下拉单选——选项为当前版本章节点「部/幕/章」名，可清空——与服务角色多选、注意度 1-10 整数与必填校验；提交经 query CLI `update-foreshadow` 直写库——完整卡转 patch：可选空=null 清空、回收章不入 patch 保留现值；成功刷新详情（伏笔 id 稳定选中不失效）、取消零副作用）；文风节点右栏为只读卡（名字 + 启用徽标「启用中/已停用」+ 内容全文 pre-wrap 滚动阅读，不展示 id）+「编辑文风」入口 → StyleEditForm（新建/编辑共用：名字与内容必填、内容软上限 20000 字符超限禁提交、启用开关；编辑态附「删除」confirm 确认；提交经 query CLI 三命令直写库，成功刷新详情、取消零副作用——新建成功自动选中新条目、删除成功重置选中）；大纲 JSON 产物已退役（大纲只入库，theme 存 novels 行）；GPU/sandbox 禁用开关**仅 WSL 检测命中时生效**（`/proc/version` 含 microsoft——WSL2 GPU 子进程启动即崩，禁用后软件渲染；真实桌面恢复硬件渲染与沙箱）；诊断钩子 `NOVEL_CLIENT_AUTOSTART=1`（renderer 自动打开创作覆盖层）/ `NOVEL_CLIENT_SELECT=<novelId>`（自动选中并预览）/ `NOVEL_CLIENT_SETTINGS=1`（自动打开设置页）/ `NOVEL_CLIENT_SCREENSHOT=<path>`（无头冒烟 / 截图存盘退出）/ `NOVEL_CLIENT_THEME=system|light|dark`（强制覆盖外观主题，仅显式设置时生效——无头双主题截图验证用）

## 客户端打包分发（electron-builder，2026-11-20）

`bun run dist`（根入口）= `build:agent` 编译全平台 agent 二进制 → electron-vite build（主/预加载/渲染三段 bundle 到 `out/`）→ electron-builder 打包，产物落 `apps/client/release/`（gitignore）。配置 `apps/client/electron-builder.yml`：

- **files 只带 `out/**`**——三段进程均经 electron-vite bundle，无运行时 node_modules，app.asar 约 41MB。
- **agent 二进制经 extraResources 随包**：`from: resources/bin/${os}-${arch}` → `to: bin`——electron-builder 宏按当前构建平台选暂存目录（`scripts/build-agent.ts` 产物，目录名 win/mac 为宏命名，见 shared `agent-bin.ts`）并**扁平**落安装包 `resources/bin/`（asar 内无法 exec 可执行文件）；可执行位在打包中保留，客户端 `electron/agent-bin.ts` 按该路径 spawn（见「Agent 接入与运行约定」）。
- **平台目标**：Linux=AppImage（`--dir` 出 `linux-unpacked/` 供冒烟）；Windows=zip（NSIS 安装器在 Linux 构建需 wine——`signAndEditExecutable: false` 只能跳过 rcedit，NSIS 自身仍需；正式安装包在 win/mac 机器构建时把 target 改回 nsis）；macOS=dmg 配置先行（需 mac 机器）。图标按用户指示暂缺，沿用 Electron 默认（electron-builder 警告不阻塞）。
- **打包态身份**：`apps/client/package.json` 的 `productName: novel-agent` 决定 Electron 应用名与 userData 目录名（缺省会回退 `@novel/client`——Linux 可执行名同理显式 `executableName`）；版本号与根对齐 1.0.0。
- **GPU/sandbox 条件化**：禁用开关仅在 WSL 检测（`/proc/version` 含 microsoft）命中时生效——WSL2 开发环境保持软件渲染可用，分发的安装包在真实桌面恢复正常硬件渲染与沙箱。

打包产物冒烟（WSL2 本机验证路径）：隔离 `XDG_CONFIG_HOME` 运行 `linux-unpacked/novel-agent`——浏览首屏 `library:list` 经打包态 query 二进制建库（user_version 迁移链）、`NOVEL_CLIENT_AUTOSTART` 创作会话经打包态 headless 二进制写 novels/workflow_instances 行、spawn 日志命中 `resources/bin/novel-headless`、截图有效、原用户配置零污染。win/darwin 产物仅验证结构与打包流程，运行验证待真机/CI。签名公证与自动更新为后续独立需求。
