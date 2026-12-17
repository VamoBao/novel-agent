# 书库只读编号列表组件

2026-12-17 · 已实施，验证范围见[客户端进度](../../../apps/client/PROGRESS.md)。

## 现状

书库的「世界禁忌」与「关键帧」共用外层的 `ProfileSection`，列表各有一套 JSX 和样式。「世界禁忌」的 `.worldview-rules` 用 Flex 排列编号和正文。正文较长时，编号项会被压窄，并继承预览卡的 `overflow-wrap: anywhere`，导致 `01` 被拆成两行。「关键帧」的 `.plot-direction-frames` 已用两列 Grid 修复同类问题。

## 组件设计

在 `apps/client/src/components/library/NumberedTextList.tsx` 新增 `NumberedTextList`，只接收 `items: readonly string[]`。按输入顺序渲染 `<ol>` 与 `<li>`，编号从 `01` 开始，至少两位，三位及以上完整显示。列表为空时不渲染，由调用方决定是否展示空态。两个入口的 schema 都保证非空（禁忌至少一项、关键帧至少一帧），调用方保持现状，不新增空态。重复文案按原位置完整展示。

沿用关键帧现有的行间距、浅底、边框和编号色。每行使用 `max-content minmax(0, 1fr)` 两列。编号用 `white-space: nowrap`，正文用 `white-space: pre-wrap` 与 `overflow-wrap: anywhere`，保留原始换行，让长中文和连续英文都能在正文列内折行。保留有序列表语义，自绘编号对读屏隐藏，避免重复朗读。

## 迁移范围

1. `WorldviewProfile` 的「世界禁忌」传入 `worldview.taboos`。
2. `PlotDirectionProfile` 的「关键帧」传入 `direction.keyFrames`。当前版本与历史版本的书库预览通过该组件一起迁移。编辑冲突横幅里的最新剧情预览同样经 `PlotDirectionProfile` 渲染，随之迁移。
3. 在 `library-workspace.css` 保留一套组件样式，删除两处旧选择器。新选择器沿用现有写法，不加页面根类前缀，样式表仍由 `App.tsx` 统一引入。标题、图标和说明继续由各自的 `ProfileSection` 提供。

本次范围是书库的只读编号列表。创作确认和恢复预览中的 `ViewCard` 目前使用紧凑列表样式，后续若要统一可单独评估。编辑表单和带方向图标的「约束限制」沿用各自的组件。本期不改 `DESIGN.md`，`ViewCard` 接入时再把编号列表登记为公共约定。

## 实施与验收

1. 新建组件并迁移两个入口。新增 `NumberedTextList.test.tsx`，断言输入顺序、原文、`09`、`10`、`100` 的编号、重复文案、列表语义和空列表不渲染；`PlotDirectionProfile.test.tsx` 与 `library-workspace.interaction.test.tsx` 的既有断言保持通过。编号单行与折行属于样式结果，由第 2 步在 Electron 中检验。
2. 在隔离 Electron 窗口打开世界观、当前剧情走向和历史剧情预览，覆盖浅暗主题及 640／1600 像素宽。用长中文、手动换行和连续英文检验编号始终单行、正文从第二列对齐且无横向溢出。
3. 运行类型检查、Lint 和全量测试，更新客户端架构与进度记录。
