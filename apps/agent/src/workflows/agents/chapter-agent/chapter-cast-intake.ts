import type { ChapterPlan, CharacterRef } from "@novel/shared";
import type { OutlineStore } from "../../../state/outline-store";

export function bindChapterCasts(options: {
  novelId: string;
  actNodeId: string;
  chapters: ChapterPlan["chapters"];
  chapterNodes: { id: string; name: string }[];
  resolve: (ref: CharacterRef) => string;
  outlineStore: OutlineStore;
}) {
  const { chapters, chapterNodes, outlineStore, novelId, actNodeId, resolve } = options;
  if (chapters.length !== chapterNodes.length) throw new Error("章节检查点不完整");
  const entries = chapters.map((chapter, i) => {
    const node = chapterNodes[i];
    if (!node || node.name !== chapter.name) throw new Error("章节对应错误：" + chapter.name);
    return {
      chapterId: node.id,
      characters: chapter.characters.map(c => ({ characterId: resolve(c.characterRef), role: c.role })),
    };
  });
  outlineStore.setChapterCharacters(novelId, actNodeId, entries);
  return { boundChapters: entries.length, totalBindings: entries.reduce((n, e) => n + e.characters.length, 0) };
}
