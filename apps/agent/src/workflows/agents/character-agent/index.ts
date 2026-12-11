import { tool } from "ai";
import { z } from "zod";
import { ReactTerminalError, type ReactLoopSession } from "../../../agents/workflow-context";
import { acceptedLoopResult, runLoop } from "../loop-runner";
import { createAskUserTool } from "../../../tools";
import type { UiChannel } from "../../../ui/channel";
import { characterSchema, type Character } from "@novel/shared";

/**
 * 字段协议：角色 Agent 可保存的字段（与 characterSchema 一一对应）。
 * required 集合 = 姓名 + 内核三维 + 背景 + 创作目的 + 结局方向，
 * 其中内核/背景/创作目的/结局方向为角色生成后固定不变的属性。
 */
export const FIELD_NAMES = [
  "name",
  "gender",
  "appearance",
  "desire",
  "fear",
  "narrativeRole",
  "background",
  "personality",
  "characterGoal",
  "creationPurpose",
  "trajectory",
  "endingDirection",
  "relationships",
] as const;

export type CharacterField = (typeof FIELD_NAMES)[number];

export const FIELD_SPECS: Record<CharacterField, { label: string; required: boolean; desc: string }> = {
  name: { label: "姓名", required: true, desc: "角色姓名" },
  gender: { label: "性别", required: false, desc: "性别" },
  appearance: { label: "外貌特征", required: false, desc: "外貌特点" },
  desire: { label: "核心渴望", required: true, desc: "内核：这个角色想要什么" },
  fear: { label: "核心恐惧", required: true, desc: "内核：这个角色害怕什么" },
  narrativeRole: { label: "叙事定位", required: true, desc: "内核：功能角色（主角/配角/反派等）" },
  background: { label: "背景", required: true, desc: "门派/师承/身世等背景信息" },
  personality: { label: "性格", required: false, desc: "决定做事方式与说话风格" },
  characterGoal: { label: "角色目的", required: false, desc: "故事线中的最终目的（如成为海贼王）" },
  creationPurpose: { label: "创作目的", required: true, desc: "创作者创建该角色所服务的东西" },
  trajectory: { label: "轨迹", required: false, desc: "概括性的人生轨迹" },
  endingDirection: { label: "结局方向", required: true, desc: "最终结局走向（如为主角牺牲）" },
  relationships: { label: "关系", required: false, desc: "与其他角色的概括性关系" },
};

/** 尚未确认保存的必填字段标签（供工具反馈与提示词构建） */
export function missingRequiredFields(
  record: Partial<Record<CharacterField, string>>,
): string[] {
  return FIELD_NAMES.filter(
    (f) => FIELD_SPECS[f].required && !(record[f] ?? "").trim(),
  ).map((f) => FIELD_SPECS[f].label);
}

/** 把逐字段确认后的记录组装并经 schema 校验为 Character（纯函数，可单测） */
export function assembleCharacter(
  record: Partial<Record<CharacterField, string>>,
): Character {
  return characterSchema.parse({
    basicInfo: {
      name: record.name ?? "",
      gender: record.gender,
      appearance: record.appearance,
    },
    core: {
      desire: record.desire ?? "",
      fear: record.fear ?? "",
      narrativeRole: record.narrativeRole ?? "",
    },
    background: record.background ?? "",
    personality: record.personality,
    characterGoal: record.characterGoal,
    creationPurpose: record.creationPurpose ?? "",
    trajectory: record.trajectory,
    endingDirection: record.endingDirection ?? "",
    relationships: record.relationships,
  });
}

/** 格式化完整角色卡：已迁至 ui/cli-channel（renderView 的 character-card 分支） */

const SYSTEM_PROMPT = `你是一名专业的小说角色策划。你的任务：通过与用户多轮对话，为一名新角色完成结构化角色卡。

角色卡字段（field 名 → 说明，标★为必填）：
- name ★姓名
- gender 性别
- appearance 外貌特征
- desire ★核心渴望（内核：这个角色想要什么）
- fear ★核心恐惧（内核：这个角色害怕什么）
- narrativeRole ★叙事定位（内核：主角/配角/反派等功能角色）
- background ★背景（门派/师承/身世等）
- personality 性格（决定做事方式与说话风格）
- characterGoal 角色目的（故事线中的最终目的，如「成为海贼王」）
- creationPurpose ★创作目的（创作者创建该角色所服务的东西，如「作为强敌逼出主角的成长」）
- trajectory 轨迹（概括性的人生轨迹）
- endingDirection ★结局方向（如「为主角牺牲」「被主角击败」）
- relationships 关系（与其他角色的概括性关系）

工作流程（ReAct）：
1. 阅读用户的初始角色描述，判断哪些字段已有可用信息；
2. 已有信息的字段按类型处理后再调用 save_field 保存：
   - 标识性字段（name / gender / narrativeRole）照存用户原词，不扩写：姓名只存名字本身（如「林澜」），性别只存性别（如「女」），叙事定位一句话以内（如「主角」）；名字来历、外貌等描述性内容属于其他字段，不得混入；
   - 其余描述性字段以用户描述为种子发散丰富——补充自然贴合的细节、形象与语气，扩写成 2~4 句饱满的角色设定文字；发散限于合理延展，不得与用户给出的事实相悖；
3. 缺失的必填字段：用 ask_user 向用户征集文本，一次只问一个字段，问题要具体（征集到的内容同样按上述规则处理后保存）；
4. save_field 会把丰富后的内容展示给用户确认：用户给出调整意见时，按反馈修正后重新保存该字段；用户放弃则跳过（仅可选字段可跳过）；
5. 所有必填字段均确认保存后，调用 submit_character 提交——工具会把完整角色卡展示给用户做最终确认：用户确认后角色创建结束；用户提出补充或调整意见时，用 ask_user / save_field 处理该反馈后再次调用 submit_character；
6. 可选字段：用户提及即可保存；用户未提及且非关键时可留空，不要反复纠缠。

原则：
- save_field 保存的是「创作再加工」而非原话照抄：在忠于用户核心设定的前提下让内容更丰满立体，短描述扩写成有画面感的设定，已较完整的描述做润色补足；用户确认时可继续调整；
- 保存「创作目的」时从创作者视角描述（该角色服务于故事的什么功能），而非角色自身的主观愿望；
- 同一本小说内角色姓名必须唯一。重名时工具会直接请作者另取姓名，以工具返回的姓名为准，同步核对其他字段中的称呼，不得自行改名。
- 已有角色会随对话提供，「关系」字段可引用他们。`;

/** 姓名冲突由作者处理，不让模型猜测另一位角色的名字。 */
async function availableCharacterName(
  proposed: string,
  isTaken: (name: string) => boolean,
  channel: UiChannel,
): Promise<string> {
  let name = proposed.trim();
  while (!name || isTaken(name)) {
    const reason = name ? `本书已有角色「${name}」` : "角色姓名不能为空";
    name = (await channel.askText(`${reason}，请为新角色另取姓名 > `)).trim();
  }
  return name;
}

/** 原卡已确认，但在写库前发生同名冲突。只修改新卡姓名，作者复核后才写库。 */
export async function confirmReplacementName(
  character: Character,
  isTaken: (name: string) => boolean,
  channel: UiChannel,
): Promise<Character> {
  for (;;) {
    const name = await availableCharacterName(character.basicInfo.name, isTaken, channel);
    const revised = { ...character, basicInfo: { ...character.basicInfo, name } };
    if (await channel.askConfirm("仅修改了姓名，确认保存这张角色卡？", {
      view: { kind: "character-card", character: revised },
    })) return revised;
  }
}

/**
 * 角色 Agent（ReAct）：接收用户初始角色描述，
 * 逐字段「用户输入 → 发散丰富 → 用户确认 → 保存」，必填字段齐全后组装返回角色卡。
 *
 * 恢复语义：作为 `character` 子实例的 `build_card` 阶段运行。逐字段确认属阶段内草稿，
 * 中断后重跑会重新询问未确认字段（设计文档明确允许）；整卡最终确认成功后写接纳凭据，
 * 恢复时直接交付同一张卡。
 */
export async function createCharacter(
  initialDescription: string,
  existingCharacters: readonly Character[] = [],
  channel: UiChannel,
  isNameTaken: (name: string) => boolean = name => existingCharacters.some(c => c.basicInfo.name.trim() === name),
): Promise<Character> {
  const accepted = acceptedLoopResult<Character>();
  if (accepted) return accepted;
  let session: ReactLoopSession | undefined;

  const record: Partial<Record<CharacterField, string>> = {};
  let submitted: Character | undefined;

  const existingLine =
    existingCharacters.length > 0
      ? `已有角色：${existingCharacters
          .map((c) => `${c.basicInfo.name}（${c.core.narrativeRole}）`)
          .join("、")}\n\n`
      : "";

  const saveField = tool({
    description:
      "把某个字段的内容保存到角色卡。描述性字段（背景/渴望/恐惧/性格/外貌等）以用户描述为种子发散丰富后保存（不照抄原话）；标识性字段（name/gender/narrativeRole）照存用户原词不扩写（姓名只存名字本身、性别只存性别、叙事定位一句话以内）。调用后会展示内容请用户确认；用户要求调整时需按反馈修正后重新保存该字段。",
    inputSchema: z.object({
      field: z.enum(FIELD_NAMES).describe("要保存的字段名"),
      summary: z
        .string()
        .min(1)
        .describe("该字段的保存内容：标识性字段为用户原词；描述性字段为发散丰富后的设定文字（2~4 句，含贴合的细节与形象）"),
    }),
    execute: async ({ field, summary }) => {
      const label = FIELD_SPECS[field].label;
      if (field === "name") summary = await availableCharacterName(summary, isNameTaken, channel);
      // 摘要作为确认视图与提问原子绑定：并发调用 save_field 时提示语按队列顺序逐个出现，
      // 用户始终知道自己在确认哪个字段
      const confirmed = await channel.askConfirm("确认保存该字段？", {
        default: true,
        view: { kind: "field-summary", label, summary },
      });
      if (confirmed) {
        record[field] = summary;
        return {
          ok: true as const,
          field,
          ...(field === "name" ? { name: summary } : {}),
          missingRequired: missingRequiredFields(record),
        };
      }
      const feedback = await channel.askText(
        `请说明【${label}】需要调整的地方（直接回车表示放弃本次保存）> `,
        { optional: true },
      );
      if (feedback.length === 0) {
        return { ok: false as const, field, note: "用户放弃本次保存" };
      }
      return { ok: false as const, field, feedback };
    },
  });

  const submitCharacter = tool({
    description:
      "所有必填字段（姓名、核心渴望、核心恐惧、叙事定位、背景、创作目的、结局方向）均确认保存后调用。会把完整角色卡展示给用户做最终确认：用户确认完成后角色创建结束；用户提出补充或调整意见时，需用 ask_user / save_field 处理后再次调用。",
    inputSchema: z.object({}),
    execute: async () => {
      const missing = missingRequiredFields(record);
      if (missing.length > 0) {
        return { ok: false as const, missing, note: "请继续用 ask_user 补全上述字段" };
      }
      // 逐字段确认期间，其他入口可能已经写入同名角色。
      record.name = await availableCharacterName(record.name ?? "", isNameTaken, channel);
      const assembled = assembleCharacter(record);
      const confirmed = await channel.askConfirm("以上角色卡是否确认完成？", {
        default: true,
        view: { kind: "character-card", character: assembled },
      });
      if (confirmed) {
        submitted = assembled;
        // 整卡最终确认成功后立即写接纳凭据：断电恢复不必让用户再确认一遍
        session?.acceptResult(assembled);
        return { ok: true as const };
      }
      const feedback = await channel.askText("请说明需要补充或调整的内容> ");
      return {
        ok: false as const,
        feedback,
        name: assembled.basicInfo.name,
        note: "用户要求调整，请处理该反馈后重新提交",
      };
    },
  });

  const result = await runLoop({
    activity: { channel, name: "角色 Agent", input: initialDescription },
    system: SYSTEM_PROMPT,
    prompt: `${existingLine}用户对新角色的初始描述：\n${initialDescription}`,
    tools: {
      ask_user: createAskUserTool("角色Agent", channel),
      save_field: saveField,
      submit_character: submitCharacter,
    },
    // 不设 stopTool：submit_character 校验失败时（缺必填字段）循环必须继续，
    // 而 hasToolCall 会在工具被调用时无条件停止，故仅用 maxSteps 兜底
    maxSteps: 30,
    isDone: () => submitted !== undefined,
    continuationHint:
      "若所有必填字段均已确认保存，请立即调用 submit_character 工具提交角色卡；否则继续用 ask_user / save_field 补全，不要只输出文本。",
  }, (loop) => { session = loop; });

  if (!submitted) {
    throw new ReactTerminalError(
      `角色 Agent 未能在 ${result.stepCount} 步内完成角色卡（缺失：${missingRequiredFields(record).join("、") || "未知"}）。最后输出：\n${result.text}`,
    );
  }
  return submitted;
}
