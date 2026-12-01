import { generateObject } from "ai";
import { model } from "../../../providers/agent-model";
import type { UiChannel } from "../../../ui/channel";
import { characterSchema, type Character, type Worldview } from "@novel/shared";
import { getDefaultNovelStore, type NovelStore } from "../../../state/novel-store";
import { getDefaultWorldviewStore, type WorldviewStore } from "../../../state/worldview-store";
import { getDefaultCharacterStore, type CharacterStore } from "../../../state/character-store";
import { WorkflowInstanceStore } from "../../../state/workflow-instance-store";
import { SessionCancellation } from "../../../agents/cancellation";
import { runWorkflow, type WorkflowRunNotice } from "../../../agents/workflow-runner";
import { currentAbortSignal } from "../../../agents/cancellation";
import type { WorkflowContext } from "../../../agents/workflow-context";

/** 润色要求补齐全部字段；使用独立输出契约，兼容 OpenAI 严格 schema，
 * 角色卡的存储与输入仍允许省略可选字段。 */
const polishedCharacterSchema = characterSchema.extend({
  basicInfo: characterSchema.shape.basicInfo.required(),
}).required();

export interface PolishCharacterOptions {
  /** 交互通道（终端 / 协议 / 测试替身），业务交互的唯一出口 */
  channel: UiChannel;
  /** 目标小说创作 ID */
  novelId: string;
  /** 编辑流传角色主键（校验存在与归属）；新建流（角色尚未入库）不传 */
  characterId?: string;
  /** 表单当前值：用户填写的角色卡，润色的种子内容（可只填部分字段） */
  form: Character;
  novelStore?: NovelStore;
  worldviewStore?: WorldviewStore;
  characterStore?: CharacterStore;
  /** 运行实例 store；缺省用默认连接（测试可替换） */
  instanceStore?: WorkflowInstanceStore;
  /** 恢复指定根运行 ID（润色重连可重发结果，不重新润色） */
  resumeRunId?: string;
  /** 根实例就绪回调 */
  onRun?: WorkflowRunNotice;
  /** 外部取消信号 */
  cancellation?: SessionCancellation;
}

export interface PolishCharacterResult {
  novelId: string;
  /** 润色后的完整角色卡——只回填客户端表单，不自动入库 */
  character: Character;
}

/**
 * 角色 AI 润色工作流（客户端角色编辑/新建表单的「AI 润色」按钮）：
 * 以用户表单当前值为种子、结合库内世界观，单轮 LLM 结构化输出全字段润色后的角色卡。
 * 无确认门——确认在客户端表单层（用户审阅润色结果自行提交或再次润色）。
 * 前置校验：小说存在、世界观已确认（润色依据）；编辑流另校验角色存在且同小说。
 * 校验失败抛可读错误，由调用方（协议入口）转为 fatal error 消息。
 */
export async function polishCharacter(options: PolishCharacterOptions): Promise<PolishCharacterResult> {
  const { channel, novelId, characterId, form } = options;
  const novelStore = options.novelStore ?? getDefaultNovelStore();
  const worldviewStore = options.worldviewStore ?? getDefaultWorldviewStore();
  const characterStore = options.characterStore ?? getDefaultCharacterStore();
  const instanceStore = options.instanceStore ?? new WorkflowInstanceStore(novelStore.database);

  // 运行实例引用 novels 外键：小说不存在时先给可读错误（不建无主运行行）
  if (!novelStore.getNovel(novelId)) {
    throw new Error(`小说不存在，无法润色角色：${novelId}`);
  }

  // 润色是单次表单请求：只按 runId 恢复（由客户端经 resume 入口显式发起）。
  // 每次点击「AI 润色」都新建根——按「小说 + 角色」复用最近一次根会让第二次点击
  // 直接返回上一次的结果，用户改了表单也拿不到新润色。`reusePending: false` 关掉
  // 调度器的隐式接续，唯一索引也已把润色排除在「同目标至多一个未完成根」之外。
  if (options.resumeRunId && !instanceStore.get(options.resumeRunId)) {
    throw new Error("需要恢复的工作流不存在");
  }
  const run = await runWorkflow(
    {
      store: instanceStore,
      novelId,
      kind: "polish-character",
      targetId: polyTargetKey(characterId),
      reusePending: false,
      channel,
      ...(options.resumeRunId === undefined
        ? {}
        : { resumeRunId: options.resumeRunId, resumeCompleted: true }),
      ...(options.onRun === undefined ? {} : { onRun: options.onRun }),
      ...(options.cancellation === undefined ? {} : { cancellation: options.cancellation }),
    },
    (context) => runPolish(context, {
      novelId, characterId, form, channel, novelStore, worldviewStore, characterStore,
    }),
  );
  return run.result;
}

/**
 * 润色请求的定位键：编辑流用角色 ID，新建流用固定占位。
 * 仅用于运行行上的目标标识（恢复摘要展示与恢复时的角色归属校验）；
 * 是否复用既有根由调度器的 reusePending 决定，不参与本键比较。
 */
function polyTargetKey(characterId: string | undefined): string | null {
  return characterId === undefined ? null : characterId;
}

async function runPolish(
  context: WorkflowContext,
  options: {
    novelId: string;
    characterId: string | undefined;
    form: Character;
    channel: UiChannel;
    novelStore: NovelStore;
    worldviewStore: WorldviewStore;
    characterStore: CharacterStore;
  },
): Promise<PolishCharacterResult> {
  const { channel, novelId, characterId, form } = options;
  const novelStore = options.novelStore;
  const worldviewStore = options.worldviewStore;
  const characterStore = options.characterStore;

  // validate_form：前置校验；种子表单作为阶段 input 持久化，重连不依赖客户端重传
  const { novel, worldview, seedForm } = await context.runStage("validate_form", { form, characterId: characterId ?? null }, () => {
    const novel = novelStore.getNovel(novelId);
    if (!novel) {
      throw new Error(`小说不存在，无法润色角色：${novelId}`);
    }
    if (characterId !== undefined) {
      const stored = characterStore.getCharacter(characterId);
      if (!stored) {
        throw new Error(`角色不存在，无法润色：${characterId}`);
      }
      if (stored.novelId !== novelId) {
        throw new Error(`角色不属于该小说，无法润色：${characterId}`);
      }
    }
    const storedWorldview = worldviewStore.getWorldview(novelId);
    if (!storedWorldview) {
      throw new Error("该小说世界观未确认（库中无记录），无法润色角色");
    }
    return { novel, worldview: storedWorldview.worldview, seedForm: form };
  });

  // polish：单轮结构化润色。命中阶段结果即复用，恢复不重复花费模型调用
  const character = await context.runStage("polish", { form: seedForm }, () =>
    doPolish(novel, worldview, seedForm, channel));
  return { novelId, character };
}

/** 单轮润色调用本体（供阶段执行；无副作用，结果由阶段缓存）。 */
async function doPolish(
  novel: { name: string | null },
  worldview: Worldview,
  form: Character,
  channel: UiChannel,
): Promise<Character> {
  channel.notify(
    `\u{1F9D9} 角色 AI 润色中（《${novel.name ?? "未命名小说"}》· ${form.basicInfo.name || "未命名角色"}）…`,
  );
  const { object: polished } = await generateObject({
    model,
    schema: polishedCharacterSchema,
    // 取消信号透传：宿主停止时打断这次单轮润色
    abortSignal: currentAbortSignal(),
    prompt: [
      "你是一名专业的小说角色设定编辑。请结合下面的小说世界观，对用户填写的角色卡做全字段润色。",
      "",
      "【小说世界观】",
      JSON.stringify(worldview, null, 2),
      "",
      "【用户填写的角色卡（润色种子，可能只填了部分字段）】",
      JSON.stringify(form, null, 2),
      "",
      "润色要求：",
      "1. 忠实原意：用户已填字段中的事实设定（姓名、身份、关系、渴望、恐惧、结局方向等）不得改变或删除，不得新增与原意冲突的设定；",
      "2. 描述性内容（外貌/背景/性格/角色目的/轨迹/关系）在原意基础上扩写丰富，补充贴合世界观的细节，各 2~4 句，表达凝练生动；",
      "3. basicInfo.name 保持不变；core（渴望/恐惧/叙事定位）、background、creationPurpose、endingDirection 语义不变，仅优化表达；",
      "4. 用户留空的可选字段（性别/外貌/性格/角色目的/轨迹/关系）结合世界观与角色卡其余内容合理补全，不得留空；",
      "5. 只输出润色后的角色卡，严格符合 schema。",
    ].join("\n"),
  });
  channel.notify("\u{1F9D9} 润色完成，已回填表单（尚未入库，确认后请提交）");
  return polished;
}
