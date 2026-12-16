# 模块进度与已知 Bug

## 进行中

### 进行中：结构侧栏选中态留白与整栏收起（2026-12-16 拆解）

- [x] 任务 1：选中态内边距修复｜涉及模块：`components/StructureTreePanel.tsx`、`components/library/library-workspace.css`、`styles.css`｜业务目的：depth-0 入口（小说信息 / 世界观 / 剧情走向）选中态内容与高亮边框左右留白对称｜完成判断条件：depth-0 入口选中态左右各 9px，depth ≥ 1 条目仍按层级缩进；Electron 截图核对（状态：已完成）
- [ ] 任务 2：结构侧栏收起 / 展开｜涉及模块：`App.tsx`、`components/StructureTreePanel.tsx`、`components/library/library-workspace.css`｜业务目的：阅读正文或宽表时把侧栏宽度让给预览区｜完成判断条件：头部切换钮收起为 52px 窄条、原位展开；预览占满剩余宽度；选中与分组折叠状态不变；「继续上次创作」入口随内容隐藏与恢复（状态：未开始）
- [ ] 任务 3：交互测试｜涉及模块：`library-workspace.interaction.test.tsx`｜业务目的：锁定收起 / 展开的联动行为｜完成判断条件：真实 React 用例覆盖收起 / 展开、选中保持、分组折叠保持、恢复入口隐藏与恢复、空态可用（状态：未开始）
- [ ] 任务 4：文档同步与提交｜涉及模块：`apps/client/ARCHITECTURE.md`、`PROGRESS.md`、根 `PROGRESS.md` / `DESIGN.md` / `DECISIONS.md`｜业务目的：代码与文档一致｜完成判断条件：按 fix / feat 两次原子提交，typecheck / lint / test 相对基线 1125 通过零新增失败（状态：未开始）

## 已完成

- 2026-12-16 [fix] 结构侧栏「小说信息 / 世界观 / 剧情走向」选中态内容贴左边框：`TreeNode` 曾用内联 `padding-left: depth × 16px` 表达缩进，depth 0 时盖掉样式表的横向内边距（左 0 / 右 9px）。层级改经内联 `--tree-depth` 交给样式表，左内边距 = 横向内边距（9px）+ 层级 × 16px，地点 / 角色 / 文风 / 伏笔条目随之右移 9px。真实 Electron 浅暗主题 × 1600 / 900 / 640px 量尺与截图核对，无横向溢出；typecheck / lint / 全量 1125 项通过。

- 2026-12-13 [feat] 剧情页支持编辑、只读历史、保存风险确认和持久提示，离开前保护手稿。隔离 Electron 窗口验证浅暗主题和宽窄布局，以本地模型替身完成重生成。 详见[实施验收](../../docs/superpowers/plans/2026-12-13-plot-direction-versions.md)。
  - 2026-12-13 [fix] 恢复入口支持确认替换大纲已过期的任务，包括未采集剧情的旧书。

- 2026-12-12 [feat] 剧情走向客户端完成（A6 的组件与构建部分；首轮未验证窗口）。新建小说工作台新增 `PlotDirectionForm`（手动 / 生成两条路径、逐帧增删改序、约束方向、暂存、润色、恢复、提交锁定与内联校验），协议应答扩展为动作联合；书库结构树在「大纲」前新增只读「剧情走向」节点，预览显示三段全文、编号关键帧与带文字方向的约束。`PlotDirectionForm.interaction.test.tsx`、`PlotDirectionProfile.test.tsx` 通过，客户端生产构建通过。初验环境缺少 `libglib-2.0.so.0` 与 X11，Electron 浅暗主题与 900 / 1600 / 640 宽度的真实窗口验收未执行，已在实施计划记录替代验证与补验步骤。
  - 2026-12-12 [fix] 暂存同时发送描述和表单，回执前仅显示请求，重试覆盖修改前确认。约束可整项上移和下移。React 交互、生产构建通过，Windows Electron 隔离窗口模拟会话验证浅暗主题与 480、900、1600 像素下的约束排序和布局，未发现横向溢出。

- 2026-12-11 [fix] 缺陷 3b（A1–A6）。规划卡展示身份、作用和引用位置，章卡按序展示人物与作用。缺少名单时保留阅读，禁止生成。类型检查、Lint 和全量 1026 项测试通过。脚本化规划与 SQLite 覆盖归并、冲突、升级、回滚和恢复。真实 SDK 采用模拟 HTTP，未访问线上模型。Electron 组件在 480 与 1100 像素宽的浅暗主题下检查。

## 历史归档

此前记录见项目级 PROGRESS.md。
