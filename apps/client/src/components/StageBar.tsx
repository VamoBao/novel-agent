import type { Stage } from "@novel/shared";

/** 新建小说全流程的八阶段（「章节」阶段属单幕章节规划会话，不经此进度条） */
const STAGES: Stage[] = [
  "type",
  "pov",
  "audience",
  "worldview",
  "character",
  "conflict",
  "plot-direction",
  "outline",
];
const LABELS: Record<Stage, string> = {
  type: "类型",
  pov: "视角",
  audience: "受众",
  worldview: "世界观",
  character: "角色",
  conflict: "冲突",
  "plot-direction": "剧情走向",
  outline: "大纲",
  chapter: "章节",
};

/** 七阶段进度条：已过打勾、当前高亮、未到灰 */
export function StageBar({ current }: { current: Stage | null }) {
  return (
    <ol className="stagebar">
      {STAGES.map((stage) => {
        const currentIndex = current ? STAGES.indexOf(current) : -1;
        const stageIndex = STAGES.indexOf(stage);
        const state =
          currentIndex === -1 || stageIndex < currentIndex
            ? "done"
            : stageIndex === currentIndex
              ? "active"
              : "todo";
        return (
          <li key={stage} className={`stage ${state}`}>
            {LABELS[stage]}
          </li>
        );
      })}
    </ol>
  );
}
