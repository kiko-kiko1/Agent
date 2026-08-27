import readline from "readline";
import { ORCHESTRATOR_SYSTEM_PROMPT } from "./orchestrator-prompt.ts";
import { runPiHarnessTask } from "./pi-harness/runner.ts";

const MODEL = "qwen2.5:latest";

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

    let streamedOutput = "";
    const result = await runPiHarnessTask(
      {
        id: `repl-${Date.now()}`,
        title: "REPL input",
        input: line,
        workspaceRoot: process.cwd(),
        systemPrompt: ORCHESTRATOR_SYSTEM_PROMPT,
        model: MODEL,
        maxSteps: 10,
        useSkills: true,
        enableMcpTools: true,
        memory: {
          enabled: true,
          entrypoint: "repl",
          sessionId: "repl",
        },
        checks: [],
      },
      {
        onChunk: (chunk) => {
          streamedOutput += chunk;
          process.stdout.write(chunk);
        },
      },
    );

    if (streamedOutput && result.output !== streamedOutput) {
      console.log("");
      console.log("🤖 Agent 最终输出:");
      process.stdout.write(result.output);
    } else if (!streamedOutput) {
      process.stdout.write(result.output);
    }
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
