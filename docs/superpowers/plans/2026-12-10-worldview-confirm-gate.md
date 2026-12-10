# 世界观确认门与按反馈修订实现计划

2026-12-10 · 已实施（任务 1~7 完成；验证范围与未验证项见文末记录）。业务规则见[设计规格](../specs/2026-12-10-worldview-confirm-gate-design.md)。主责为 agent workflows；shared 为确认视图增加可选字段，Electron renderer 承接确认卡展示。基线提交 `1d4af7c`。

- **目标**：世界观入库前必经作者确认；拒绝后按字段修订，改动可核对，中断后可恢复。
- **需求分级**：复杂需求。跨 agent、shared、client 三端，新增交互步骤与两个工具的契约，存在方案取舍（见设计规格第十节）。
- **涉及模块**：`apps/agent/src/workflows/agents/worldview-agent/`、`apps/agent/src/workflows/create-novel.ts`、`apps/agent/src/ui/cli-channel.ts`、`apps/agent/src/agents/`（恢复测试）、`packages/shared/src/views.ts`、`apps/client/src/components/ViewCard.tsx` 与 `components/creation/`。
- **执行策略**：串行，WIP = 1。开工时把第 1~7 节的清单写入 [workflows 进度](../../../apps/agent/src/workflows/PROGRESS.md)「进行中」，根 `PROGRESS.md` 记一条指向；每节通过完成判断条件后勾选；全部完成后归一为一条完成记录，代码与文档一次原子提交。
- **协议与数据库**：`PROTOCOL_VERSION` 保持 7，schema 保持 v30，均无迁移。

## 1. 确认视图的跨端契约

状态：未开始｜业务目的：确认卡能携带本轮改动与未采纳项，两端共用一份结构｜涉及模块：`packages/shared`

- [x] `packages/shared/src/views.ts` 新增改动条目与未采纳条目的 schema；`worldviewViewSchema` 增可选 `changes`、`ignored`；`index.ts` 导出类型。
- [x] `packages/shared/src/index.test.ts` 补三组解析：不带新字段的视图照旧通过；带字段时解析出序号与出处；非法的字段名、操作名被拒绝。

入口为 `packages/shared/src/views.ts` 与 `index.ts`。完成判断条件：`bun test packages/shared` 通过；`bun run typecheck` 不因新字段报错，此刻两端尚未消费。

## 2. 世界观修订的纯函数

状态：未开始｜业务目的：拆分、校验、应用、覆盖、重建都不依赖模型，可脱机验证｜涉及模块：`apps/agent/src/workflows/agents/worldview-agent/`

- [x] 新建 `revision.ts`：首次提交入参 schema 及到 `Worldview` 的转换；短句拆分；修改入参 schema；校验与应用（整批成功或整批拒绝，删除最后生效）；覆盖核对；按消息重建循环状态；确认视图组装。
- [x] 新建 `revision.test.ts`：
  - 拆分：换行与各分隔符、连续标点、只有标点时整段为第 1 句、英文句点不拆。
  - 应用：五类操作各自成功；地理位置 clear、缺 value、缺 at 或 expected、`expected` 不符并返回实际原文、序号越界、删最后一条、新增重复、sources 越界或重复，各自被拒且草稿不变；一批内先改第 2 条再删第 4 条按批开始时的序号生效；一条无效则整批不写。
  - 覆盖：未引用短句的计算；`ignored` 计入覆盖；引用跨多次修改累加。
  - 重建：被拒结果给出反馈与基线；取版本号最大的快照；无效结果不改变状态；缺少快照的旧结果按空状态。
  - 视图：首次提交不带改动；修订轮带出处、旧值新值与未采纳项。

完成判断条件：`bun test apps/agent/src/workflows/agents/worldview-agent` 通过；模块不导入 `ai` 的运行时导出，仅用类型。

## 3. 工具与确认门接入

状态：未开始｜业务目的：确认前不写库，修订只动被点名的字段｜涉及模块：`worldview-agent/index.ts`、`create-novel.ts`、`ui/cli-channel.ts`

- [x] 重写 `index.ts`：保留追问规则；`submit_worldview` 入参改为 `{ worldview? }`，确认即写带格式标记的接纳凭据，拒绝时采集反馈并返回短句、快照与版本号；新增 `revise_worldview`；去掉 `stopTool`，`isDone` 加续跑提示，`maxSteps` 取 24；入口按已保存消息重建状态并清除无标记的旧凭据；循环结束且草稿有效时由代码出确认卡。
- [x] 并发守卫：确认或反馈提问进行中时，并行的修改与第二次提交立即返回拒绝；已接纳后修改被拒、提交幂等。
- [x] `create-novel.ts`：删除入库后的 `present`，保留入库通知；`persist` 不变。
- [x] `ui/cli-channel.ts` 的 `renderView`：标题、未设定、编号禁忌、本轮改动、未采纳；更新 `agents/react.ts` 与 `tools/index.ts` 里以 `submit_worldview` 为例的注释。
- [x] 既有用例随新契约改造，原断言不变：`create-novel.test.ts` 的 8 处世界观脚本改用新入参、夹具补齐两个可选键、每处提交后补确认应答；`agents/react-loop.test.ts` 的 3 处；`agents/react-persist-failure.test.ts` 的世界观用例；`ui/cli-channel.test.ts` 的渲染断言。

完成判断条件：`bun run typecheck`、`bun run lint` 通过；`bun run test` 相对开工基线无新增失败。新行为的用例在下一节补。

## 4. 工具行为用例

状态：未开始｜业务目的：以替身模型证明契约，不依赖真实 LLM｜涉及模块：`workflows/create-novel.test.ts`

- [x] 新增用例组，设计规格第四节返回表的每一行至少一条：已有草稿再带参提交、无草稿不带参数、短句未结清、确认、拒绝、已接纳后再次调用、确认进行中并行调用。
- [x] 对应设计规格第十一节 1~4 与 6：
  - 确认前零写入，确认后入库值等于草稿，进入角色阶段后无世界观模型调用。
  - 拒绝后一句话多改，未涉及字段逐字不变。
  - 漏引短句时提交不出卡并返回未引用序号，补齐后出卡并列出未采纳项。
  - 原文不符整批被拒并返回实际原文；批内序号按快照；删最后一条被拒。
  - 可选键缺失被拒；步数用尽时的兜底确认，以及拒绝后的可读错误与零写入。
- [x] 规格 5 由既有完整创作流用例覆盖并补一条断言：视图序列里世界观只出现一次（不再有入库后的重复展示），入库值与传给大纲的参数一致。
- [x] CLI 模式经 `renderView` 与 `askConfirm` / `askText` 走一遍确认、反馈、修订、再确认（规格 7）。

完成判断条件：`bun test apps/agent/src/workflows/create-novel.test.ts` 通过；计划外的模型调用仍由脚本耗尽报错暴露。

## 5. 中断恢复

状态：未开始｜业务目的：任一断点重开库后，草稿与反馈和中断前一致，确认不重复｜涉及模块：`agents/react-loop.test.ts`、`workflows/create-novel.test.ts`

- [x] 替身返回真实工具结果：`react-loop.test.ts` 的 `generateText` 替身把每次 execute 的返回值写进 tool-result（`output.type` 为 `json`），不再统一写 `ok`。
- [x] 按下方联合验收表的 A~F 逐个断点注入中断、关闭连接、另起连接打开同一临时库，断言业务行、实例状态、提问次数与模型调用次数。
- [x] `create-novel.test.ts` 的「世界观确认后重开库恢复」用例在 `saveWorldview` 注入一次失败，验证回滚后恢复补写。

完成判断条件：六个断点各有用例；沿真实调用链（`createNovel` → 世界观子实例 → `react-loop`）至少覆盖 A、B、D 三个，其余可在只跑世界观阶段的夹具上验证。

## 6. 客户端确认卡

状态：未开始｜业务目的：作者在确认卡上看到编号禁忌、本轮改动与出处｜涉及模块：`apps/client/src/components/ViewCard.tsx`、`components/creation/`

- [x] `ViewCard` 的世界观分支：标题随首轮与修订轮变化；未设定项；编号禁忌；本轮改动逐处标明响应的短句；未采纳的反馈及原因。
- [x] `creation-content.ts` 的 `TOOL_LABELS`：`submit_worldview` 改为面向作者的文案，新增 `revise_worldview`。
- [x] 样式：新增规则限定在 `.viewcard` 下并使用语义令牌；改动的前后值以文字区分，不只靠颜色。对照 [DESIGN.md](../../../DESIGN.md) 第 10 节检查选择器优先级。
- [x] 新增交互测试 `apps/client/src/components/WorldviewConfirm.interaction.test.tsx`，沿用 `CreationFlow.interaction.test.tsx` 的子进程加 happy-dom 方式：确认卡渲染编号与改动；点确认发送 `true`；点调整发送 `false`，随后的反馈卡可提交多行文本；回答后的卡片保留改动清单。
- [x] 用隔离数据目录的 Electron 走一遍首轮确认与一轮修订，检查浅色、深色和 900px / 1600px 宽度。

完成判断条件：`bun test apps/client`、`bun run typecheck`、`bun run lint` 通过；实际验证范围在交付说明中写明。

## 7. 文档、状态与交付

状态：未开始｜业务目的：代码与文档一致，决策与遗留项可追溯｜涉及模块：四份 `ARCHITECTURE.md`、`DESIGN.md`、两份 `PROGRESS.md`、`DECISIONS.md`

- [x] `apps/agent/src/workflows/ARCHITECTURE.md`：文件布局登记 `revision.ts`；主工作流第 5 步改为「确认后入库」；subAgent 协作协议把世界观归入可被否决的一类，改写「世界观提交在调用成功后才接纳」；测试清单补本需求。
- [x] `apps/agent/ARCHITECTURE.md`：目录树登记新文件；「ReAct 终态工具模式」删去以世界观为例的「不会被否决」分支。
- [x] `packages/shared/ARCHITECTURE.md` 与 `apps/client/ARCHITECTURE.md`：登记视图新增的两个可选字段；后者改写「共享 ViewCard 的创作确认视图不变」。
- [x] `DESIGN.md` 第 6 节补一条：修订类确认卡突出本轮改动与出处，未涉及内容平淡列出。
- [x] `DECISIONS.md` 追加设计规格第十节的决策。
- [x] `PROGRESS.md`：workflows「流程审核登记」里，缺陷 1a 标注确认门与按反馈修订已落地、事后编辑入口仍待办并与优化 2 合并设计；优化 1 标注世界观已先行、大纲与章节规划仍待办；任务清单归一为一条完成记录。
- [x] `AGENTS.md` 不改：没有新增顶层目录或调整模块边界，入口文档对世界观的描述仍然准确。

完成判断条件：文档中的旧表述已删除而非并存；链接可解析。

## 联合验收

对以下每个断点注入一次中断，关闭连接后另起连接打开同一临时库。

| 断点 | 重开后的断言 |
| --- | --- |
| A 作者确认后、`persist` 提交前 | 零模型调用、零提问，`worldviews` 恰好一行；`persist` 事务内注入失败时零行，再次恢复补写 |
| B 拒绝并提交反馈后（该步已落库）、修改前 | 不重新弹出同一稿的确认卡；模型直接调用修改，引用的序号来自已落库的被拒结果 |
| C 修改成功落库后、再次提交前 | 下一张确认卡带本轮改动，引用与未采纳与中断前一致 |
| D 修订后停在确认卡时 | 重新出确认卡，此前的修改不丢；确认前库内零写入 |
| E 停在反馈输入框时 | 反馈尚未提交，无损失；恢复后重新出确认卡 |
| F 旧语义的接纳凭据 | 不交付，清除后重新确认 |

运行 `bun test apps/agent packages/shared apps/client`、`bun run typecheck`、`bun run lint`。历史遗留失败以开工时记录的基线为准，本次修改不得新增失败。

整体验收标准：

1. 设计规格第十一节的 1~7 各有对应用例。
2. 上表六个断点各有用例，断言包含业务行数、实例状态与模型调用次数。
3. 真实模型人工验收（规格 9）：在 Electron 中新建小说并完成首轮确认；拒绝并一次写三处修改，核对卡片上的改动与出处；观察是否存在漏引或序号说错时的退回。记录每轮的模型调用次数，结论写入完成记录，未验证的部分如实标注。

## 不做范围与后续建议

- 就地编辑、事后编辑入口与下游失效规则不在本期，见设计规格第一节。
- `runReactAgent` 没有设置 `toolCallConcurrency`，同一步并行调用「写状态的工具」与「终态工具」时顺序不确定。世界观 Agent 已在内部处理；角色 Agent 的 `save_field` 与 `submit_character` 存在同类窗口，建议另立需求统一评估，本期不改编排层。
- 设计规格第十节的已知边界在人工验收时逐条观察，必要时再决定是否加约束。

## 验证记录（2026-12-10）

- 任务 1~6 全部实现：shared 世界观视图新增可选的本轮改动与未采纳项；`worldview-agent/revision.ts` 覆盖短句切分、批量修改、覆盖核对、消息重建与确认视图；`index.ts` 接入确认门、批量修订、并发守卫、带格式标记的接纳凭据与步数兜底；CLI 与客户端确认卡渲染更新；`create-novel.ts` 去掉入库后的重复展示。
- 用例：`revision.test.ts` 24 项；`create-novel.test.ts` 新增确认门 11 项（返回表全行、漏引短句、禁忌定位与删最后一条、步数兜底、断点 A 与全链路断点 B）；`react-loop.test.ts` 断点 B~F（替身按步回报 `onStepEnd`，工具结果携带真实返回值）；`react-persist-failure.test.ts` 新增真实 SDK 并行提交守卫探针；客户端 `WorldviewConfirm.interaction.test.tsx`。
- 覆盖范围：断点 A、B 沿 `createNovel` 全链路验证；C~F 在世界观阶段夹具（真实运行实例、真实消息形状、真实 SQLite）上验证。
- 全量 `bun run test` 1013 项（90 文件）通过；四工程 `bun run typecheck`、`bun run lint` 通过。
- 复核修正（2026-12-10）：按代码复核补齐 5 项——兜底确认卡展示「仍未处理的反馈」并让确认文案带数量（视图新增 `unaddressed`，客户端与 CLI 渲染）；修订标题兼顾只有 ignored 的轮次（「已核对你的反馈」）；prompt、工具描述与规格补「同批先改后删时 expected 用改后文本」；CLI 的「本轮改动」移到字段之前；`toolCallConcurrency` 登记为 workflows 优化 9。
- 未验证：Electron 隔离数据目录下的浅暗主题与宽窄窗口目视检查未在本机执行；真实模型的短句引用与原文回填遵守程度需要人工验收。
- 人工验收步骤：在 Electron 中新建小说并完成首轮世界观确认；拒绝后一次写三处修改，核对确认卡上的三处改动与出处；把某条禁忌的序号说错、或尝试删除最后一条，观察退回与提示；继续到角色阶段，确认流程不中断。
