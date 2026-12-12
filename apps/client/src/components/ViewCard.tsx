import { characterLabel, characterUses, PLOT_DIRECTION_CONSTRAINT_KIND_LABELS } from "@novel/shared";
import {
  BookOpen,
  ChevronRight,
  CircleCheck,
  ClipboardList,
  Compass,
  FileText,
  Globe,
  Link,
  ListOrdered,
  Recycle,
  Sparkles,
  User,
} from "lucide-react";
import type { View, WorldviewChange } from "@novel/shared";

/** 只读视图渲染：世界观 / 冲突 / 大纲全量 / 字段摘要 / 角色卡（后两者多见于确认提问内嵌）；
 *  清单标题以 Lucide 图标替代 emoji（CLI 侧 renderView 仍为 emoji 终端渲染，两侧文案一致） */
export function ViewCard({ view }: { view: View }) {
  switch (view.kind) {
    case "worldview": {
      const hasChanges = (view.changes?.length ?? 0) > 0;
      const hasIgnored = (view.ignored?.length ?? 0) > 0;
      // 只标忽略、没有改动的修订轮同样是修订轮：标题必须区别于首轮
      const revised = hasChanges || hasIgnored;
      return (
        <section className="viewcard">
          <h3>
            {revised ? <Sparkles className="ic" aria-hidden /> : <Globe className="ic" aria-hidden />}
            {hasChanges
              ? "世界观 · 已按你的反馈修改"
              : hasIgnored
                ? "世界观 · 已核对你的反馈"
                : "世界观设定"}
          </h3>
          {hasChanges ? (
            <div className="worldview-changes">
              <p className="part-name">本轮改动</p>
              {view.changes?.map((change, index) => (
                <p key={index} className="worldview-change">
                  {change.sources?.length ? (
                    <span className="change-source">反馈第 {change.sources.join("、")} 句</span>
                  ) : null}
                  <span className="change-field">{WORLDVIEW_FIELD_LABELS[change.field]}：</span>
                  {worldviewChangeText(change)}
                </p>
              ))}
            </div>
          ) : null}
          <dl>
            <dt>地理位置</dt>
            <dd>{view.worldview.background.geography}</dd>
            <dt>架空属性</dt>
            <dd>{view.worldview.background.fantasyAttributes ?? <span className="dim">未设定</span>}</dd>
            <dt>现实映射</dt>
            <dd>{view.worldview.background.realWorldMapping ?? <span className="dim">未设定</span>}</dd>
          </dl>
          <p className="part-name">禁忌</p>
          <ol className="worldview-taboos">
            {view.worldview.taboos.map((taboo, index) => (
              <li key={index}>
                <span className="taboo-index" aria-hidden>{index + 1}</span>
                <p>{taboo}</p>
              </li>
            ))}
          </ol>
          {view.unaddressed?.length ? (
            <div className="worldview-unaddressed-feedback">
              <p className="part-name">仍未处理的反馈</p>
              {view.unaddressed.map((item) => (
                <p key={item.index} className="worldview-unaddressed">
                  第 {item.index} 句「{item.text}」
                </p>
              ))}
            </div>
          ) : null}
          {view.ignored?.length ? (
            <>
              <p className="part-name">未采纳的反馈</p>
              {view.ignored.map((item) => (
                <p key={item.index} className="worldview-ignored">
                  第 {item.index} 句「{item.text}」——{item.reason}
                </p>
              ))}
            </>
          ) : null}
        </section>
      );
    }
    case "novel-basics":
      return (
        <section className="viewcard">
          <dl>
            <dt>小说类型</dt><dd>{view.genre}</dd>
            <dt>叙事视角</dt><dd>{view.narrativePov}</dd>
            <dt>目标受众</dt><dd>{view.audience.join("、") || "未选择"}</dd>
            <dt>补充说明</dt><dd>{view.supplement || "无"}</dd>
          </dl>
        </section>
      );
    case "conflict":
      return (
        <section className="viewcard">
          <dl>
            <dt>由来</dt>
            <dd>{view.conflict.origin}</dd>
            <dt>影响</dt>
            <dd>{view.conflict.impact}</dd>
            <dt>理想解决</dt>
            <dd>{view.conflict.idealResolution}</dd>
          </dl>
        </section>
      );
    case "plot-direction":
      return (
        <section className="viewcard">
          <h3>
            <Compass className="ic" aria-hidden />
            剧情走向（已确认，只读）
          </h3>
          <dl>
            <dt>起始</dt>
            <dd>{view.direction.opening}</dd>
            <dt>整体走向</dt>
            <dd>{view.direction.trajectory}</dd>
            <dt>结局</dt>
            <dd>{view.direction.ending}</dd>
          </dl>
          <p className="part-name">关键帧</p>
          <ol className="worldview-taboos">
            {view.direction.keyFrames.map((frame, index) => (
              <li key={index}>
                <span className="taboo-index" aria-hidden>{index + 1}</span>
                <p>{frame}</p>
              </li>
            ))}
          </ol>
          <p className="part-name">约束限制</p>
          {view.direction.constraints.length > 0 ? view.direction.constraints.map((item, index) => (
            <p key={index} className="plot">
              [{PLOT_DIRECTION_CONSTRAINT_KIND_LABELS[item.kind]}] {item.text}
            </p>
          )) : <p className="dim">未设置约束</p>}
        </section>
      );
    case "outline":
      return (
        <section className="viewcard">
          <h3>
            {view.detail === "confirm" ? (
              <>
                <BookOpen className="ic" aria-hidden />
                大纲草稿
              </>
            ) : (
              <>
                <CircleCheck className="ic" aria-hidden />
                大纲已生成
              </>
            )}
          </h3>
          <p className="title-line">
            《{view.outline.title}》——{view.outline.logline}
          </p>
          {view.outline.theme ? <p className="dim">主题：{view.outline.theme}</p> : null}
          {view.outline.parts.map((part) => (
            <div key={part.name} className="part">
              <p className="part-name">
                <ChevronRight className="ic" aria-hidden />
                {part.name}：{part.summary}
              </p>
              {part.acts.map((act) => (
                <div key={act.name} className="act">
                  <p>
                    <ChevronRight className="ic" aria-hidden />
                    {act.name}：{act.summary}
                  </p>
                  {view.detail === "full"
                    ? act.keyPlotPoints.map((point, index) => (
                        <p key={index} className="plot">
                          {index + 1}) {point}
                        </p>
                      ))
                    : null}
                </div>
              ))}
            </div>
          ))}
          {/* 清单仅在大纲确认视图渲染（对齐 CLI renderView：full 视图不展示，避免误读「确认后自动入库」文案） */}
          {view.detail === "confirm" && view.newCharacters && view.newCharacters.length > 0 ? (
            <>
              <p className="part-name">
                <Sparkles className="ic" aria-hidden />
                本次大纲新增角色（确认后自动入库）
              </p>
              {view.newCharacters.map((c) => (
                <p key={c.name} className="act">
                  · {c.name}——{c.description}{characterUses(view, c.tempId)}
                </p>
              ))}
            </>
          ) : null}
          {view.detail === "confirm" && view.newForeshadows && view.newForeshadows.length > 0 ? (
            <>
              <p className="part-name">
                <Sparkles className="ic" aria-hidden />
                本次大纲伏笔（确认后自动入库）
              </p>
              {view.newForeshadows.map((f) => (
                <p key={`${f.actName}-${f.surfaceAction}`} className="act">
                  · [{f.actName}] {f.surfaceAction} ⇢ {f.hiddenTruth}（注意度 {f.attentionLevel}，服务：{f.characterRefs.map(r => characterLabel(view, r)).join("、")}，回收幕：{f.recoverActNames.join("、")}）
                </p>
              ))}
            </>
          ) : null}
          {view.detail === "confirm" && view.newLocations && view.newLocations.length > 0 ? (
            <>
              <p className="part-name">
                <Sparkles className="ic" aria-hidden />
                本次大纲新增地点（确认后自动入库）
              </p>
              {view.newLocations.map((l) => (
                <p key={l.name} className="act">
                  · {l.name}——{l.description}
                </p>
              ))}
            </>
          ) : null}
        </section>
      );
    case "chapter-plan":
      return (
        <section className="viewcard">
          <h3>
            <ListOrdered className="ic" aria-hidden />
            章节规划草稿（{view.actName}）
          </h3>
          <dl>
            <dt>本幕梗概</dt>
            <dd>{view.actSummary}</dd>
          </dl>
          <p className="part-name">关键情节点</p>
          {view.keyPlotPoints.map((point, index) => (
            <p key={index} className="plot">
              {index + 1}) {point}
            </p>
          ))}
          <p className="part-name">拟分 {view.plan.chapters.length} 章</p>
          {view.plan.chapters.map((chapter, index) => (
            <div key={index} className="act chapter-plan-item">
              <h4><span>第{index + 1}章</span> {chapter.name}</h4>
              <p className="chapter-plan-summary">{chapter.summary}</p>
              <p className="plot">登场：{chapter.characters.map((c) => characterLabel(view, c.characterRef) + " · " + c.role).join("、")}</p>
            </div>
          ))}
          {view.newCharacters && view.newCharacters.length > 0 ? (
            <>
              <p className="part-name">
                <Sparkles className="ic" aria-hidden />
                本次规划新增角色（确认后自动入库）
              </p>
              {view.newCharacters.map((c) => (
                <p key={c.name} className="act">
                  · {c.name}——{c.description}{characterUses(view, c.tempId)}
                </p>
              ))}
            </>
          ) : null}
          {view.newForeshadows && view.newForeshadows.length > 0 ? (
            <>
              <p className="part-name">
                <Sparkles className="ic" aria-hidden />
                本次规划新增伏笔（确认后自动入库）
              </p>
              {view.newForeshadows.map((f) => (
                <div key={`${f.chapterName}-${f.surfaceAction}`} className="act">
                  <p>
                    · [{f.chapterName}] {f.surfaceAction} ⇢ {f.hiddenTruth}（注意度 {f.attentionLevel}，服务：{f.characterRefs.map(r => characterLabel(view, r)).join("、")}）
                  </p>
                  {f.recoveryPlan.map((recovery) => (
                    <p key={recovery.actName} className="plot">
                      回收幕：{recovery.actName}：{recovery.chapterNames.length > 0 ? recovery.chapterNames.join("、") : "待细化（尚未规划回收章）"}
                    </p>
                  ))}
                </div>
              ))}
            </>
          ) : null}
          {view.foreshadowBindings && view.foreshadowBindings.length > 0 ? (
            <>
              <p className="part-name">
                <Link className="ic" aria-hidden />
                伏笔绑定（确认后生效）
              </p>
              {view.foreshadowBindings.map((b) => (
                <p key={`${b.index}-${b.chapterName}`} className="plot">
                  {b.index}) → {b.chapterName}
                </p>
              ))}
            </>
          ) : null}
          {view.foreshadowRecoverBindings && view.foreshadowRecoverBindings.length > 0 ? (
            <>
              <p className="part-name">
                <Recycle className="ic" aria-hidden />
                伏笔回收绑定（确认后生效）
              </p>
              {view.foreshadowRecoverBindings.map((binding) => (
                <p key={`${binding.index}-${binding.chapterName}`} className="plot">
                  {binding.index}) → {binding.chapterName}
                </p>
              ))}
            </>
          ) : null}
          {view.newLocations && view.newLocations.length > 0 ? (
            <>
              <p className="part-name">
                <Sparkles className="ic" aria-hidden />
                本次规划新增地点（确认后自动入库）
              </p>
              {view.newLocations.map((l) => (
                <p key={l.name} className="act">
                  · {l.name}——{l.description}
                </p>
              ))}
            </>
          ) : null}
        </section>
      );
    case "field-summary":
      return (
        <section className="viewcard">
          <p>
            <ClipboardList className="ic" aria-hidden />
            【{view.label}】{view.summary}
          </p>
        </section>
      );
    case "character-card":
      return (
        <section className="viewcard">
          <h3>
            <FileText className="ic" aria-hidden />
            角色卡汇总
          </h3>
          <p className="title-line char-name">
            <User className="ic" aria-hidden />
            {view.character.basicInfo.name}（{view.character.core.narrativeRole}
            {view.character.basicInfo.gender ? `，${view.character.basicInfo.gender}` : ""}）
          </p>
          <dl>
            {view.character.basicInfo.appearance ? (
              <>
                <dt>外貌</dt>
                <dd>{view.character.basicInfo.appearance}</dd>
              </>
            ) : null}
            <dt>渴望</dt>
            <dd>{view.character.core.desire}</dd>
            <dt>恐惧</dt>
            <dd>{view.character.core.fear}</dd>
            <dt>背景</dt>
            <dd>{view.character.background}</dd>
            {view.character.personality ? (
              <>
                <dt>性格</dt>
                <dd>{view.character.personality}</dd>
              </>
            ) : null}
            {view.character.characterGoal ? (
              <>
                <dt>角色目的</dt>
                <dd>{view.character.characterGoal}</dd>
              </>
            ) : null}
            <dt>创作目的</dt>
            <dd>{view.character.creationPurpose}</dd>
            {view.character.trajectory ? (
              <>
                <dt>轨迹</dt>
                <dd>{view.character.trajectory}</dd>
              </>
            ) : null}
            <dt>结局方向</dt>
            <dd>{view.character.endingDirection}</dd>
            {view.character.relationships ? (
              <>
                <dt>关系</dt>
                <dd>{view.character.relationships}</dd>
              </>
            ) : null}
          </dl>
        </section>
      );
  }
}

const WORLDVIEW_FIELD_LABELS = {
  geography: "地理位置",
  fantasyAttributes: "架空属性",
  realWorldMapping: "现实映射",
  taboos: "禁忌",
} as const;

/** 改动行的旧值与新值；语义靠文字（已删除/新增/已清除）与箭头表达，不只靠颜色 */
function worldviewChangeText(change: WorldviewChange) {
  switch (change.op) {
    case "set":
      return (
        <>
          <span className="change-before">{change.before ?? "未设定"}</span>
          <span className="change-arrow" aria-hidden>→</span>
          <span className="change-after">{change.after}</span>
        </>
      );
    case "clear":
      return (
        <>
          <span className="change-before">{change.before ?? "未设定"}</span>
          <span className="change-arrow" aria-hidden>→</span>
          <span className="change-after">已清除</span>
        </>
      );
    case "update":
      return (
        <>
          「<span className="change-before">{change.before}</span>」
          <span className="change-arrow" aria-hidden>→</span>
          「<span className="change-after">{change.after}</span>」
        </>
      );
    case "remove":
      return <span className="change-before">已删除「{change.before}」</span>;
    case "add":
      return <span className="change-after">新增「{change.after}」</span>;
  }
}
