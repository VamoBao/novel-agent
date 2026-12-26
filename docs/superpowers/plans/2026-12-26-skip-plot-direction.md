# 跳过剧情走向实施计划

2026-12-26 · 功能已实施，全量回归未通过 · [需求规格与 AC1–AC7](../specs/2026-12-26-skip-plot-direction-design.md)

功能和定向验证已完成。末尾列出全量回归结果和未验证范围。

## 1. 让跳过成为可恢复的初选结果（AC1、AC3、AC7）

- [x] 在 `apps/agent/src/workflows/agents/plot-direction-agent/index.ts` 的初始 `askSelect` 追加「跳过」。仅将子阶段 mode 的结果扩大为两种原模式或 skip。复用通用选择协议，保持 shared 的 `plotDirectionModeSchema` 和 CLI 表单切换仅接受两种编辑模式。
- [x] mode 检查点写入后，skip 分支直接交付 `{ novelId, skipped: true }`，绕过 compose、persist 和模型。保留旧成功结果 `{ novelId }`。在 `create-novel.ts` 的 `ensurePlotDirection` 同时处理首次返回与已交付结果，只有明确跳过才绕开正常交付的缺行检查。
- [x] 核对恢复摘要和时间线。子阶段已选跳过但根阶段未完成时也能恢复，避免按第 1 版重建跳过成果。用 FakeChannel 和临时 SQLite 覆盖三个中断点、缺行报错、旧会话和原两条路径。

## 2. 验证大纲请求与版本来源（AC2、AC3、AC5）

- [x] 检查 `create-novel.ts` 的 params、`finishOutlineStage` 的 size 快照和 `regen-outline.ts`。跳过时明确保存 `plot: null`，保留 undefined 表示旧快照缺字段的兼容逻辑。沿用 `outline_plot_sources` 的 none 绑定，无需创建空剧情或回填旧书。
- [x] 检查大纲 Agent 的系统指令和用户参数构造。用请求捕获测试覆盖首次提案、反馈重做和重新生成，对照有剧情样本断言字段与指令同时出现或消失。验证幕数、部数、角色和核心冲突仍传入。沿用现有条件分支，测试发现遗漏再改。

## 3. 支持书库首存与并发校验（AC4、AC6、AC7）

- [x] 在 `packages/shared/src/plot-versions.ts` 将保存请求的 `baseVersion` 扩为正整数或显式 null，null 专指期望无正式版本。保留必传的 `expectedOutlineVersion`、确认标记和完整剧情校验。无剧情详情也要能取得实际大纲版本与创建可用状态，不能依赖可空的 `plotDirectionMeta`。
- [x] 沿 `library:savePlotDirection` → `query.ts` 的 `save-plot-direction` → `state/plot-direction-store.ts` 传递请求。首存事务内核对小说、创建状态、空基版及大纲版本后插入第 1 版。原有正整数分支保留同文去重与追加语义。禁止通过首存修补已有确认凭据却缺行的损坏状态。
- [x] 在 shared 的 `plotState` 与客户端提示中区分 none 和 unknown。已有正式剧情且来源为 none 时可复用 outdated 状态，按来源展示专属文案。更新当前将两者都断言为 unknown 的测试。
- [x] 用两个数据库连接验证首存竞争和换版冲突。覆盖 `state/plot-task.ts` 的空快照过期判断、重生成提交前复查与提交后收尾。核对原大纲来源、章节和正文文件未变。

## 4. 书库空态与首次编辑（AC4–AC7）

- [x] 移除 `StructureTreePanel.tsx` 的有值显示条件。在 `PreviewPane.tsx` 区分加载、读取失败、无剧情和已有版本。空态入口使用语义按钮，创建未完成时说明不可用原因。
- [x] 调整 `library/PlotVersions.tsx` 与 `App.tsx`，使新建表单无需构造假版本。复用 PlotFields、离开保护和保存确认。首存后重读详情，保持节点选中，迟到响应不得覆盖其他小说。回执丢失时按书和第 1 版核对内容，避免重复提交。
- [x] 真实组件测试覆盖添加、取消、无效输入、双击提交、冲突保稿、成功刷新、历史查看与随后追加第 2 版。核对结构树和大纲页的来源提示一致。

## 5. 端到端验收与收尾

- [ ] 跑通 CLI 和 Electron 的「跳过 → 确认大纲 → 重启 → 补填 → 主动重生成」。按 [DESIGN.md](../../../DESIGN.md) 检查浅暗主题、900px 和 1600px 窗宽、键盘焦点、中文输入法、错误恢复与离开保护。
- [ ] 逐项记录 AC1–AC7 的证据，区分模型替身和真实调用。执行 `bun run typecheck`、`bun run lint`、`bun run test`。同步根索引、相关模块架构与进度，修订旧文档中必填和隐藏入口的描述，按仓库规范提交。

### 2026-12-26 验收记录

- AC1–AC3、AC7。CLI 初选和 headless 恢复、创建流程、剧情子实例、重生成共五组独立测试，100 项通过。本地模型替身捕获初次提案与反馈重做的 SDK 请求，两次均无剧情字段和专属指令。验证跳过后不写正式行、大纲来源为 none，以及旧流程确认凭据缺行仍报错。
- AC4–AC6。共享契约与剧情存储 48 项、查询及首存相关定向测试 9 项、书库组件与交互 7 项通过。覆盖首存竞争、换版冲突、旧任务失效与收尾、确认后回执丢失、空节点及历史预览。历史书无来源行时首存登记 unknown。
- Electron 使用隔离示例数据加载生产构建，在 900px 和 1600px 宽窗分别检查浅暗主题。剧情空态与添加表单可达，预览无横向溢出，首字段获得焦点。未在真实模型环境跑完整跨重启流程，未人工验证中文输入法。
- 类型检查、lint、客户端构建及 git diff --check 通过。全量 bun run test 有 1030 项通过、2 项跳过、120 项失败。实施前为 1022 项通过、2 项跳过、121 项失败。失败包括 Windows 路径分隔符差异及临时库清理 EBUSY，未逐项确认与基线一致。
