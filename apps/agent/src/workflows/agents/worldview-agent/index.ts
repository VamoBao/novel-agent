import { tool } from "ai";
import { z } from "zod";

import { ReactTerminalError, type ReactLoopSession } from "../../../agents/workflow-context";
import { currentSession, runLoop } from "../loop-runner";
import { createAskUserTool } from "../../../tools";
import type { UiChannel } from "../../../ui/channel";
import { worldviewSchema, type Worldview } from "@novel/shared";
import {
  applyRevision,
  buildWorldviewView,
  feedbackClauses,
  rebuildLoopState,
  revisionSchema,
  snapshotOf,
  toWorldview,
  unaddressedClauses,
  worldviewSubmissionSchema,
  type WorldviewLoopState,
} from "./revision";

const SUBMIT_TOOL = "submit_worldview";
const REVISE_TOOL = "revise_worldview";

/** 接纳凭据的格式标记：旧语义（提交即接纳）的凭据没有标记，恢复时不交付 */
export const ACCEPTED_WORLDVIEW_FORMAT = "worldview-confirmed-v1";

interface AcceptedWorldview {
  format: typeof ACCEPTED_WORLDVIEW_FORMAT;
  worldview: Worldview;
}

const SYSTEM_PROMPT = `你是一名专业的小说世界观架构师。你的任务：把用户提供的初始世界观描述，通过与用户多轮对话，加工成完整的结构化世界观知识。

工作流程（ReAct）：
1. 对照下方「世界观知识结构」逐项检查用户的初始描述；
2. 发现缺失或含糊的条目，用 ask_user 工具向用户提问澄清——每次只问一个问题，问题要具体、必要时给出候选示例；
3. 根据用户的回答继续检查，直到各项内容足够支撑大纲创作；
4. 整理完成后调用 submit_worldview，参数携带完整世界观；
5. 用户确认后任务结束。用户要求修改时，工具会返回反馈原文、按标点切分的反馈短句（带序号）和当前草稿快照：
   - 把反馈按修改点拆开，一个修改点一条修改，调用 revise_worldview；每条修改的 sources 写它响应的短句序号，一个短句可以对应多条修改；
   - 只改反馈涉及的字段，其余字段不得重写；
   - 不采纳的短句写进 ignored 并给出原因；
   - 禁忌按快照里的序号定位，expected 照抄该条当前原文；同一批修改按顺序生效，同一条禁忌先修改后删除时 expected 用修改后的文本，序号仍按批开始时的编号；新增禁忌不得与现有条目重复；
   - 反馈含义不清时先用 ask_user 问清再改；
   - 修改完成后不带参数调用 submit_worldview，请用户再次确认。

世界观知识结构（即首次 submit_worldview 的参数）：
- background.geography【必需】背景地理位置：xx世界、xx大陆、xx市等，可为架空（如维斯特洛大陆）
- background.fantasyAttributes【必需键，可填 null】架空属性：与现实不同的规则体系（魔法、修仙等）。世界观基于现实时填 null
- background.realWorldMapping【必需键，可填 null】现实世界映射：政治/经济等运行模式对应的现实原型。不适用时填 null
- taboos【必需，至少 1 条】本世界观下绝对不能发生的事情、绝对不能出现的内容。例如设定为古代则不能出现现代物品或概念（穿越类题材除外）

提问原则：
- 只问对构建小说大纲有影响的问题，不纠结琐碎细节；
- 用户表示“不清楚/你决定”时，基于常识与题材惯例给出合理设定；
- 最多向用户提问 6 次，之后基于已有信息整理提交，不要拖延。`;

/**
 * 世界观 Agent（ReAct）：接收用户初始世界观描述，多轮追问补全后，
 * 经作者确认才交出结构化世界观；作者拒绝时按反馈逐字段修订（revise_worldview）。
 *
 * 恢复语义：本函数作为 `worldview` 子实例的 `collect` 阶段运行。
 * 草稿是进程内存，重启后由 rebuildLoopState 从已保存消息里的工具结果重建；
 * 作者确认时立即写入带格式标记的接纳凭据，恢复时直接交付，不重复确认。
 */
export async function collectWorldview(
  initialDescription: string,
  channel: UiChannel,
): Promise<Worldview> {
  const prompt = `用户提供的初始世界观描述如下：\n${initialDescription}`;
  const previous = currentSession();
  const accepted = previous?.acceptedResult<AcceptedWorldview>();
  if (accepted?.format === ACCEPTED_WORLDVIEW_FORMAT) return accepted.worldview;
  // 升级前按旧语义写入的凭据（提交即接纳、未经作者确认）不交付：清掉后重新走确认
  if (accepted !== undefined) previous?.acceptResult(undefined);

  const state: WorldviewLoopState = rebuildLoopState(previous?.resumableMessages(prompt) ?? []);
  let acceptedWorldview: Worldview | undefined;
  let session: ReactLoopSession | undefined;
  /** 确认卡或反馈提问进行中：并行的修改与重复提交直接拒绝 */
  let submitInFlight = false;

  const submitWorldview = tool({
    description:
      "整理完成后调用一次，参数携带完整世界观（两个可选字段不适用时填 null，不要省略）。工具会把草稿展示给用户确认；用户要求修改时返回反馈短句、草稿快照与序号。修改后请不带参数调用本工具，请用户再次确认当前草稿。同批操作按顺序生效：同序号先改后删时 expected 用改后的文本，序号仍按批开始时的编号。",
    inputSchema: z.object({
      worldview: worldviewSubmissionSchema
        .optional()
        .describe("完整世界观；仅在首次提交时携带，此后的确认不带参数"),
    }),
    execute: async (input) => {
      if (submitInFlight) {
        return { ok: false as const, note: "另一次确认正在进行，请等待作者答复后再继续" };
      }
      if (acceptedWorldview !== undefined) return { ok: true as const };
      submitInFlight = true;
      try {
        if (input.worldview !== undefined) {
          if (state.draft !== undefined) {
            return {
              ok: false as const,
              note: "已有世界观草稿：修改请调用 revise_worldview；确认当前草稿请不带参数调用本工具",
            };
          }
          const parsed = worldviewSubmissionSchema.safeParse(input.worldview);
          if (!parsed.success) {
            return { ok: false as const, note: parsed.error.message };
          }
          state.draft = toWorldview(parsed.data);
          state.seq = 1;
          state.feedback = undefined;
          state.cited = new Set();
          state.ignored = new Map();
          state.pendingChanges = [];
        } else if (state.draft === undefined) {
          return { ok: false as const, note: "尚无世界观草稿：请先携带完整世界观调用本工具" };
        }
        const draft = state.draft;
        if (draft === undefined) {
          return { ok: false as const, note: "尚无世界观草稿：请先携带完整世界观调用本工具" };
        }
        if (state.feedback !== undefined) {
          const pending = unaddressedClauses(state.feedback, state.cited, state.ignored);
          if (pending.length > 0) {
            return {
              ok: false as const,
              unaddressed: pending,
              note: "还有反馈短句未被处理：逐条修改，或在 ignored 中说明无需修改后再提交",
            };
          }
        }
        const confirmed = await channel.askConfirm("以上世界观是否确认？", {
          default: true,
          view: buildWorldviewView(state),
        });
        if (confirmed) {
          const worldview = worldviewSchema.parse(draft);
          acceptedWorldview = worldview;
          session?.acceptResult({ format: ACCEPTED_WORLDVIEW_FORMAT, worldview } satisfies AcceptedWorldview);
          return { ok: true as const };
        }
        const feedbackText = await channel.askText("请说明世界观需要调整的地方（可以一次写多处）> ");
        state.feedback = { text: feedbackText, clauses: feedbackClauses(feedbackText) };
        state.cited = new Set();
        state.ignored = new Map();
        state.pendingChanges = [];
        return {
          ok: false as const,
          seq: state.seq,
          feedback: state.feedback,
          snapshot: snapshotOf(draft),
          note: "作者要求修改：请把反馈按修改点拆开，调用 revise_worldview 逐条修改后，不带参数再次调用 submit_worldview",
        };
      } finally {
        submitInFlight = false;
      }
    },
  });

  const reviseWorldview = tool({
    description:
      "按作者的反馈修改世界观草稿（一次可提交多条修改）。每条修改的 sources 写它响应的反馈短句序号，一个短句可以对应多条修改；只改反馈涉及的字段；禁忌用 at 指定序号并照抄 expected 当前原文；不采纳的短句通过 ignored 说明原因。",
    inputSchema: revisionSchema,
    execute: async (input) => {
      if (acceptedWorldview !== undefined) {
        return { ok: false as const, note: "世界观已确认，不能再修改" };
      }
      if (submitInFlight) {
        return { ok: false as const, note: "确认进行中，请等待作者给出反馈后再修改" };
      }
      if (state.draft === undefined) {
        return { ok: false as const, note: "尚无世界观草稿" };
      }
      if (state.feedback === undefined) {
        return { ok: false as const, note: "作者尚未提出修改意见；修改只用于响应反馈" };
      }
      const parsed = revisionSchema.safeParse(input);
      if (!parsed.success) {
        return { ok: false as const, errors: [{ index: 0, message: parsed.error.message }] };
      }
      const result = applyRevision(state.draft, state.feedback.clauses, parsed.data);
      if (!result.ok) return { ok: false as const, errors: result.errors };
      state.draft = result.draft;
      state.seq += 1;
      state.pendingChanges.push(...result.changes);
      for (const change of result.changes) {
        for (const source of change.sources ?? []) state.cited.add(source);
      }
      for (const entry of result.ignored) state.ignored.set(entry.index, entry);
      return {
        ok: true as const,
        seq: state.seq,
        changes: result.changes,
        ignored: result.ignored,
        unaddressed: unaddressedClauses(state.feedback, state.cited, state.ignored),
        snapshot: snapshotOf(state.draft),
      };
    },
  });

  const result = await runLoop({
    activity: { channel, name: "世界观 Agent", input: initialDescription },
    system: SYSTEM_PROMPT,
    prompt,
    tools: {
      ask_user: createAskUserTool("世界观Agent", channel),
      [SUBMIT_TOOL]: submitWorldview,
      [REVISE_TOOL]: reviseWorldview,
    },
    maxSteps: 24,
    isDone: () => acceptedWorldview !== undefined,
    continuationHint:
      "若尚无草稿，请携带完整世界观调用 submit_worldview；若作者刚给出修改反馈，请先用 revise_worldview 逐条修改，再不带参数调用 submit_worldview 请作者确认，不要只输出文本。",
  }, (loop) => { session = loop; });

  // 步数用尽但草稿有效：由代码直接出确认卡，不再花模型调用。
  // 模型可能没改完：确认卡列出仍未处理的反馈，确认文案带数量，避免静默丢弃。
  if (acceptedWorldview === undefined && state.draft !== undefined) {
    const unaddressed =
      state.feedback === undefined ? [] : unaddressedClauses(state.feedback, state.cited, state.ignored);
    const confirmed = await channel.askConfirm(
      unaddressed.length === 0
        ? "以上世界观是否确认？"
        : `以上世界观是否确认？（仍有 ${unaddressed.length} 条反馈未处理，确认后这些反馈将不再生效）`,
      { default: true, view: buildWorldviewView(state) },
    );
    if (confirmed) {
      const worldview = worldviewSchema.parse(state.draft);
      acceptedWorldview = worldview;
      session?.acceptResult({ format: ACCEPTED_WORLDVIEW_FORMAT, worldview } satisfies AcceptedWorldview);
    }
  }

  if (acceptedWorldview === undefined) {
    throw new ReactTerminalError(
      `世界观 Agent 未能在 ${result.stepCount} 步内完成确认。最后输出：\n${result.text}`,
    );
  }
  return acceptedWorldview;
}
