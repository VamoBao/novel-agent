# Workflow 分层恢复审核修复计划

2026-11-27 · 进行中。来源：对分层恢复实现（提交 e7f22fe…b8af1ff）的代码审核。设计见 [2026-11-26-workflow-recovery-design.md](../specs/2026-11-26-workflow-recovery-design.md)，原计划见 [2026-11-26-workflow-recovery.md](2026-11-26-workflow-recovery.md)，执行进度见[模块进度](../../../apps/agent/src/workflows/PROGRESS.md)。

## 背景

分层恢复的底层骨架成立：`workflow_instances` 的父子组织、执行权校验、三态与取消分类、25→26 迁移均有测试覆盖。审核发现的问题集中在四条编排和外部入口的接入处——有 3 个高风险缺陷已在临时库上复现，另有一批设计条款没有落地。本计划逐项修复，每项独立提交并带回归用例。

## 已确认的决策

- **验证口径（用户确认）**：本机 Windows 上全量测试无法 100% 通过——Bun 在 Windows 上 `close()` 后文件句柄要到 GC 才释放，31 个测试文件清理临时目录时报 `EBUSY`；7 个文件使用内存库时 `mkdir('.')` 报 `EEXIST`。Linux 上两类问题都不出现。本次每项修复以 typecheck / lint 通过、涉及的测试文件在本机全绿、全量失败集相对修复前无新增为准后提交，Linux 环境的全量复核在推送前完成。
- **消息续跑（用户确认）**：按设计实现——每次 ReAct 调用是一个独立的 `react-loop` 子实例，消息与接纳凭据落在这行，恢复时从最后一次完整的 step 续跑。

## 待修复项

级别：高 = 常规操作必现或一旦触发不可恢复；中 = 特定条件下出错，或设计条款未落地；低 = 影响有限或仅契约/文档不符。「复现」列为审核时在临时库上确认过的结论。

| 编号 | 级别 | 问题 | 位置 | 修法 | 复现 |
| --- | --- | --- | --- | --- | --- |
| F3 | 高 | 建章 / 换版等确定性写入与阶段结果分两次提交，其间中断后恢复永久失败；失败根占用唯一槽位，后续操作全部接回它 | `create-novel.ts`、`regen-outline.ts`、`plan-act-chapters.ts` 的 `save_tree` / `save_chapters` / `locations` / `bind_casts` / `foreshadows` | 改用 `runStageTx`（业务写与阶段推进同事务）；create 的 novels 回填并入 `save_tree` 事务 | 是 |
| F1 | 高 | 伏笔回收细化每轮都经同名阶段缓存，首轮完成后若仍有待细化条目则死循环，事件循环被饿死 | `plan-act-chapters.ts` 细化循环 | 整个循环放进根的 `refine_recoveries` 阶段；每轮一个 `round-<n>` 子实例经 `runChild` 取回，不经过阶段缓存；每轮必须减少待细化条目，否则抛可读错误 | 是 |
| F2 | 高 | 同一小说第二次润色返回第一次的结果；书库「重试角色润色」必报错，种子表单未持久化，结果不重发 | `character-polish-agent/index.ts`、`resume-workflow.ts`、shared `protocol.ts`、客户端 `App.tsx` / `CharacterEditForm.tsx` | 每次点击新建根；种子表单写入运行 input；恢复读取 input 并重发带 runId 的 `polish-result`；客户端润色恢复入口进入新增角色表单并绑定运行，只应用 runId 匹配的结果 | 是 |
| F4 | 中 | 交互确认的角色在子实例完成后才入库，入库失败后恢复不再补写 | `create-novel.ts` `runCharacterStage` | `character` 子实例增加 `persist` 阶段，入库与阶段结果同事务 | 是 |
| F5 | 中 | step 快照写入失败后没有中止请求，下一次模型调用与工具写入照常发生 | `agents/react.ts` | 运行器自持 `AbortController`，写入失败即中止并抛带 cause 的 workflow error | 是 |
| F6 | 中 | CLI 的 EOF 未接统一取消，模型继续运行并把未确认的世界观提交入库 | `index.ts`、`cli/prompt.ts` | `cli/prompt` 暴露输入关闭回调；入口建 `SessionCancellation` 并传入 | 是 |
| F7 | 中 | 消息续跑未接线，`react-loop` 子实例未创建，每个 step 的消息落库从未被读取 | `agents/react.ts`、六个业务 Agent | `workflow-context` 增 `runReactLoop`；恢复先查接纳凭据，否则用已保存消息续跑；仅当保存历史的首条 user 消息与本次 prompt 一致才续跑 | 读码 |
| F8 | 低 | SIGTERM 处理器同步退出，`runWorkflow` 的收尾不执行、根锁不释放 | `headless.ts` | 触发取消后等流程自然收尾，超时再强制退出；单轮 `generateObject` 传入取消信号 | 读码 |
| F9 | 低 | create / regen 根实例的阶段指针停在上一个阶段，大纲子实例挂错父阶段 | `create-novel.ts`、`regen-outline.ts` | 大纲子实例放进根的 `outline` 阶段 | 是 |
| F10 | 低 | 无工作流上下文时续跑丢失上一轮回复（4a4fc9e 引入的回归） | `agents/react.ts` `persist` | 先更新 `persistedMessages` 再判断上下文 | 是 |
| F11 | 低 | 失败链不记录原始异常；循环未达终态被归为 `workflow error` | `workflow-instance-store.ts`、`workflow-runner.ts`、`workflow-context.ts` | 异常摘要写入 `result.__error`（重试时清除）；未达终态抛 `ReactTerminalError`，归为 `llm error` | 读码 |
| F12 | 低 | 世界观初始描述不持久化，恢复时连同描述一起重问 | `create-novel.ts` 世界观阶段 | 描述与落库移入 `worldview` 子实例的 `description` / `persist` 阶段 | 读码 |
| C1 | 低 | 死代码与过期注释：`completeChild`、`saveCheckpoint` / `readCheckpoint`、`resumeCompleted`、`fail()` 覆盖整个 checkpoint、`update` 注释里的 `expectedRevision` | `agents/`、四条编排 | 删除或改正；文档同步到实际结构 | 读码 |
| E1 | 低 | `openDatabase(':memory:')` 在 Windows 上因 `mkdir('.')` 报 `EEXIST` | `state/db.ts` | 内存库路径不创建目录 | 是 |

## 完成判断

- **F3**：换版提交后、建章提交后注入失败再恢复，收尾能补完且不产生重复行；大纲流程的伏笔入库中途失败整组回滚，恢复后不重复入库。
- **F1**：细化完成后失败、另一后续幕规划完成再恢复——会发起新一轮细化并确认，最终入库；已完成轮次恢复时模型调用为零。
- **F2**：同一小说连续两次润色各调用一次模型，结果随种子变化；中断后恢复用保存的种子完成并重发结果；另一份表单不会被旧结果覆盖。
- **F4**：角色入库失败后恢复会再次入库，完成态与库一致。
- **F5**：真实 SDK 用例——首个 step 快照写入失败后，模型调用与工具业务写入的增量为零，根记为 `failure` / `workflow error`。
- **F6**：管道输入在世界观追问处 EOF 后，模型不再被调用、未确认的世界观不落库，根保持 `pending` 且 reason 为空。
- **F7**：分别中断于世界观追问、角色字段确认、大纲确认框后恢复，已完成的问答保留、不重复提问；章节规划恢复时全书幕章已变化则刷新清单；`react-loop` 行可在库中查到。
- **F8 / F9 / F10 / F11 / F12 / C1 / E1**：各自的回归用例通过；F8 的 SIGTERM 路径在本机无法真实投递，按读码与进程退出行为核对。

## 实施顺序

按风险从高到低，同一文件内的相关修改相邻进行，每项一次原子提交：

1. F3 → F1 → F4（编排层的原子性与恢复）
2. F10 → F5（ReAct 运行器）
3. F9、F11、F12
4. F7（消息续跑，依赖前面的阶段结构定型）
5. F6、F8（入口的取消路径）
6. F2（润色，跨 agent / 协议 / 客户端）
7. C1、E1 与文档同步

## 不在本次范围

- **放弃运行入口**：确定性失败且无法重试成功的根（例如幕已被大纲换版归档）会一直留在「继续上次创作」里，需要新增放弃动作才能清除，属后续需求。
- **升级前已卡住的运行**：修复前已经处于「建章已提交、阶段未提交」状态的根不做数据修复。
- **Windows 测试清理的全面修复**：按验证口径的决策不在本次处理。
- **正文生成（`write-chapter`）的恢复**：仍见 [chapter-writing-agent 进度](../../../apps/agent/src/workflows/agents/chapter-writing-agent/PROGRESS.md)。
