import { z } from "zod";

export const characterRefSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("existing"), characterId: z.uuid() }),
  z.strictObject({ kind: z.literal("new"), tempId: z.string().trim().min(1) }),
]);
export type CharacterRef = z.infer<typeof characterRefSchema>;
export const directorySchema = z.array(z.object({ id: z.uuid(), name: z.string(), narrativeRole: z.string() }));
export type Directory = z.infer<typeof directorySchema>;
export const castSchema = z.array(z.object({
  characterId: z.uuid(), name: z.string(), role: z.string().trim().min(1),
}));

export function refKey(ref: CharacterRef) {
  return ref.kind === "new" ? "new:" + ref.tempId : "existing:" + ref.characterId;
}

export function characterLabel(view: {
  directory?: Directory;
  newCharacters?: { tempId: string; name: string }[];
}, ref: CharacterRef) {
  return ref.kind === "new"
    ? (view.newCharacters?.find(c => c.tempId === ref.tempId)?.name ?? ref.tempId) + "（拟新增）"
    : (view.directory?.find(c => c.id === ref.characterId)?.name ?? ref.characterId) + "（已有）";
}

export function characterUses(view: {
  plan?: { chapters: { name: string; characters: { characterRef: CharacterRef }[] }[] };
  newForeshadows?: { surfaceAction: string; characterRefs: CharacterRef[] }[];
}, tempId: string) {
  const uses = (ref: CharacterRef) => ref.kind === "new" && ref.tempId === tempId;
  const labels = [
    ...(view.plan?.chapters ?? []).filter(c => c.characters.some(x => uses(x.characterRef))).map(c => c.name),
    ...(view.newForeshadows ?? []).filter(f => f.characterRefs.some(uses)).map(f => "伏笔「" + f.surfaceAction + "」"),
  ];
  return labels.length ? "（" + labels.join("、") + "）" : "";
}
