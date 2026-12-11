import type { CharacterStore } from "../state/character-store";
import type { NovelStore } from "../state/novel-store";
import type { OutlineStore } from "../state/outline-store";
import type { ChapterPlanSubmission } from "./agents/chapter-agent";
import type { OutlineSubmission } from "./agents/outline-agent";

type Proposal = OutlineSubmission | ChapterPlanSubmission;

interface RevisionTarget {
  novelId: string;
  novelStore: NovelStore;
  outlineStore: OutlineStore;
  nodes: readonly { id: string }[];
}

/** 只改规划文本。标题、幕章定位键、临时编号和角色 ID 继续使用确认时的值。 */
function project<T extends Proposal>(original: T, names: Map<string, string>, knownNames: string[]) {
  const draft = structuredClone(original);
  if (!names.size) return draft;
  // 用原提案一次匹配，长姓名优先，避免“林衡”改名误伤“林衡之”或重试时二次替换。
  const replacements = new Map(original.newCharacters.map(c => [c.name, names.get(c.tempId) ?? c.name]));
  const literals = [...new Set([...knownNames, ...replacements.keys()])].filter(Boolean)
    .sort((a, b) => b.length - a.length).map(name => RegExp.escape(name));
  const pattern = new RegExp(literals.join("|"), "gu");
  const rewrite = (text: string) => text.replace(pattern, name => replacements.get(name) ?? name);
  for (const person of draft.newCharacters) {
    person.name = names.get(person.tempId) ?? person.name;
    person.description = rewrite(person.description);
  }
  for (const f of draft.newForeshadows) {
    f.surfaceAction = rewrite(f.surfaceAction);
    f.hiddenTruth = rewrite(f.hiddenTruth);
  }
  if (new Set(draft.newForeshadows.map(f => f.surfaceAction)).size !== draft.newForeshadows.length) {
    throw new Error("改名后伏笔表面行为重复，请另取姓名");
  }
  if ("plan" in draft) {
    for (const chapter of draft.plan.chapters) {
      chapter.summary = rewrite(chapter.summary);
      for (const cast of chapter.characters) cast.role = rewrite(cast.role);
    }
  } else {
    draft.outline.logline = rewrite(draft.outline.logline);
    if (draft.outline.theme) draft.outline.theme = rewrite(draft.outline.theme);
    for (const part of draft.outline.parts) {
      part.summary = rewrite(part.summary);
      for (const act of part.acts) {
        act.summary = rewrite(act.summary);
        act.keyPlotPoints = act.keyPlotPoints.map(rewrite);
      }
    }
  }
  return draft;
}

function narrativeNodes(proposal: Proposal) {
  if ("plan" in proposal) return proposal.plan.chapters.map(c => ({ summary: c.summary, keyPlotPoints: null }));
  return proposal.outline.parts.flatMap(part => [
    { summary: part.summary, keyPlotPoints: null },
    ...part.acts.map(act => ({ summary: act.summary, keyPlotPoints: act.keyPlotPoints })),
  ]);
}

function previewLines(proposal: Proposal) {
  const lines = proposal.newCharacters.map(c => c.name + " · " + c.description);
  if ("plan" in proposal) {
    for (const c of proposal.plan.chapters) {
      lines.push(c.name + " · " + c.summary, ...c.characters.map(person => c.name + " · " + person.role));
    }
  } else {
    lines.push(proposal.outline.logline, proposal.outline.theme ?? "");
    for (const part of proposal.outline.parts) {
      lines.push(part.summary, ...part.acts.flatMap(act => [act.summary, ...act.keyPlotPoints]));
    }
  }
  return lines.concat(proposal.newForeshadows.flatMap(f => [f.surfaceAction, f.hiddenTruth]));
}

/** 已确认方案保持原样。恢复及每次改名都从同一基线和已批准的决定重建。 */
export function planningRevision<T extends Proposal>(original: T, store: CharacterStore, rootId: string) {
  const names = new Map<string, string>();
  for (const c of original.newCharacters) {
    const approved = store.approvedName(rootId, c.tempId);
    if (approved) names.set(c.tempId, approved);
  }
  const knownNames = [
    ...(original.directory ?? []).map(c => c.name),
    ...(original.aliases ?? []).map(c => c.alias),
  ];
  const current = project(original, names, knownNames);

  function preview(target: RevisionTarget, tempId: string, name: string) {
    if (original.aliases?.some(item => item.alias === name)) {
      throw new Error("本版大纲已将该称谓归并到已有角色，请另取姓名");
    }
    const next = project(original, new Map(names).set(tempId, name), knownNames);
    const before = previewLines(current);
    const changes = previewLines(next).flatMap((line, i) => line === before[i] ? [] : [before[i] + " → " + line]);
    return {
      changes,
      // 由 approveName 的事务调用，与作者决定一起提交。
      apply() {
        const previous = narrativeNodes(current);
        const revised = narrativeNodes(next);
        if (target.nodes.length !== revised.length) throw new Error("改名时规划节点数量不一致");
        revised.forEach((patch, index) => {
          const old = previous[index]!;
          if (JSON.stringify(old) === JSON.stringify(patch)) return;
          const id = target.nodes[index]!.id;
          const row = target.outlineStore.getOutlineNode(id);
          if (row?.novelId !== target.novelId || row.node.summary !== old.summary ||
              JSON.stringify(row.node.keyPlotPoints) !== JSON.stringify(old.keyPlotPoints)) {
            throw new Error("改名时规划内容已变化，请重新核对");
          }
          target.outlineStore.updateOutlineNode(id, patch);
        });
        if ("outline" in next && "outline" in current) {
          const { logline, theme } = next.outline;
          if (logline !== current.outline.logline || theme !== current.outline.theme) {
            target.novelStore.updateNovel(target.novelId, { description: logline, theme: theme ?? null });
          }
        }
        names.set(tempId, name);
        Object.assign(current, next);
      },
    };
  }
  return { current, preview };
}
