import { tool } from "ai";
import { z } from "zod";
import type { UiChannel } from "../ui/channel";
import { UserAbortedError } from "../ui/aborted";
import { currentCancellation } from "../agents/cancellation";

/**
 * 向用户提问并等待回答：ReAct Agent 与用户多轮对话的桥。
 * 供世界观 / 角色等需要澄清交互的 subAgent 使用；speaker 为提问时展示的 Agent 标签。
 * 经注入的 UiChannel 提问（CLI 为终端输入，协议模式为客户端问答）。
 */
export function createAskUserTool(speaker: string, channel: UiChannel) {
  return tool({
    description:
      "向用户提出一个需要澄清的问题并等待其回答。每次只问一个问题，问题要具体。",
    inputSchema: z.object({
      question: z.string().min(1).describe("要问用户的问题，一次只问一个"),
    }),
    execute: async ({ question }) => {
      // 会话已被主动取消（Ctrl+C / Ctrl+D / 宿主停止）：不再提问，抛中止让调度层保持 pending。
      // 不能把「输入已关闭」当成返回值交给模型——那会被当成「请继续并提交」。
      currentCancellation()?.throwIfCancelled();
      const answer = await channel.askLine(`\n🤖 [${speaker}] ${question}\n> `);
      if (answer === null) {
        // 拿不到应答（输入通道已关闭）：不再把 EOF 提示交给模型，
        // 抛中止让活动链保持 pending，恢复时从最后一致断点继续。
        throw new UserAbortedError();
      }
      if (answer.length === 0) {
        return { ok: false as const, answer: "", note: "用户留空未作答" };
      }
      return { ok: true as const, answer };
    },
  });
}
