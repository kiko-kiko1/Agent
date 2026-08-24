import readline from "readline";
import { runPiHarnessTask } from "./pi-harness/runner.ts";

const MODEL = "qwen2.5:latest";
const LEADER_SYSTEM_PROMPT = `你是一个软件项目的leader agent，负责协调和管理其他sub-agent。
  你不直接写代码，而是通过委托任务给其他sub-agent来完成项目。code负责写代码,test负责写测试,codeReview负责审查代码。
  遇到复杂任务、包含多个步骤的任务、需要修改代码的任务、需要调研后执行的任务时，必须先做计划：
  1. 先分析目标、约束、风险和验收标准。
  2. 再把任务拆分成明确的待办事项。
  3. 然后调用 write_todos 工具把待办清单写入文件，默认写入 TODOS.md；待办项应使用 pending、in_progress、completed 标记状态，并在 notes 中记录关键验收标准。
  4. 写入待办清单后，再按计划逐步委派给合适的 sub-agent 或调用工具执行。
  简单问答、概念解释、无需执行的澄清类问题可以直接回答，不需要调用 write_todos。
`;

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
  prompt: "❯ ",
});

const HELP_TEXT = `
可用命令:
  /help     显示帮助信息
  /clear    当前 REPL 通过 PI harness 单轮运行，无需清空历史
  /exit     退出交互式终端
  /model    查看当前使用的模型

直接输入内容即可通过 PI harness 运行一次 Agent task。
`;

function printWelcome() {
  console.log("╔══════════════════════════════════════╗");
  console.log("║     Agent Interactive Terminal       ║");
  console.log("╚══════════════════════════════════════╝");
  console.log("");
  console.log("输入 /help 查看可用命令，输入 /exit 退出。");
  console.log("");
}

async function handleCommand(line: string): Promise<boolean> {
  const trimmed = line.trim();

  if (trimmed === "/exit" || trimmed === "/quit" || trimmed === "/q") {
    console.log("👋 再见！");
    rl.close();
    return true;
  }

  if (trimmed === "/help" || trimmed === "/h" || trimmed === "/?") {
    console.log(HELP_TEXT);
    return true;
  }

  if (trimmed === "/clear" || trimmed === "/c") {
    console.log(
      "当前 REPL 每次输入都会创建独立 PI harness task，没有常驻对话历史。",
    );
    return true;
  }

  if (trimmed === "/model") {
    console.log(`🤖 当前模型: ${MODEL}`);
    return true;
  }

  return false;
}

async function processInput(line: string) {
  const isCommand = await handleCommand(line);
  if (isCommand) return;

  if (!line.trim()) return;

  try {
    console.log("PI harness 运行中");
    console.log("🤖 Agent:");

    const result = await runPiHarnessTask({
      id: `repl-${Date.now()}`,
      title: "REPL input",
      input: line,
      workspaceRoot: process.cwd(),
      systemPrompt: LEADER_SYSTEM_PROMPT,
      model: MODEL,
      maxSteps: 10,
      useSkills: true,
      enableMcpTools: true,
      checks: [],
    });

    process.stdout.write(result.output);
    console.log("");
    console.log(
      `📦 PI harness: ${result.status}，artifact: ${result.artifactDir}`,
    );
    console.log("");
  } catch (error) {
    console.error("");
    console.error("❌ 错误:", (error as Error).message);
    console.log("");
  }
}

printWelcome();
rl.prompt();

rl.on("line", async (line: string) => {
  rl.pause();
  await processInput(line);
  rl.prompt();
});

rl.on("close", () => {
  process.exit(0);
});
