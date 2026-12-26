# 共享契约层架构

[根架构索引](../../ARCHITECTURE.md) · [Agent 运行时](../../apps/agent/ARCHITECTURE.md) · [客户端](../../apps/client/ARCHITECTURE.md)

`@novel/shared` 是 agent 与 Electron 客户端唯一共同依赖的跨端契约层：纯 zod schema 与纯函数，零运行时依赖，不导入任何工作区包。

## 角色引用

`identity.ts` 定义 `characterRefSchema`、角色目录、有序登场行和两端共用的展示函数。`newCharacters` 每项含 `tempId/name/description`，章节 `characters` 每项含 `characterRef/role`，伏笔 `characterRefs` 复用同一联合类型。协议 v8 变更规划视图，确认、单选和文本应答沿用原消息。查询 `cast` 按登场顺序返回 ID、规范名和作用，`characterIds` 由它派生，不接受通过节点 patch 单独修改。

## 目录

```text
packages/shared/src/     # @novel/shared：双端共享纯 zod 层——领域 schema（model-provider（provider
                         #   三选枚举与官方默认地址 + 按有效地址迁移的生效 provider 解析纯函数，agent
                         #   侧与客户端设置页共用）/ worldview / character /
                         #   character-migration（迁移记录与入参/patch 契约 + 受控字段路径枚举 +
                         #   字段读写与值校验纯函数）/ location / foreshadow / style-reference /
                         #   conflict / plot-direction（剧情走向草稿与正式值、生成/润色结果、
                         #   规范化与合并纯函数）/ outline / chapter-plan / audience / outline-node）+
                         #   outline-order（buildChapterOrder 全书章序纯函数，agent 迁移链校验与
                         #   客户端共用）+ 展示视图（views）+ stdio 协议消息（protocol）+
                         #   库查询结果契约（query），agent 与客户端共同引用，零运行时依赖
```

## 契约边界

- **领域 schema**：`novel` / `worldview` / `character` / `character-migration` / `location` / `foreshadow` / `style-reference` / `conflict` / `plot-direction`（剧情走向：草稿允许不完整，正式值 trim、关键帧有序、约束可空并拒绝同文正反要求；含生成与润色输出契约、按原序号合并纯函数）/ `outline` / `outline-node` / `chapter` / `chapter-plan` / `chapter-review` / `document` / `review` / `audience` / `workflow-instance` / `workflow-run` / `token-usage` / `activity`。agent 写入前按 schema 校验，客户端只读消费。
- **纯函数**：`outline-order`（全书章序）、`writing-prefs`（两级偏好解析）、`model-provider`（provider 推断与默认地址）、`model-test`（连通性结果分类）、`character-migration`（字段路径与值校验）、`agent-bin`（spawn 命令解析）——两端复用同一实现，不复制规则。
- **消息与视图**：`protocol`（stdio NDJSON 消息，当前 v10；`plot-direction` 阶段与表单应答为动作联合，`saveDraft` 必传 `form` 和 `description`（允许空串），`polish` 可附当前描述，基础四类应答保持原义）、`views`（CLI / 协议展示视图；世界观确认视图带可选的本轮改动 `changes`、未采纳反馈 `ignored` 与兜底确认卡的仍未处理 `unaddressed`，用于「确认前展示、拒绝后按字段修订」的确认门；剧情走向提交后另有只读成果视图）、`query`（库查询结果契约，小说详情顶层 `plotDirection` 缺省归一为 null）。
- **依赖方向**：shared 不导入 `apps/*`；agent 与 client 经 `workspace:*` 引用。新增跨端字段先改 shared，再改两端消费方。
- **兼容规则**：协议消息和查询结果只增不改语义；新增字段优先可选以兼容旧载荷；破坏性变更升 `PROTOCOL_VERSION`，并同步两端与测试。
- **恢复成果**：新建小说的 `stage` 消息可选带 `savedViews`，逐项按已有 `viewSchema` 校验。客户端在对应步骤内展示，缺省时沿用普通步骤卡。
- **校验位置**：schema 是结构与边界的唯一来源，业务规则（如章节顺序、迁移链）留在 agent 编排或纯函数中，不写进展示层。

## 剧情版本契约

`plot-versions.ts` 复用 `plotDirectionSchema` 校验和比较规范化内容。`SavePlotDirection` 要求基版（首存显式传 null）、预期大纲版本、五字段内容和明确确认。无正式剧情时 `plotCreation` 提供大纲版本、来源和首存限制。补填后 none 来源显示 outdated，unknown 保持待核实。详情保留可空 `plotDirection`，通过可选 `plotDirectionMeta` 表达版本、来源和待处理任务。旧书未采集剧情时用可选 `outlineRecovery` 表达当前大纲版本及待处理的重生成任务。历史摘要和单版全文按需读取。`RegenExpectation` 通过可选启动参数传递，NDJSON 协议保持 v10。
