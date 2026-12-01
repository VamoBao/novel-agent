# novel-agent

基于 Bun + TypeScript 构建的交互式小说创作 AI Agent 应用：通过类型 / 叙事视角 / 受众问答、世界观 / 角色 / 核心冲突的多轮收集确认、两级大纲（部→幕）生成确认完成小说前期设定；章节规划（章名 + 剧情概述）由幕节点入口逐幕手动发起；章节正文经写作模型按概述单轮生成，内容按「小说名 / 部 / 章」层级落盘为 Markdown 文件，数据库只留元数据并经 `document_id` 与文件绑定。全程按 UUIDv7 创作 ID 持久化到 SQLite。

项目为 Bun workspaces monorepo，包含三个工作区：

| 工作区 | 包名 | 说明 |
| --- | --- | --- |
| `apps/agent` | `@novel/agent` | 小说创作 CLI 应用（终端交互 + stdio JSON 协议模式 + 库查询管理入口） |
| `packages/shared` | `@novel/shared` | 双端共享的纯 zod 层：领域 schema / 展示视图 / 协议消息 / 查询契约，零运行时依赖 |
| `apps/client` | `@novel/client` | Electron 桌面客户端（electron-vite 三段式 + React，两栏浏览（顶栏切换/管理）+ 会话创作页） |

## 功能特性

- **多阶段创作工作流**：类型选择 → 叙事视角选择 → 受众推断（LLM 生成候选 + 用户多选）→ 世界观（ReAct Agent 多轮追问）→ 角色卡（逐字段「发散丰富 → 确认 → 保存」）→ 核心冲突 → 两级大纲（部→幕，结构强校验 + 确认循环）；叙事视角作为创作条件随大纲、章节规划与正文生成全程注入（正文要求叙述人称与信息范围不漂移）
- **主流程恢复**：新建小说、单幕章节规划、大纲重生成保留主步骤和确认产物；断连、超时或额度耗尽后可继续未完成流程，已建章节与角色不重复创建。客户端会话页与书库提供继续入口；失败子 Agent 从保存输入重跑，内部问答不续接
- **人机确认门**：世界观提交、角色卡整卡确认、大纲确认、章节规划确认均设用户确认环节，拒绝后按反馈修订重提
- **伏笔回收规划**：大纲伏笔必须安排一个或多个回收幕；章节规划获得完整大纲，优先处理本幕伏笔，再为新增伏笔安排回收。未规划后幕先定幕、规划时再定章；多幕回收逐步推进，最后计划幕收尾，难发现的伏笔可安排更长跨度
- **章节规划**：大纲确认入库后会话即收尾，章节规划由客户端幕节点「规划本幕章节」入口逐幕手动发起（推荐章节数量与概述，确认后幕下入库）
- **章节正文生成**：章节点「✍️ 生成本章正文」入口，由**写作模型**（与 Agent 会话模型解耦，可分别选择 OpenAI / DeepSeek / Claude 接口类型与自定义地址）依据世界观 / 登场角色状态与变化计划 / 所属部幕梗概 / 本章概述 / 全书章序前后章衔接（上一章正文）生成初稿，再经**校审模型**联合审校（内容约束 / 文风 / 章内自洽）与定点修订后入库（无确认门）
- **正文文件存储**：正文内容不进数据库，按层级落盘 `output/<小说名>-<创作ID前8位>/<部名>/<章名>.md`（可直接阅读编辑；同名小说经 ID 段去重不共享文件夹），SQLite `documents` 表只留 `file_path` 元数据与字数，章节点经 `document_id` 绑定；小说改名/删除联动迁移/清理文件
- **大纲重生成**：「📖 大纲」组头刷新入口——幕数/部数表单 → 新版本大纲预览确认 → 版本切换入库（旧版与旧章归档为历史版本）
- **角色管理**：浏览页编辑 / 新增角色（13 字段表单 + 必填校验 + AI 润色回填），编辑经版本化更新（旧卡快照归档 `character_versions`，主行 ID 稳定）
- **SQLite 持久化**：小说、世界观、角色基准与迁移、大纲、正文元数据、地点、伏笔、文风及流程缓存按外键关联；领域主键为应用层生成的 UUIDv7；schema 以 `PRAGMA user_version` 版本化增量迁移（当前 28，包含分层恢复的运行实例表与 Token 用量账本）
- **双运行模式**：终端交互模式（CLI）与 stdio JSON 行协议模式（`headless`，支持新建小说 / 单幕章节规划 / 大纲重生成 / 角色润色 / 章节正文生成，以及按运行标识恢复）
- **库查询与管理**：一次性查询 CLI（`query.ts`）：`list` / `get`（含世界观 + 角色 + 大纲节点 + 章节正文）查询 + `rename` / `pin` / `unpin` / `favorite` / `unfavorite` / `delete` / `add-character` / `update-character` 管理
- **Electron 客户端**：两栏浏览主页（顶栏左上角下拉切换小说 + 书库管理弹层（重命名 / 置顶 / 收藏 / 写作偏好 / 删除——删除需输入小说名强确认），结构树 / 预览分栏）↔ 独立创作页 / 章节规划页 / 大纲重生成页，正文与润色走内联会话；「⚙️ 设置」弹窗配置两族模型（Agent / 写作模型，各含接口类型下拉框），存 userData 明文 JSON、优先级高于 `.env`，保存后下一次会话生效（agent 子进程仍经环境变量注入读取，零协议改动）
- **产物落盘**：大纲按创作 ID 保存为 `output/<id>.json`（留存与 theme 读取）；章节正文为上述 Markdown 层级文件（人类可直接阅读编辑）

## 技术栈

- 运行时：Bun 1.4（`bun.lock` 锁定依赖）
- 语言：TypeScript 6（`strict`、`noUncheckedIndexedAccess` 等严格选项）
- LLM 接入：Vercel AI SDK 7（`ai`）+ 官方 `@ai-sdk/openai` / `@ai-sdk/deepseek` / `@ai-sdk/anthropic`（Agent 会话与写作模型各自按接口类型选择 provider），工具参数 schema 用 zod 4
- 数据库：SQLite（Bun 内置 `bun:sqlite`）
- 桌面端：Electron + electron-vite + React
- 静态检查：ESLint 10 + typescript-eslint 8（扁平配置）
- 测试：Bun 内置测试运行器（`bun:test`）

## 快速开始

### 环境要求

- [Bun](https://bun.com) 1.4+
- 模型服务 API Key（Agent 会话与正文校验使用）：OpenAI / DeepSeek / Claude 任一，接口类型、模型名与 Base URL 均可配置
- 写作模型服务（可选，章节正文生成时才需要）：同样是上述三家之一，可与 Agent 用不同厂商

### 安装与配置

```bash
bun install
cp .env.example .env   # 编辑 .env，填入 AGENT_MODEL_API_KEY；
                       # 接口类型 AGENT_MODEL_PROVIDER（openai / deepseek / claude）留空按地址迁移；
                       # 接入其他服务时填 AGENT_MODEL_NAME / AGENT_MODEL_BASE_URL；
                       # 可选 WRITING_MODEL_* 四项配置独立写作模型
```

### 运行

```bash
# 终端交互模式（CLI 主入口）
bun run dev

# 协议模式（stdio JSON 行协议，供宿主进程 spawn）
bun run headless

# Electron 客户端（内部 spawn 协议模式 agent + 库查询 CLI）
bun run dev:client
```

## 常用命令

| 用途 | 命令 |
| --- | --- |
| 安装依赖 | `bun install` |
| 运行入口（CLI） | `bun run dev` |
| 恢复主流程 | `bun run dev resume <runId>` |
| 查询未完成流程 | `bun run apps/agent/src/query.ts list-runs [novelId]` |
| 协议模式运行 | `bun run headless` |
| Electron 客户端 | `bun run dev:client` |
| 类型检查 | `bun run typecheck` |
| Lint 检查 | `bun run lint` |
| 单元测试 | `bun run test` |
| 库查询 / 管理 | `bun run apps/agent/src/query.ts list`（或 `get <novelId>` / `rename` / `pin` / `unpin` / `favorite` / `unfavorite` / `delete` / `add-character` / `update-character`，stdout 单行 JSON） |

## 环境变量

模型配置有三个来源，优先级：客户端设置（`userData/settings.json`，⚙️ 弹窗维护）> 根目录 `.env` > 继承的环境变量。`.env` 与环境变量字段如下（参考 `.env.example`）：

| 变量 | 必填 | 说明 | 默认值 |
| --- | --- | --- | --- |
| `AGENT_MODEL_PROVIDER` | 否 | Agent 接口类型（`openai` / `deepseek` / `claude`） | 按有效地址迁移（见下） |
| `AGENT_MODEL_API_KEY` | 是* | Agent API Key（所有会话与正文校验） | — |
| `AGENT_MODEL_NAME` | 否 | Agent 会话模型名（`openai` / `claude` 无默认值，需填写） | `deepseek-flash`（仅 DeepSeek） |
| `AGENT_MODEL_BASE_URL` | 否 | Agent 接口 Base URL | 按接口类型取官方默认（见下） |
| `WRITING_MODEL_PROVIDER` | 否 | 独立写作模型接口类型（同上三选） | 按有效地址迁移（默认 `openai`） |
| `WRITING_MODEL_NAME` | 否 | 独立写作模型名（正文生成专用） | — |
| `WRITING_MODEL_API_KEY` | 否 | 独立写作模型 API Key | — |
| `WRITING_MODEL_BASE_URL` | 否 | 独立写作模型接口 Base URL | — |
| `NOVEL_CHAPTER_LENGTH_MIN` | 否 | 章节篇幅下限（字，系统级默认） | `2000` |
| `NOVEL_CHAPTER_LENGTH_MAX` | 否 | 章节篇幅上限（字，系统级默认） | `3000` |
| `NOVEL_STYLE_PASS_SCORE` | 否 | 文风相似度合格线（系统级默认） | `80` |
| `NOVEL_DB_PATH` | 否 | SQLite 库文件路径 | `data/novel.db` |
| `NOVEL_OUTPUT_DIR` | 否 | 产物输出目录 | `output` |

\* 三处来源任一配置即可；客户端「⚙️ 设置」的 Agent 组支持**接口类型下拉框** + API Key + 模型名 + Base URL，保存后下一次会话生效。接入其他服务时填写对应模型名与地址（例如 `https://api.example.com/v1`）；自定义地址必须支持所选接口协议。所选服务与模型需支持工具调用及 JSON 输出。

**接口类型（provider）**决定调用哪家官方 SDK 与协议，Agent 与写作模型各自独立选择：

| 选项 | SDK | 接口 | Base URL 留空时的默认地址 |
| --- | --- | --- | --- |
| `openai` | `@ai-sdk/openai` | Chat Completions（`chat(model)`） | `https://api.openai.com/v1` |
| `deepseek` | `@ai-sdk/deepseek` | DeepSeek Chat（含 JSON 输出指令注入） | `https://api.deepseek.com` |
| `claude` | `@ai-sdk/anthropic` | Anthropic Messages | `https://api.anthropic.com/v1` |

留空时按**有效地址**迁移：DeepSeek 官方地址用 `deepseek`，其余现有 OpenAI 兼容地址用 `openai`（Agent 地址留空沿用 DeepSeek 官方默认，独立写作默认 `openai`）；自定义 DeepSeek 代理请显式选择 `deepseek`。填了非法值启动即报错，不会静默换协议。

编辑某组模型的 Key、模型名或 Base URL 时，会一并保存该组当前显示的接口类型；仅修改外观或写作偏好时，保留接口类型的环境配置优先级。

旧 `DEEPSEEK_API_KEY` / `DEEPSEEK_MODEL_NAME` 仍可使用；同一来源内优先使用 `AGENT_MODEL_*`，不同来源仍按上述优先级逐字段解析。历史客户端 `deepseek` 设置组读取时迁移为 `agentModel`，新组已存在时以新组为准。

写作模型三项（模型名 / Key / Base URL）需同时配置才启用；任一未配置时正文生成回落到 Agent 模型。审校模型（`REVIEW_MODEL_*` 三项）同样需同时配置才启用，启用后章节正文三段审校走独立校审模型，任一未配置时回落 Agent 模型。

写作偏好（章节篇幅范围与文风合格线）按「小说级 > 系统级 > 内置默认」解析：系统级在客户端「⚙️ 设置 → 写作偏好（默认）」维护（亦可经上述三个 `NOVEL_*` 变量配置，优先级同模型配置），内置默认为篇幅 2000~3000 字、合格线 80 分；单本小说在顶栏书库管理弹层的「写作偏好」单独覆盖，留空项回落系统设置。

## 数据存储

- **SQLite**（默认 `data/novel.db`）：领域数据按 UUIDv7 创作 ID 外键关联——`novels`（小说信息与置顶/收藏标记）、`worldviews`（1:1）、`characters`（1:N，版本化编辑）、`character_versions`（角色历史快照）、`outlines`（大纲树，部/幕/章三级、多版本、内容随节点入库，`document_id` 绑定正文）、`documents`（章节正文元数据：`file_path` + 字数，一章一份）、`locations`（层级位置，数据层先行）、`foreshadows`（伏笔，完整 CRUD 与回收状态流转，数据层先行）
- **流程缓存**：同一 SQLite 库内的 `workflow_runs` / `workflow_steps` / `agent_message_traces` 保存运行状态、主步骤结果及 AI SDK 原生 `ModelMessage[]`（含工具调用/结果，system 单独保存）。删除小说同步清理缓存；正文生成与角色润色暂不支持恢复
- **正文文件**：`output/<小说名>-<创作ID前8位>/<部名>/<章名>.md`——人类可直接阅读编辑，客户端预览即读此文件；数据库经章节点 `document_id` → `documents.file_path` 与文件绑定
- **大纲产物**：`output/<id>.json`（仅供留存与主题读取，浏览已切换为读 outlines 表）
- **本地查库辅助**：`docker-compose.yaml` 提供 sqlite-web 网页查看 `data/novel.db`（宿主 8081 端口，非应用运行时依赖）：

  ```bash
  docker compose up -d
  ```

## 更多文档

- [AGENTS.md](AGENTS.md)——Agent 工作流入口（项目结构、约定与状态文档指引）
- [ARCHITECTURE.md](ARCHITECTURE.md)——项目级架构蓝图（分层结构、依赖边界、关键约定）
- [PROGRESS.md](PROGRESS.md)——进度与已知 Bug
- [DECISIONS.md](DECISIONS.md)——重大决策记录
- `apps/agent/src/workflows/`——工作流模块级架构与进度文档
- `docs/`——需求 / 提交 / 修 Bug 三份工作流指引；`docs/superpowers/specs/` 存放前期设计规格
