import { z } from "zod";
import { tool } from "ai";
import { ReactTerminalError } from "../../../agents/workflow-context";
import { runLoop } from "../loop-runner";
import type { UiChannel } from "../../../ui/channel";
import {
  characterSchema,
  type Character,
  type NewCharacterOutline,
  type Outline,
  type Worldview,
} from "@novel/shared";
import { getDefaultCharacterStore, type CharacterStore, type StoredCharacter } from "../../../state/character-store";

const SYSTEM_PROMPT = `你是一名专业的小说角色策划。你的任务：依据世界观与大纲，为「新增角色清单」中的每个角色自动填写完整角色卡并调用 save_character 入库。

填写要求：
1. name 必须原样使用清单中的角色名，不得增删改（改名漂移会被拒绝）；
2. 必填字段（姓名 / 核心渴望 / 核心恐惧 / 叙事定位 / 背景 / 创作目的 / 结局方向）必须填充：
   - 从大纲中该角色的登场情节与清单中的一句话定位推断叙事定位（主角/配角/反派等功能角色）与剧情功能；
   - 创作目的从创作者视角描述（该角色服务于故事的什么功能，如「作为强敌逼出主角的成长」）；
   - 结局方向与大纲走向一致，不得与大纲结局矛盾；
3. 可选字段（性别 / 外貌 / 性格 / 角色目的 / 轨迹 / 关系）在大纲与世界观有依据时一并填充，无依据留空；关系引用其他角色时使用其真实名字；
4. 遵守世界观设定与 taboos（禁忌），不得虚构与之冲突的设定。

按清单逐个处理：每张卡填完即调用 save_character（入参 = tempId 与完整角色卡字段），全部入库后任务结束。save_character 返回的 remaining 列出尚未入库的角色，请继续处理直到清单清空。`;

export interface AutoCreateCharactersOptions {
  /** 目标小说创作 ID（characters.novel_id 外键） */
  novelId: string;
  rootId: string;
  guard: () => void;
  /** 世界观（角色卡设定的依据之一） */
  worldview: Worldview;
  /** 已确认的大纲本体（角色登场情节与定位的依据） */
  outline: Outline;
  /** 附加上下文（如章节规划的「章名+概述」全文），存在时追加进 prompt 供填卡参考 */
  extraContext?: string;
  /** 冲突改名的作者复核与同事务修订。 */
  previewRename?: (tempId: string, name: string) => { changes: string[]; apply(): void };
  source?: "大纲" | "新版大纲" | "章节规划";
  /** 待自动创建的新增角色清单 */
  newCharacters: NewCharacterOutline[];
  /** 角色库已有角色（供关系字段引用与重名守卫） */
  existingCharacters: Character[];
  /** 作者处理同名冲突，按实际创建和复用情况通报进度。 */
  channel: UiChannel;
  /** 角色持久化 store；缺省默认 SQLite store（测试可替换） */
  characterStore?: CharacterStore;
}

export async function autoCreateCharacters(
  options: AutoCreateCharactersOptions,
): Promise<StoredCharacter[]> {
  const { novelId, rootId, guard, worldview, existingCharacters, channel } = options;
  const characterStore = options.characterStore ?? getDefaultCharacterStore();
  const newCharacters: NewCharacterOutline[] = [];
  const created: StoredCharacter[] = [];
  const reused: StoredCharacter[] = [];
  function report() {
    if (created.length) {
      channel.notify(`✨ 本次${options.source ?? "规划"}新增 ${created.length} 个角色已自动入库：${created.map(c => c.character.basicInfo.name).join("、")}`);
    }
    if (reused.length) channel.notify("已复用角色：" + reused.map(c => c.character.basicInfo.name).join("、"));
    return created;
  }
  for (const declaration of options.newCharacters) {
    guard();
    const prior = characterStore.planned(novelId, rootId, declaration.tempId);
    if (prior) continue;
    const item = { ...declaration, name: characterStore.approvedName(rootId, declaration.tempId) ?? declaration.name };
    const conflict = characterStore.listCharacters(novelId).find(c => c.character.basicInfo.name.trim() === item.name);
    if (conflict) {
      const choice = await channel.askSelect("确认后已有同名角色「" + item.name + "」：" + conflict.character.core.narrativeRole,
        ["暂停", "使用已有角色", "另取姓名"]);
      if (choice === "使用已有角色") {
        reused.push(characterStore.commitPlanned(novelId, rootId, item.tempId, conflict.id, guard));
        continue;
      }
      if (choice !== "另取姓名") throw new Error("同名角色待处理：" + item.name);
      item.name = (await channel.askText("请输入新姓名")).trim();
      if (!item.name || characterStore.hasCharacterName(novelId, item.name) ||
          options.newCharacters.some(c => c.name === item.name) || newCharacters.some(c => c.name === item.name)) {
        throw new Error("新姓名无效或重复");
      }
      const revision = options.previewRename?.(item.tempId, item.name);
      const changes = revision?.changes.join("\n") ?? item.description;
      if (!await channel.askConfirm(`确认新建「${item.name}」并同步以下规划内容？\n${changes}`)) {
        throw new Error("改名尚未确认");
      }
      characterStore.approveName(novelId, rootId, item.tempId, item.name, guard, revision?.apply);
    }
    newCharacters.push(item);
  }
  if (!newCharacters.length) return report();
  const source = options.source === "章节规划" ? "本幕规划" : options.source ?? "规划";
  channel.notify(`✨ ${source}引入了 ${newCharacters.length} 个新角色，正在自动填充角色卡并入库…`);
  // 改名可能同时影响其他人的定位，全部冲突处理完再取最新材料。
  const { outline, extraContext } = options;
  const descriptions = new Map(options.newCharacters.map(c => [c.tempId, c.description]));
  for (const c of newCharacters) c.description = descriptions.get(c.tempId) ?? c.description;
  if (new Set(newCharacters.map(c => c.name)).size !== newCharacters.length) throw new Error("新增角色重名，请复核");
  const pending = new Map(newCharacters.map(c => [c.tempId, c.name]));
  const savedIds = new Set<string>();
  const saveCharacter = tool({
    description:
      "保存一个清单内新增角色的完整角色卡并入库。入参必须严格符合角色卡 schema；name 必须原样使用清单中的角色名。每个角色只保存一次。",
    inputSchema: characterSchema.extend({ tempId: z.string().min(1) }),
    execute: async (character) => {
      const name = character.basicInfo.name.trim();
      const { tempId } = character;
      if (pending.get(tempId) !== name) {
        return { ok: false as const, note: `「${character.basicInfo.name}」不在待创建清单内，只能为清单角色创建角色卡：${newCharacters.map((c) => c.name).join("、")}` };
      }
      if (savedIds.has(tempId)) {
        return { ok: false as const, note: `「${name}」已入库，请勿重复保存` };
      }
      const stored = characterStore.commitPlanned(novelId, rootId, tempId, characterSchema.parse(character), guard);
      savedIds.add(tempId);
      created.push(stored);
      channel.notify(`✨ 新角色已自动入库：${stored.character.basicInfo.name}（${stored.character.core.narrativeRole}）`);
      const remaining = newCharacters.filter((c) => !savedIds.has(c.tempId)).map((c) => ({ tempId: c.tempId, name: c.name }));
      return { ok: true as const, saved: name, remaining };
    },
  });

  const result = await runLoop({
    activity: { channel, name: "角色补全 Agent", input: newCharacters.map((c) => `${c.name}：${c.description}`).join("\n") },
    system: SYSTEM_PROMPT,
    prompt: [
      `世界观（JSON）：\n${JSON.stringify(worldview, null, 2)}`,
      `大纲（JSON）：\n${JSON.stringify(outline, null, 2)}`,
      ...(extraContext ? [extraContext] : []),
      existingCharacters.length > 0
        ? `角色库已有角色：${existingCharacters.map((c) => `${c.basicInfo.name}（${c.core.narrativeRole}）`).join("、")}`
        : "角色库暂无角色",
      `新增角色清单（共 ${newCharacters.length} 个，逐个创建）：\n${newCharacters.map((c) => `- ${c.tempId} ${c.name}——${c.description}`).join("\n")}`,
    ].join("\n\n"),
    tools: { save_character: saveCharacter },
    maxSteps: 4 + newCharacters.length * 2,
    isDone: () => savedIds.size >= pending.size,
    continuationHint: "还有清单角色未入库，请继续为它们填写角色卡并调用 save_character，不要只输出文本。",
    // 未接纳的重跑使用新上下文：按根实例映射补齐未入库卡，不重复创建
  }, () => {});

  if (savedIds.size < pending.size) {
    throw new ReactTerminalError(
      `角色自动创建 Agent 未能完成全部 ${pending.size} 个新增角色的入库（已完成：${[...savedIds].join("、") || "无"}）。最后输出：\n${result.text}`,
    );
  }
  return report();
}
