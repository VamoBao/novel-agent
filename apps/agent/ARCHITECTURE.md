# Agent 运行时架构

[根架构索引](../../ARCHITECTURE.md) · [工作流编排](src/workflows/ARCHITECTURE.md) · [Electron 客户端](../client/ARCHITECTURE.md) · [共享契约](../../packages/shared/ARCHITECTURE.md)

本文件覆盖 `apps/agent` 的运行时分层、目录与模块边界、模型与环境配置、SQLite 数据层、诊断与恢复接缝。四条可恢复工作流、子 Agent 协作与阶段契约见 [工作流架构](src/workflows/ARCHITECTURE.md)，本文件不重复。

## 登场存储与恢复

`db.ts` 的 v31 建库及升级共用 `CAST_SQL`。升级只删除 `outlines.character_ids`，保留伏笔的服务角色列、旧章和已有正文。`chapter_characters` 的章与角色组合唯一，章内排序唯一，章删除级联清理，归档保留。`OutlineStore` 在事务中检查当前幕、章、所属小说、版本、角色和作用，按 sort 读回名单。`CharacterStore.commitPlanned` 在同一事务写基准卡和 `planned_characters` 映射，以根实例和临时编号定位。明确沿用已有卡时只提交映射。

v32 新增 `outline_character_aliases`，以小说、大纲版本及作者归并的称谓为键，记录目标角色 ID。新建和换版随大纲事务写入，查询按同书同版取回规范姓名。冲突改名时，`CharacterStore.approveName` 将 `planned_character_names` 的决定与受影响的规划节点、小说简介和主题同事务提交。

## 分层与目录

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
│                         #   / add-character——新增只读基准角色卡，同书姓名唯一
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
│   │                       #   姓名按 JS trim 去首尾空白，非空且同书唯一。addCharacter 在 immediate 事务内
│   │                       #   查重并插入，冲突抛 DuplicateCharacterNameError，手动新增与自动建卡均经此入口。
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
```

## 依赖边界

- `providers/`：最底层，不依赖其他 src 目录
- `@novel/shared`（packages/shared）：纯 zod schema 包，不依赖任何工作区；apps/agent 各层经 `workspace:*` 依赖引用
- `cli/`：终端输入原语，依赖 node 内置与 `ui/aborted`（中止异常）
- `ui/`：交互通道层（UiChannel 接口与实现），依赖 `cli/`（终端原语）与 `@novel/shared`（视图类型）；业务层不得绕过通道直接触碰 `cli/prompt` 或 console 输出（ESLint 边界规则强制）
- `state/`：依赖 `@novel/shared`（schema 与纯函数类型）；migration-store 复用 character-store / outline-store 的读取（同库同连接）
- `tools/`：依赖 `cli/`（ask-user 需要读用户输入）
- `agents/`：依赖 `providers/`（模型实例）
- `workflows/`：依赖 `agents/ + tools/ + ui/ + state/ + @novel/shared + output/ + cli/ + providers/`，业务编排所在层（模块内部职责与数据流详见 [工作流架构](src/workflows/ARCHITECTURE.md)）
- 任何下层不得反向依赖上层；`apps/agent/src/index.ts` 仅依赖 `workflows/ + cli/`

## 工作流总览

可恢复流程只有四条，编排、阶段推进、确认门与恢复细节统一在 [工作流架构](src/workflows/ARCHITECTURE.md)：

- 新建小说 `create`：`src/workflows/create-novel.ts`
- 单幕章节规划 `plan-chapters`：`src/workflows/plan-act-chapters.ts`
- 大纲重新生成 `regen-outline`：`src/workflows/regen-outline.ts`
- 角色 AI 润色 `polish-character`：`src/workflows/agents/character-polish-agent/index.ts`

章节正文生成与联合审校（`write-chapter`）没有根运行实例，按 `chapter-writing-agent` 自己的恢复边界处理，见该模块 PROGRESS。

## ReAct 终态工具模式（src/agents/react.ts）

- `runReactAgent` 封装 `generateText({ tools, stopWhen })`
- 调用方定义携带 zod schema 的「终态工具」（submit_worldview / save_outline），execute 闭包记录结果
- 停止策略：终态工具都内含用户最终确认、可能被拒需继续修订，一律不设 stopTool，靠 `isDone` 判定 + maxSteps 兜底（hasToolCall 在工具被调用时无条件停止，无法表达「提交被拒需继续」）
- 续跑机制：传入 `isDone` 后，循环自然结束但终态未达成时（弱模型偶发「宣告调用工具却只输出文本」），自动注入提醒消息并携带完整对话历史续跑（默认 1 次）
- 优点：结果天然过 schema 校验；无需解析 toolResults 结构

## 运行配置与环境变量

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

## SQLite 数据层

- SQLite：Bun 内置 `bun:sqlite`，各 store 共享默认连接（懒加载单例），`PRAGMA foreign_keys=ON` 按连接开启。**跨进程并发约定**（agent 会话写库 / 查询 CLI 子进程同时打开库）：所有连接统一 `PRAGMA busy_timeout=5000`（短锁冲突等待重试，而非默认 0 立即抛 database is locked）；`journal_mode` 与 `user_version` 的写入仅在真正需要时执行（幂等读检查 / 只在迁移分支内写）——版本匹配的纯浏览打开是零写操作，WAL 下读连接与写连接天然共存。所有业务表主键均为应用层生成的 **UUIDv7**（时间有序，索引友好）：`novels`（小说信息，1 的根，`pinned` / `favorite` 为书库管理标记，置顶优先排序、收藏星标不影响排序；`chapter_length_min` / `chapter_length_max` 为写作偏好**小说级覆盖**两可空列（19→20 增量迁移，NULL=未设置——正文生成按「小说级 > 系统设置 > 内置默认」解析生效值；`style_pass_score` 已在 28→29 迁移删除））；`characters` 与 characterSchema 对应（1:N，自增序 + `novel_id` 外键索引，`version` / `updated_at` 为历史元数据），创作流确认后入库 version=1 即**固定基准**——基准卡只增不改（`updateCharacter` 已退役、IPC/preload 删除、CLI 命令显式拒绝、客户端角色卡只读），人物变化一律经 `character_migrations` 表达；`character_versions` 为角色历史版本快照表（`character_id` / `novel_id` 外键 + 索引，`version` 记编辑前版本号、`character` 存整卡 JSON 文本）——运行期不再写入，仅供 18→19 升级导入与追溯；`character_migrations`（角色迁移，一行一个角色的一个字段变化：`migrate_field` 受控字段路径（历史读取覆盖全部叶子字段；新增、编辑与确认禁止姓名，应用层校验）、`old_value` 服务端派生只读、`new_value` 目标值（新增一律非空，清空可选字段经编辑 patch）、`start_chapter_id` / `end_chapter_id` 区间（结束章 NULL = 开放区间）、`trigger` / `transition_guidance` 创作计划文本（确认时必填）、`sequence` 同角色内原子分配不复用、`revision` 每次编辑或状态变更递增、`status` CHECK 草案/已确认/已取消（草案与取消项不参与角色状态解析）、`outline_version` 绑定的**全书大纲版本**（取章所在树根节点 version，非章节点自身 version；未绑定草案可空）、`group_id` 同次历史编辑的字段差异关联）；`character_migration_versions`（迁移修订快照，`migration_id` / `novel_id` 外键 + 索引，每次编辑或状态变更前整行 JSON 归档，与角色卡历史表区分）；`worldviews`（1:1，`novel_id` 唯一外键，upsert 覆盖更新，`taboos` 数组存 JSON 文本）；`outlines`（大纲树，`parent_id` 自引用外键 + `novel_id` 外键索引，`type` CHECK 部/幕/章——部/幕为大纲阶段两级，章为章节规划段在幕下批量创建；**内容随节点入库**：`summary` 为部/幕梗概与章剧情概述、`key_plot_points` 为幕级关键情节点（JSON 文本列，仅幕节点携带，schema refine 强约束），供写作期按幕内容生成章节、按章概述写正文；`chapter_characters` 保存章级角色引用与本章作用；`status` CHECK 计划中/写作中/写作完成/已废弃，同节点多版本行并存 `version`+`is_current_version`，部分唯一表达式索引 `(novel_id, COALESCE(parent_id,''), sort) WHERE is_current_version=1` 保证同父级下当前版本 sort 唯一——根节点 parent 为 NULL，SQLite 唯一索引视 NULL 互异故 COALESCE 归一；大纲确认后经 `saveOutlineTree` 整树事务入库，重复保存被唯一索引拒绝；章节规划确认后经 `saveChapters` 幕下事务批量建章（父级须为幕且同小说，同一幕重复保存同样被唯一索引拒绝），各章登场角色绑定经 `setChapterCharacters` 单事务批量回填（置于新增角色自动建卡之后——绑定前名单中全部角色已入库、ID 必然存在）；当前版本切换由调用方先降级旧版再提升新版，`document_id` 为章节正文绑定回写列——documents 表已落地，由 `saveChapterDocument` 入库事务同指针写并置 status=completed，列上外键因 SQLite 不支持 ALTER 补加而由事务与 documents.chapter_id 外键共同保证一致性）；`documents`（章节正文元数据，一章一份：`chapter_id` 唯一外键挂 outlines 章节点、`file_path` 正文文件**绝对路径**——**内容存文件系统** `<输出目录>/<小说ID>/<部名>/<章名>.md`（顶层即创作 ID，sanitize 段清理，同名章冲突 -N 后缀；历史旧行可能存相对路径，读取层经 resolveArtifactPath 兼容解析、24→25 迁移已按 output 根存量绝对化）、`word_count` 不含空白字符字数（入库时计算）——`saveChapterDocument` 单事务「插元数据 + 回写章节点 document_id + status=completed」，重复保存被唯一索引拒绝；deleteNovel 级联时先于 outlines 删元数据行并逐文件清理；小说 rename 零文件联动（ID 文件夹与名字无关）；10→11 迁移把存量 content 内联按「小说名-ID」层级落文件）；`locations`（小说世界的地理位置，`parent_id` 自引用外键成层级（城市→大陆）+ `novel_id` 外键索引，`description` 一句话定位、坐标 `x`/`y` REAL、图层 `layer` 自由文本（天上/地面/地底等）、`population` 可空非负整数——x/y/layer/population 均可空（12→13 放宽：自动入库只产生「名字+定位」，地图向坐标留给未来地图功能编辑）——**创作流采集已接入**（大纲与章节规划确认后经 `location-intake.ts` 确定性入库），查询 CLI 已读（novelDetail.locations → 客户端结构树地点组））；`foreshadows`（伏笔，`novel_id` 外键索引：`surface_action` 表面行为 / `hidden_truth` 隐藏的真相必填，`attention_level` CHECK 1-10 读者注意度（1 易发现→10 难发现），`recovery_status` CHECK 枚举 unrecovered/partial/recovered 默认未回收，埋线方式 / 创作目的可选，`appear_chapter_id` 出现章节为可空裸列（chapter 节点写作期落地后补约束，先例 document_id），`act_node_id` 埋设幕节点与 `recover_act_node_id` 回收幕节点同为可空裸列（大纲阶段挂幕，章节规划按幕圈定回传「未绑登场章」与「待回收」伏笔并分别绑定登场/回收章；SQLite 不支持 ALTER 补外键，一致性由写入方保证，先例 outlines.document_id），`recover_chapter_ids` 回收章节 / `character_ids` 服务角色存 JSON 文本多值——完整 CRUD 支持回收状态流转，服务角色应用层校验同小说——**创作流采集与回收规划均已接入**（大纲确认挂幕与回收幕、章节规划绑定登场与回收章、编辑表单手动规划回收章），客户端浏览 UI 为后续需求）；`style_references`（参考文风，`novel_id` 外键索引：`name` 名字 / `content` 文本内容必填——**内容直接进库不落文件**（文风是喂给 LLM 的素材而非人类阅读产物、体量小而恒定、每次生成正文全量注入无懒加载空间，决策见 DECISIONS），`enabled` CHECK 0/1 启用开关默认启用——生成正文只注入启用条目——**客户端结构树「文风」组与 query CLI 三命令（add-style / update-style / delete-style）已接入**（不走创作流、无确认门，编辑表单直写库；小说改名零联动、删除随 deleteNovel 级联））；`plot_directions` 与 `outline_plot_sources`（见下文）。schema 变更用 `PRAGMA user_version` 版本号管理（当前 34）：**4→5 起 client 书库已投产，仅做保数据的 ALTER 增量迁移**（4→5 为 novels 增列 pinned / favorite；5→6 为 outlines 增列 summary / key_plot_points，旧行留 NULL 不回填；6→7 为纯新增 locations 表、7→8 为纯新增 foreshadows 表，均由 CREATE TABLE IF NOT EXISTS 幂等落地；8→9 为 characters 增列 version（ALTER，DEFAULT 1 旧行不回填）+ 新增 character_versions 快照表、9→10 为纯新增 documents 表（均由 CREATE TABLE IF NOT EXISTS 幂等落地）、10→11 为 documents 去 content 列改文件存储（存量行 content 先按层级落文件再 DROP 列，file_path 回填）；11→12 为 foreshadows 增列 act_node_id（守卫 `version >= 8 && version <= 11`——foreshadows 表自 v8 起已存在，8~11 的库都持无此列的旧表形态，CREATE TABLE IF NOT EXISTS 对其不生效，故守卫须覆盖整段而非仅 version === 11）；12→13 为 locations 表重建迁移——放宽 x/y/layer 可空 + 新增 description 列（SQLite 无法 ALTER 放宽 NOT NULL，按官方重建流程：FK 关闭 → 改名旧表 → 建新表 → 拷数据 → 删旧表 → FK 重开，自引用外键下拷贝顺序无关化；守卫 `version >= 7 && version <= 12`，表异常缺失时跳过重建由基线 DDL 直建新形态）；13→14 为 foreshadows 增列 recover_act_node_id（守卫 `version >= 8 && version <= 13`，表异常缺失时跳过由基线 DDL 直建，同 11→12 先例）；14→15 为纯新增 style_references 表（CREATE TABLE IF NOT EXISTS 幂等落地，无 ALTER，同 9→10 先例）；15→16 为 novels 增列 genre / audience / core_conflict（创作条件直接绑定小说，补列与版本号在 immediate 事务中原子提交、取得写锁后复查版本防并发重复迁移，段内显式写 16 供链式直升继续）；16→17 为 outlines 增列 character_ids（登场角色绑定，补列与版本同事务提交，表缺失或列已存在时只写版本标记）；17→18 为 characters 增列 updated_at（角色卡最近更新时间，补列后回填「最新编辑快照时间，从未编辑则取 created_at」——存量数据语义即末次变更时刻；段内显式写 18 供链式直升继续）；18→19 为固定角色基准与角色迁移——新增 character_migrations 与 character_migration_versions 两表（幂等建表），并在**同一 immediate 事务**内完成「version>1 的角色从 character_versions 第 1 版快照恢复基准写入主行（id / novel_id / created_at / version / updated_at 稳定）+ 沿『快照版本升序 + 当前卡』变化链逐字段比较，改动项各建一条 draft 迁移（同次编辑的多个字段共用 group_id，未改字段不建迁移；历史草案不猜测起始章 / 结束章 / 诱因 / 过渡过程）」；找不到或校验不过第一版时**抛错回滚**（绝不把当前卡冒充第一版），建表 / 恢复 / 导入与版本推进原子提交、导入前复查迁移表为空保证重复打开不重复导入；旧正文文件与章节不被改写；19→20 为 novels 增列写作偏好三列（chapter_length_min / chapter_length_max / style_pass_score——小说级覆盖，NULL=未设置即「跟随系统设置」语义、不回填；补列与版本同 immediate 事务原子提交、锁内复查防并发，表缺失或列已存在时只写版本标记，段内显式写 20 供链式直升继续）；20→21 为 novels 增列 narrative_pov（叙事视角创作条件，NULL=未采集——历史小说与大纲重生成按缺省省略；同款 immediate 事务补列 + 锁内复查 + 段内显式写 21）；21→22 为纯新增三张旧运行缓存表（v26 退役，仅保留迁移链）；22→23 为 foreshadows 增列 recover_act_node_ids JSON 数组与 edit_revision（旧单幕迁单元素数组）；23→24 为 novels 增列 theme（大纲主题——大纲 JSON 产物退役后随确认回填，NULL=未采集）；24→25 为 documents.file_path 存量绝对化（相对路径以 output 根 resolve 成绝对路径回填、已是绝对路径跳过，读取层对未迁移相对行保留兼容解析）；25→26 为建 `workflow_instances` 并删除三张旧运行表（旧运行记录全部舍弃、业务数据与正文文件完整保留）；26→27 为纯新增 `llm_token_usage` 用量账本（2026-11-30）；27→28 为放宽 `idx_workflow_instances_root_target`（谓词加 `AND kind != 'polish-character'`，允许同小说并存多个未完成润色根；DROP 后按基线 DDL 重建，只放宽不收紧）；迁移分支按版本链式逐级补列——每段显式写各自目标版本号（非 SCHEMA_VERSION），否则链式直升时后续段会被短路——每段以来源版本守卫（`version === 4` / `version <= 5`），已是目标形态的段不重放，否则重复 ALTER 报 duplicate column），DROP 重建仅保留给开发期旧库（<4），高于当前受支持版本的数据库拒绝打开。NovelState 保留内存接口，由持久化主步骤结果在恢复时重建；整本删除（书库管理）由 `deleteNovel` 单事务级联清各表（outlines / locations 自引用树单语句整删；character_migration_versions 先于 character_migrations、character_migrations 与 character_versions 先于 characters 删除——migration_id / character_id 外键约束；style_references 无文件联动直接随级联清理）并由查询入口逐文件清理正文产物与历史大纲 JSON 残留（`outlineFilePath`）

### 剧情版本存储

- `state/plot-version-migration.ts` 在 v33 → v34 事务中将已有剧情迁为第 1 版，保留原文和时间。用工作流的建树节点记录匹配各版大纲。缺少证据时保留升级基线，快照内容不一致时标为未知。新建流程的剧情交付凭据必须指向本书，结构无效、跨书或缺少正式记录时回滚迁移。
- `PlotDirectionStore` 按小说追加版本。新建流程只核对第 1 版，书库保存持写锁核对剧情和大纲版本。空基版首存要求创建已结束且无确认缺行，插入第 1 版并保留原大纲来源，历史缺失来源登记 unknown。`outline_plot_sources` 按小说和大纲版本关联同书剧情，整书删除级联清理。
- `query get` 用同一次读事务获取当前版本和对应的工作流状态。旧书未采集剧情时通过 `outlineRecovery` 返回大纲恢复状态。历史、单版读取与保存采用 stdin JSON。重生成可携带预期版本和确认替换的任务 ID。headless 会话收尾解除 stdin 对事件循环的保活。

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

## 小说创作条件持久化

`packages/shared/src/novel.ts` 定义四项可空创作条件与部分更新契约。NovelStore 负责字段校验和 JSON 编解码。数据库 15→16 补 genre / audience / core_conflict 三列，20→21 补 narrative_pov 列，历史 NULL 表示未填写。书库选中小说后默认打开「小说信息」，由 `NovelInfo` 展示详情并通过 IPC 和 `set-novel-creation-params` 保存编辑字段。创建流程在生成大纲前重新读取小说行，大纲重生成同样读取库内现值。

## 角色迁移修改与回归边界（2026-10-14）

- `migration-store.saveMigration` 以 immediate 事务承载表单新建/编辑及可选确认；嵌套存取产生的主行、序号分配与修订快照一起提交或回滚。已确认编辑重新校验完整确认条件并保持状态，不重复确认。
- 确认或编辑已确认迁移后，在提交前校验同字段整条旧值链。插入/重排/改绑大纲版本改变下游依据时拒绝并回滚，不自动改写已确认计划；跨版本编辑同时检查来源链与目标链。
- 详情增加 `migrationVersions`：被修改前的迁移状态与修改发生时间。客户端陈旧提示使用正文生成后发生的修订，取当前确认范围与旧确认范围并集；取消或后移仍提示旧影响范围，重生成后提示消失。历史载荷缺省空列表。
- `CharacterMigrationPanel` 区分新建/编辑状态；复制只提供初始内容，保存创建新行且不修改源记录。表单统一经 `save-migration` CLI 与 `library:saveMigration` IPC 提交，确认失败零写入。
- v18 升级缺少历史表时检查是否有 version>1 角色；有则报出角色 ID 并回滚，不将当前编辑卡视为基准。
- `happy-dom` 是客户端测试开发依赖，交互测试运行真实 React + DOM 并接真实 SQLite；定向入口 `bun run test:character-migrations`，完整回归矩阵见 [角色迁移测试流程](../../docs/character-migration-testing.md)。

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

## 运行恢复接缝

剧情走向的 CLI 暂存与协议 v10 应答一并传递描述和表单。切换方式、撤回或重试会丢弃未暂存输入时，CLI 先征求确认。模型响应通过 SDK 校验后若仍违反业务约束，工作流以 `ModelOutputError` 标记 `llm error`。

运行实例存储、阶段原语、根调度与取消语义的完整设计在 [工作流架构](src/workflows/ARCHITECTURE.md) 的「Workflow 与 Agent 循环分层恢复」节，此处只记与 agent 运行时直接相关的边界：

- `WorkflowInstanceStore` 与 `NovelStore.database` 共用同一 SQLite 连接。25→26 迁移在 immediate 事务内建 `workflow_instances` 并删除 `workflow_runs` / `workflow_steps` / `agent_message_traces`，旧运行记录全部舍弃、业务数据保留。
- 执行权只在根；用户主动取消（CLI Ctrl+C/Ctrl+D、stdin EOF、Electron stop/SIGTERM）保持 pending 且不写 failure，程序或模型故障由 `failChain` 标记异常节点与待定祖先。ReAct 从最后一次完整轮次恢复。
- Electron 停止时先关闭 agent 的 stdin，等待取消收尾释放根锁；CLI 收到 SIGINT 时结束正在等待的读取。
- 正文生成（`write-chapter`）的模型生成 / 审校 / 补丁 / 落盘恢复仍是独立待办，见 [chapter-writing-agent PROGRESS](src/workflows/agents/chapter-writing-agent/PROGRESS.md)。角色润色已接入 `runWorkflow`（`src/workflows/agents/character-polish-agent/index.ts:74`），不再单独缺持久化。

## 正文模型诊断与缓存（2026-11-26）

初稿在 Claude 请求上沿用默认缓存设置。联合审校的静态资料和当前稿分成两个消息块，Claude 显式断点在静态资料末尾。其他 provider 依其前缀缓存机制处理。补丁请求只带本轮问题、授权段及相关证据、邻段和必要创作资料。

`onUsage` 上报初稿、段落补丁和联合审校的模型、轮次、输入输出 token、缓存读写计数和 API 耗时。缺失计数记 null。headless 通过 stderr 记录 `chapter-writing-usage`；日志仅含诊断元数据。线上缓存、费用及文学质量以实际回放为准。

## 附：deepseek-flash 归一化

- deepseek-flash 对主角归一化存在改写漂移，已通过「强约束 prompt + 用户确认门」缓解（见 DECISIONS）
