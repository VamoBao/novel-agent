import { describeAgentModelConfigError, resolveAgentModelConfig } from "./providers/agent-model";
import { startTokenUsageRecording } from "./token-usage";
import * as path from "node:path";
import { characterSchema, PROTOCOL_VERSION, type AgentMessage, type Character } from "@novel/shared";
import { createNovel, planActChapters, polishCharacter, regenerateOutline, writeChapter, resumeWorkflow } from "./workflows";
import type { WorkflowRunNotice } from "./agents/workflow-runner";
import { SessionCancellation } from "./agents/cancellation";
import { UserAbortedError } from "./ui/aborted";
import { ProtocolChannel } from "./ui/protocol-channel";
import { OUTPUT_DIR } from "./output/outline-writer";

/**
 * 协议模式入口：不触碰 TTY，stdin/stdout 按行收发 JSON 消息（协议见 @novel/shared protocol.ts）。
 * 由宿主进程（Electron main）spawn，生命周期随 stdin 关闭或 SIGTERM 结束；
 * 数据路径由宿主经环境变量传入绝对路径（NOVEL_DB_PATH / NOVEL_OUTPUT_DIR），hello 回显校验。
 * 会话模式经 argv 选择；三条创作主流程经 workflow-run 消息回传恢复标识：
 * 无参 = 新建小说全流程；`plan-chapters <novelId> <actNodeId>` = 既有小说单幕章节规划；
 * `regen-outline <novelId>` = 既有小说大纲重新生成（新版本入库，旧版本归档）；
 * `resume <runId>` = 按已保存的模式、小说与目标继续未完成主流程；
 * `polish-character <novelId> [characterId] <formJson>` = 角色 AI 润色（编辑流传角色 ID，
 * 新建流缺省；formJson 为表单当前值 JSON——argv 传参，结果经 polish-result 消息回传）；
 * `write-chapter <novelId> <chapterNodeId>` = 章节正文生成（写作模型以单条 user message
 * 生成初稿，校审模型每稿一次联合审校（内容约束 / 文风 / 章内自洽），写作模型最多
 * 两次返回定点段落补丁、整章复核后入库；流程经 write-progress 消息实时回传；
 * 各次模型调用用量经 stderr JSON 记录，不进入 stdout 协议；
 * 审校优先独立校审模型（REVIEW_MODEL_* 三项齐全时启用），未配齐整体回落
 * Agent 会话模型，故本会话与其余会话同样需要 AGENT_MODEL_API_KEY）。
 */

/** 会话模式：与 client 侧 AgentStartOptions（@novel/shared）一一对应 */
type Session =
  | { kind: "create" }
  | { kind: "resume"; runId: string }
  | { kind: "plan-chapters"; novelId: string; actNodeId: string }
  | { kind: "regen-outline"; novelId: string }
  | { kind: "polish-character"; novelId: string; characterId?: string; formJson: string }
  | { kind: "write-chapter"; novelId: string; chapterNodeId: string };

function parseSession(argv: string[]): Session {
  if (argv.length === 0) return { kind: "create" };
  const [mode, novelId, arg3, arg4] = argv;
  if (mode === "resume" && argv.length === 2 && novelId) return { kind: "resume", runId: novelId };
  if (mode === "plan-chapters" && argv.length === 3 && novelId && arg3) {
    return { kind: "plan-chapters", novelId, actNodeId: arg3 };
  }
  if (mode === "regen-outline" && argv.length === 2 && novelId) {
    return { kind: "regen-outline", novelId };
  }
  if (mode === "polish-character" && novelId) {
    // 无 characterId：`polish-character <novelId> <formJson>`；有：`polish-character <novelId> <characterId> <formJson>`
    if (argv.length === 3 && arg3) {
      return { kind: "polish-character", novelId, formJson: arg3 };
    }
    if (argv.length === 4 && arg3 && arg4) {
      return { kind: "polish-character", novelId, characterId: arg3, formJson: arg4 };
    }
  }
  if (mode === "write-chapter" && argv.length === 3 && novelId && arg3) {
    return { kind: "write-chapter", novelId, chapterNodeId: arg3 };
  }
  process.stderr.write(
    `NOVEL_AGENT_FATAL: 无法识别的启动参数：${argv.join(" ")}（用法：headless.ts [resume <runId>] [plan-chapters <novelId> <actNodeId>] [regen-outline <novelId>] [polish-character <novelId> [characterId] <formJson>] [write-chapter <novelId> <chapterNodeId>]）\n`,
  );
  process.exit(1);
}

/** 执行会话并返回小说 ID（含恢复在内的全部会话共用 run_finished 收尾） */
async function runSession(
  session: Session,
  channel: ProtocolChannel,
  send: (message: AgentMessage) => void,
  cancellation: SessionCancellation,
): Promise<string> {
  const onRun: WorkflowRunNotice = (run) =>
    send({ type: "workflow-run", runId: run.id, novelId: run.novelId });
  switch (session.kind) {
    case "create":
      return (await createNovel({ channel, onRun, cancellation })).id;
    case "resume": {
      let resumeRunId: string | undefined;
      const resumed = await resumeWorkflow(session.runId, {
        channel,
        cancellation,
        onRun: (run) => {
          resumeRunId = run.id;
          onRun(run);
        },
      });
      // 润色恢复：结果重发回表单（客户端按 runId 绑定到对应表单）
      if (resumed.polishedCharacter) {
        send({ type: "polish-result", runId: resumeRunId ?? session.runId, character: resumed.polishedCharacter });
      }
      return resumed.novelId;
    }
    case "plan-chapters":
      return (
        await planActChapters({
          channel, onRun, cancellation, novelId: session.novelId, actNodeId: session.actNodeId,
        })
      ).novelId;
    case "regen-outline":
      return (await regenerateOutline({ channel, onRun, cancellation, novelId: session.novelId })).novelId;
    case "polish-character": {
      let form: Character;
      try {
        form = characterSchema.parse(JSON.parse(session.formJson));
      } catch (error) {
        throw new Error(
          `润色入参（角色表单 JSON）不合法：${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
      let polishRunId: string | undefined;
      const { character } = await polishCharacter({
        channel,
        cancellation,
        novelId: session.novelId,
        characterId: session.characterId,
        form,
        onRun: (run) => {
          // 先发流程标识再发结果：客户端据此把结果绑定到发起本次润色的表单
          polishRunId = run.id;
          send({ type: "workflow-run", runId: run.id, novelId: run.novelId });
        },
      });
      send({ type: "polish-result", runId: polishRunId ?? "", character });
      return session.novelId;
    }
    case "write-chapter":
      return (
        await writeChapter({
          channel,
          cancellation,
          novelId: session.novelId,
          chapterNodeId: session.chapterNodeId,
          onUsage: (event) => process.stderr.write(`${JSON.stringify({ type: "chapter-writing-usage", ...event })}\n`),
          // 流程进度透传：生成/校验/修订/保存各阶段实时回传客户端（章卡进度区块）
          onProgress: (event) =>
            send({
              type: "write-progress",
              chapterNodeId: event.chapterNodeId,
              round: event.round,
              totalRounds: event.totalRounds,
              phase: event.phase,
              stylePassScore: event.stylePassScore,
              ...(event.note ? { note: event.note } : {}),
              ...(event.report ? { report: event.report } : {}),
            }),
        })
      ).novelId;
  }
}

async function main(): Promise<void> {
  const session = parseSession(process.argv.slice(2));
  // provider 非法值 / 非 DeepSeek 缺模型名：启动即报错，不静默换协议
  const configError = describeAgentModelConfigError();
  if (configError) {
    process.stderr.write(`NOVEL_AGENT_FATAL: ${configError}\n`);
    process.exit(1);
  }
  // 所有会话（包括正文校验——校审模型未配齐时回落 Agent 会话模型）均需要 Agent 模型 API Key。
  if (!resolveAgentModelConfig().apiKey) {
    process.stderr.write("NOVEL_AGENT_FATAL: 未设置 AGENT_MODEL_API_KEY（兼容旧 DEEPSEEK_API_KEY）\n");
    process.exit(1);
  }
  startTokenUsageRecording();
  const dbPath = path.resolve(process.env.NOVEL_DB_PATH ?? "data/novel.db");
  const outputDir = path.resolve(OUTPUT_DIR);

  const send = (message: AgentMessage): void => {
    process.stdout.write(`${JSON.stringify(message)}\n`);
  };

  const channel = new ProtocolChannel(send);
  // 统一取消出口：stdin EOF 与 SIGTERM 都走同一条取消路径（打断模型调用与工具内提问），
  // 活动链保持 pending、释放根锁，下次可从最后一致断点继续
  const cancellation = new SessionCancellation();
  let forceExit: ReturnType<typeof setTimeout> | undefined;
  const cancel = (): void => {
    if (cancellation.isCancelled) return;
    cancellation.cancel();
    channel.abort();
    // 给收尾留出时间，也为无法中止的调用设置退出上限。
    forceExit = setTimeout(() => process.exit(0), 3000);
    forceExit.unref();
  };
  send({ type: "hello", protoVersion: PROTOCOL_VERSION, dbPath, outputDir });

  const dispatch = (line: string): void => {
    try {
      channel.handleLine(line);
    } catch (error) {
      // 协议消息不合法：fail-fast，通知后退出（开发期暴露协议 bug）
      send({
        type: "error",
        message: error instanceof Error ? error.message : String(error),
        fatal: true,
      });
      process.exit(1);
    }
  };

  // stdin 按行缓冲（与 CLI 管道模式同款做法：不用 readline，避免 Bun 管道丢行）
  let partial = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    partial += chunk;
    const parts = partial.split("\n");
    partial = parts.pop() ?? "";
    for (const line of parts) dispatch(line);
  });
  process.stdin.on("end", () => {
    if (partial.length > 0) {
      dispatch(partial);
      partial = "";
    }
    cancel();
  });
  process.on("SIGTERM", cancel);

  try {
    // 五种会话共用同一收尾：run_finished 携带小说 ID（client 据此刷新书库/详情）；
    // 润色会话的业务结果经 polish-result 消息先行回传
    const novelId = await runSession(session, channel, send, cancellation);
    send({ type: "run_finished", novelId });
  } catch (error) {
    // 主动取消（stdin EOF / SIGTERM）：runWorkflow 已完成收尾（保持 pending、
    // 释放根锁），这里只需安静退出，不把取消报成 fatal error
    if (error instanceof UserAbortedError || cancellation.isCancelled) {
      process.exitCode = 0;
    } else {
      send({
        type: "error",
        message: error instanceof Error ? error.message : String(error),
        fatal: true,
      });
      process.exitCode = 1;
    }
  } finally {
    clearTimeout(forceExit);
    channel.close();
  }
  // 会话已收尾（run_finished / fatal error 均已发出）：解除 stdin 读监听对事件循环
  // 的保活——宿主持有 stdin 管道不关（Electron 单例全程持有）时进程也能在 stdout
  // 排干后自然退出；否则子进程永久驻留，客户端下一次 start 会等待其 close 而挂起
  process.stdin.destroy();
}

if (import.meta.main) {
  void main();
}
