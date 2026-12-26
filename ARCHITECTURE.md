# 架构文档索引

novel-agent 是 Bun workspace monorepo：Electron 客户端（`apps/client`）经 stdio 驱动终端 Agent（`apps/agent`），两端只共享 `packages/shared` 的 zod 契约；业务数据落单个 SQLite 库，大纲与正文产物写入可配置输出目录。

本文件是项目架构文档的目录索引，只保留跨模块地图与文档入口。模块分层、目录树、数据表与配置细节在对应模块文档维护；改代码前先按「文档目录」进入对应文档。

## 角色身份与登场名单（2026-12-11）

[共享引用与协议](packages/shared/ARCHITECTURE.md#角色引用) → [三个规划入口](apps/agent/src/workflows/ARCHITECTURE.md#规划中的角色身份) → [SQLite v32](apps/agent/ARCHITECTURE.md#登场存储与恢复) → [确认与章卡](apps/client/ARCHITECTURE.md#角色归并与章卡)。正文与校审使用同一份有序名单。详见[缺陷 3b 规格](docs/superpowers/specs/2026-12-11-chapter-character-identity-design.md)。

## 剧情走向版本管理（2026-12-13）

[共享契约](packages/shared/ARCHITECTURE.md#剧情版本契约) · [SQLite 数据层](apps/agent/ARCHITECTURE.md#剧情版本存储) · [大纲生成依据](apps/agent/src/workflows/ARCHITECTURE.md#大纲生成依据) · [书库编辑](apps/client/ARCHITECTURE.md#剧情走向与大纲提示)

新建时可填写、生成或[跳过剧情走向](docs/superpowers/specs/2026-12-26-skip-plot-direction-design.md)。跳过后大纲不注入剧情，书库保留入口可补填第 1 版，后续编辑追加独立版本。每版大纲关联其生成时采用的剧情，旧大纲及章节正文随换版归档。[设计规格](docs/superpowers/specs/2026-12-13-plot-direction-versions-design.md) · [实施与验收](docs/superpowers/plans/2026-12-13-plot-direction-versions.md)

## 文档目录

| 文档 | 覆盖范围 |
| --- | --- |
| [Agent 运行时](apps/agent/ARCHITECTURE.md) | 分层与目录、依赖边界、ReAct、模型与环境配置、SQLite 数据层、恢复接缝、诊断 |
| [工作流编排](apps/agent/src/workflows/ARCHITECTURE.md) | 四条可恢复流程的数据流、子 Agent 协作协议、确认门、审校与恢复边界 |
| [Electron 客户端](apps/client/ARCHITECTURE.md) | 主进程 / preload / 渲染层、页面工作台、stdio 接入、打包分发 |
| [共享契约](packages/shared/ARCHITECTURE.md) | 双端 zod schema、纯函数、视图、协议与查询契约 |

相关文档：[DESIGN.md](DESIGN.md)（客户端视觉与交互）、[DECISIONS.md](DECISIONS.md)（架构决策）、[PROGRESS.md](PROGRESS.md)（全局进度）、`docs/`（需求 / 缺陷 / 提交指引与设计规格）。

## 仓库布局

```text
apps/agent       # Agent 运行时：入口、providers、agents、workflows、state、ui、tools
apps/client      # Electron 主进程 / preload / React 渲染层
packages/shared  # 双端共享 zod schema、纯函数、视图、协议、查询契约
scripts/         # agent 二进制编译与发布脚本
docs/            # 指引、设计与实施规格、排查记录
```

## 系统边界

```text
Electron renderer ──IPC──▶ main / preload ──spawn + NDJSON stdio──▶ agent（headless / query）──▶ SQLite + output/
```

- renderer 不直接接触 agent 进程或数据库；main 只做进程管理、设置注入、消息复验与一次性查询转发。
- agent 有三个进程入口：`index.ts`（CLI 新建小说）、`headless.ts`（会话协议）、`query.ts`（一次性库查询与管理）；后两者与 CLI 共用 store 与迁移链。
- 客户端不导入 `@novel/agent`；跨端类型只能来自 `@novel/shared`。

## 依赖方向

- `packages/shared`：最底层，纯 zod 与纯函数，零工作区依赖。
- `apps/agent`：`providers → state/tools/ui → agents → workflows → index/headless/query`；`workflows` 是唯一业务编排层，下层不得反向依赖上层。
- `apps/client`：`electron（main + preload） → renderer`；agent 只经 stdio 访问，库只经 `query` CLI 访问。
- 新增跨层依赖前，先更新本索引与对应模块文档。

## 跨模块不变式

- SQLite 单库，默认 `data/novel.db`（打包态 `userData/novel.db`），应用层 UUIDv7 主键；schema 当前 v34，变更只经 `state/db.ts` 迁移链。
- stdio 为 NDJSON 行协议，`hello` 握手校验协议版本（当前 v10）；破坏性变更升 `PROTOCOL_VERSION` 并同步 shared / agent / client 与测试。
- 模型三族（agent / writing / review）各自配置 provider 与连接三字段；优先级为客户端设置 > `.env` > 继承环境，写作与校审未配齐时回落 agent 模型。
- 运行状态由 `workflow_instances` 承载（一次逻辑调用一行，父子按 `parent_id` 恢复），正文版本由 `documents` 修订链承载；阶段结果与副作用必须同事务提交。
- 产物目录可配置：开发态用仓库 `data/` 与 `output/`，打包态用 `userData/` 下的库与输出目录。

## 文档维护

- 新增 / 删除目录或模块、调整职责边界：更新对应模块 ARCHITECTURE，并在本索引登记。
- 修改数据表、协议、配置项：更新所属模块文档；跨端契约变更同时更新 `packages/shared/ARCHITECTURE.md`。
- 架构决策写入 [DECISIONS.md](DECISIONS.md)；进度与待办写入全局或模块 PROGRESS。
- 引用代码时优先写文件路径与符号名，行号只作定位辅助（容易漂移）。
