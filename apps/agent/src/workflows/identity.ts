import {
  chapterPlanSchema, characterRefSchema, newCharacterSchema, refKey,
  type CharacterRef, type Directory, type ChapterPlan, type NewCharacterOutline, type View,
} from "@novel/shared";
import type { CharacterStore, OutlineAlias } from "../state/character-store";
import type { UiChannel } from "../ui/channel";

export const identityPrompt = '按作者知情范围规划，使用规范姓名。称谓、伪装和揭晓时机写入概述或本章作用，不另建人物。已有角色引用 {kind:"existing",characterId:目录中的UUID}，新人物引用 {kind:"new",tempId:"N1"}。在 newCharacters 中逐人声明 {tempId,name,description}，description 是跨章定位，编号唯一且跨章复用。伏笔 characterRefs 使用同一组引用。';

export function directory(store: CharacterStore, novelId: string): Directory {
  return store.listCharacters(novelId).map(({ id, character }) => ({
    id, name: character.basicInfo.name, narrativeRole: character.core.narrativeRole,
  }));
}

interface Proposal {
  newCharacters: NewCharacterOutline[];
  newForeshadows: { characterRefs: CharacterRef[] }[];
  plan?: ChapterPlan;
  aliases?: OutlineAlias[];
}

export function identityError(p: Proposal, rows: Directory, checkNames = true): string | undefined {
  if (!newCharacterSchema.array().safeParse(p.newCharacters).success || !Array.isArray(p.newForeshadows) ||
      (p.plan !== undefined && !chapterPlanSchema.safeParse(p.plan).success)) return "角色声明或登场名单不完整，旧规划无法恢复，请重新规划";
  const names = new Set(checkNames ? rows.map(c => c.name.trim()) : []);
  for (const { alias, characterId } of p.aliases ?? []) {
    if (!rows.some(row => row.id === characterId)) return "归并目标不属于本书：" + alias;
    if (p.newCharacters.some(c => c.name.trim() === alias)) {
      return `「${alias}」已归并，请移除新增声明并引用已有角色 ${characterId}`;
    }
  }
  const temps = new Set<string>();
  for (const c of p.newCharacters) {
    if (temps.has(c.tempId)) return "重复的临时编号：" + c.tempId;
    if (names.has(c.name.trim())) return "新增角色与本书或声明重名：" + c.name;
    names.add(c.name.trim());
    temps.add(c.tempId);
  }
  const seen = new Set<string>();
  const valid = (r: CharacterRef) => r.kind === "new" ? temps.has(r.tempId) : rows.some(c => c.id === r.characterId);
  for (const chapter of p.plan?.chapters ?? []) {
    for (const { characterRef: r } of chapter.characters) {
      if (!valid(r)) return chapter.name + " 引用了未知角色 " + refKey(r);
      if (r.kind === "new") seen.add(r.tempId);
    }
  }
  if (p.plan) for (const id of temps) if (!seen.has(id)) return "新增角色未在任何章登场：" + id;
  for (const [i, f] of p.newForeshadows.entries()) {
    if (!characterRefSchema.array().min(1).safeParse(f.characterRefs).success ||
        new Set(f.characterRefs.map(refKey)).size !== f.characterRefs.length || !f.characterRefs.every(valid)) {
      return "伏笔 " + (i + 1) + " 的角色引用缺失、重复或不属于本书，请检查 characterRefs";
    }
  }
}

export function checkProposal(p: Proposal & { identityVersion: 1 }, store: CharacterStore, novelId: string) {
  if (p.identityVersion !== 1) throw new Error("旧规划缺少角色身份版本，无法恢复，请重新规划");
  const error = identityError(p, directory(store, novelId), false);
  if (error) throw new Error(error);
}

export function resolver(store: CharacterStore, novelId: string, rootId: string) {
  return (r: CharacterRef) => {
    const row = r.kind === "new" ? store.planned(novelId, rootId, r.tempId) : store.getCharacter(r.characterId);
    if (!row || row.novelId !== novelId) throw new Error("缺少本书角色映射：" + refKey(r));
    return row.id;
  };
}

/** 否决后可选择修改意见或归并。每次归并都重新展示全案，最终确认才接纳。 */
export async function confirmIdentities(channel: UiChannel, p: Proposal, rows: Directory, view: () => View) {
  while (true) {
    const mergeable = p.newCharacters.length > 0 && rows.length > 0;
    const decisions = p.aliases?.map(({ alias, characterId }) =>
      `「${alias}」对应「${rows.find(row => row.id === characterId)?.name}」`) ?? [];
    const question = [
      ...(decisions.length ? ["本版大纲身份对应为" + decisions.join("、") + "。"] : []),
      p.plan ? "以上章节规划是否确认？" : "以上大纲是否确认？",
      ...(mergeable ? ["如需归并人物，请选择调整方案。"] : []),
    ].join("");
    if (await channel.askConfirm(question, { default: true, view: view() })) return true;
    if (!mergeable) return false;
    const choices = p.newCharacters.map(c => "归并「" + c.name + "」");
    const selection = await channel.askSelect("如何调整方案？", ["提交修改意见", ...choices]);
    const source = p.newCharacters[choices.indexOf(selection)];
    if (!source) return false;
    const targets = rows.map((c,i) => (i+1) + ". " + c.name + " · " + c.narrativeRole);
    const target = rows[targets.indexOf(await channel.askSelect("将「" + source.name + "」归并到", targets))];
    if (!target) throw new Error("未选择本书角色");
    const replace = (r: CharacterRef): CharacterRef => r.kind === "new" && r.tempId === source.tempId
      ? { kind: "existing", characterId: target.id } : r;
    for (const chapter of p.plan?.chapters ?? []) {
      const cast = new Map<string, typeof chapter.characters[number]>();
      for (const item of chapter.characters) {
        const characterRef = replace(item.characterRef);
        const key = refKey(characterRef);
        const prior = cast.get(key);
        let role = item.role;
        if (prior) {
          do {
            role = (await channel.askText(chapter.name + " 中请合并 " + target.name + " 的作用（" + prior.role + " / " + role + "）")).trim();
          } while (!role);
        }
        cast.set(key, { characterRef, role });
      }
      chapter.characters = [...cast.values()];
    }
    for (const f of p.newForeshadows) {
      f.characterRefs = [...new Map(f.characterRefs.map(replace).map(r => [refKey(r), r])).values()];
    }
    p.aliases?.push({ alias: source.name, characterId: target.id });
    p.newCharacters.splice(p.newCharacters.indexOf(source), 1);
    channel.notify("已将「" + source.name + "」归并到「" + target.name + "」。请复核概述、揭晓时机与作用，如需改写请选择否并提交修改意见。");
  }
}
