import { createNovel, resumeWorkflow } from "./workflows";
import { SessionCancellation } from "./agents/cancellation";
import { onPromptInterrupt } from "./cli/prompt";
import { UserAbortedError } from "./ui/aborted";
import { CliChannel } from "./ui/cli-channel";
import { describeAgentModelConfigError, resolveAgentModelConfig } from "./providers/agent-model";
import { startTokenUsageRecording } from "./token-usage";

async function main(): Promise<void> {
  // provider 非法值 / 非 DeepSeek 缺模型名：启动即报错，不静默换协议
  const configError = describeAgentModelConfigError();
  if (configError) {
    console.error(`❌ ${configError}`);
    process.exit(1);
  }
  if (!resolveAgentModelConfig().apiKey) {
    console.error(
      "❌ 未设置 AGENT_MODEL_API_KEY。请在项目根目录 .env 中配置 API Key、AGENT_MODEL_PROVIDER（openai / deepseek / claude，留空按地址迁移）、AGENT_MODEL_NAME 和 AGENT_MODEL_BASE_URL（地址留空按 provider 取官方默认；兼容旧 DEEPSEEK_API_KEY）。",
    );
    process.exit(1);
  }

  startTokenUsageRecording();
  const channel = new CliChannel();
  // 统一取消：Ctrl+C / Ctrl+D / 输入流关闭与 stdio、Electron 走同一条路径——
  // 打断模型调用，活动链保持 pending（不写 failure），从最后一致断点继续
  const cancellation = new SessionCancellation();
  onPromptInterrupt(() => cancellation.cancel());
  try {
    const [mode, runId] = process.argv.slice(2);
    if (mode === "resume" && runId && process.argv.length === 4) {
      const resumed = await resumeWorkflow(runId, { channel, cancellation });
      channel.notify(`✅ 恢复流程已完成（${resumed.novelId}）`);
    } else if (mode === undefined) {
      await createNovel({
        channel,
        cancellation,
        onRun: (run) => channel.notify(`恢复标识：${run.id}（失败后执行 bun run dev resume ${run.id}）`),
      });
    } else {
      throw new Error("用法：bun run dev [resume <runId>]；查询未完成流程：bun run apps/agent/src/query.ts list-runs");
    }
  } catch (error) {
    if (error instanceof UserAbortedError) {
      console.log("\n👋 输入已关闭（或已中断），本次创作未完成，已安全退出。下次可用 `bun run dev resume <runId>` 继续。");
      return;
    }
    if (cancellation.isCancelled) {
      console.log("\n👋 已中断，本次创作未完成，已安全退出。");
      return;
    }
    throw error;
  } finally {
    channel.close();
  }
}

if (import.meta.main) {
  void main().catch((error) => {
    console.error("❌ 工作流执行失败：", error);
    process.exitCode = 1;
  });
}
