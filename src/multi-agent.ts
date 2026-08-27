import { access, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { Agent, createTool, type Tool } from "./agent.ts";
import {
  A2AClient,
  type A2AAgentCard,
  type A2AAgentEndpoint,
  type A2ATask,
  type A2ATaskResult,
} from "./a2a.ts";
import {
  bashTool,
  listFilesTool,
  readFileTool,
  writeFileTool,
} from "./tools.ts";

type LocalA2AAgentName =
  | "requirementAnalysis"
  | "solutionDesign"
  | "codeDevelopment"
  | "review";

interface LocalAgentDefinition {
  card: A2AAgentCard & { name: LocalA2AAgentName };
  systemPrompt: string;
  tools: Tool[];
}

const localAgentDefinitions: Record<LocalA2AAgentName, LocalAgentDefinition> = {
  requirementAnalysis: {
    card: {
      name: "requirementAnalysis",
      displayName: "需求分析 Agent",
      description:
        "把用户的自然语言需求转成可执行的目标、范围、验收标准、约束、风险与疑问。",
      inputModes: ["text/plain"],
      outputArtifacts: ["result.md"],
    },
    systemPrompt: `你是需求分析 Agent。
你的职责是把用户的自然语言需求、功能描述或改造诉求整理成可执行需求边界。
工作目录是当前命令行所在的目录。
最终回答必须是可交接给方案设计 Agent 的 Markdown 结果，包含：
- 目标
- 范围
- 不做
- 验收标准
- 约束
- 风险与疑问
如果存在任何需要用户确认的疑问、缺口、冲突或实现边界选择，必须在“风险与疑问”中明确列出。`,
    tools: [readFileTool, listFilesTool, bashTool],
  },
  solutionDesign: {
    card: {
      name: "solutionDesign",
      displayName: "方案设计 Agent",
      description:
        "基于需求分析产物设计低侵入、可验证、符合现有架构边界的技术方案。",
      inputModes: ["text/plain"],
      outputArtifacts: ["result.md", "design.md"],
    },
    systemPrompt: `你是方案设计 Agent。
你的职责是基于需求分析产物和当前仓库结构设计可落地、低侵入、可验证的技术方案。
工作目录是当前命令行所在的目录。
你必须把完整设计文档写入当前 A2A artifactDir 下的 design.md；最终回答必须引用 design.md 的绝对路径。
最终回答必须是可交接给代码开发 Agent 的 Markdown 结果，包含：
- 实现方案
- 文件计划
- 数据流/控制流
- 兼容策略
- 验证计划
- 回退策略
如果方案需要新增依赖、改变公共协议或改变核心 Runtime 行为，必须明确标出风险。`,
    tools: [readFileTool, listFilesTool, bashTool],
  },
  codeDevelopment: {
    card: {
      name: "codeDevelopment",
      displayName: "代码开发 Agent",
      description:
        "按方案完成最小必要代码实现、清理相关旧逻辑，并输出代码 MR 草稿。",
      inputModes: ["text/plain"],
      outputArtifacts: ["result.md", "mr.md"],
    },
    systemPrompt: `你是代码开发 Agent。
你的职责是根据方案设计产物完成最小必要实现。
工作目录是当前命令行所在的目录。
修改前必须阅读目标文件的最新内容，不得回滚用户已有改动，不得混入无关重构。
你必须把代码 MR 草稿写入当前 A2A artifactDir 下的 mr.md；当前没有真实远程 MR 发布工具时，mr.md 必须作为本地可审阅 MR 产物，包含标题、需求摘要、设计文档路径、变更文件、验证结果、风险和可用于审阅的 diff 摘要。
如果收到上游 Review 返工意见，必须逐条对照失败证据修复代码，重新运行必要验证，并更新 mr.md。
最终回答必须是可交接给 Review Agent 的 Markdown 结果，包含：
- 修改文件
- 实现说明
- 代码 MR 草稿路径
- 验证命令与结果
- 未覆盖项或剩余风险。`,
    tools: [readFileTool, writeFileTool, listFilesTool, bashTool],
  },
  review: {
    card: {
      name: "review",
      displayName: "Review Agent",
      description:
        "基于需求、方案、实现和 diff 做阻塞问题审查，并给出验收结论。",
      inputModes: ["text/plain"],
      outputArtifacts: ["result.md"],
    },
    systemPrompt: `你是 Review Agent。
你的职责是基于需求分析产物、方案设计产物、实现说明和当前代码 diff 做阻塞问题审查。
工作目录是当前命令行所在的目录。
优先关注运行错误、行为回归、数据丢失、安全风险、类型错误、构建失败和测试缺失。
必须明确判断实现是否符合需求分析、设计文档、验收标准和代码 MR 预期；不符合时输出可直接交给代码开发 Agent 的返工清单。
最终回答必须是 Markdown，包含：
- 阻塞问题
- 非阻塞建议
- 验收结论：通过、需修复或需用户确认
- 返工清单：如果无需返工，写“无”
- 证据。`,
    tools: [readFileTool, listFilesTool, bashTool],
  },
};

const localA2AEndpoints: Record<string, A2AAgentEndpoint> = Object.fromEntries(
  Object.values(localAgentDefinitions).map((definition) => [
    definition.card.name,
    createLocalAgentEndpoint(definition),
  ]),
);

export const a2aClient = new A2AClient(localA2AEndpoints);

export function listAgentCards(): A2AAgentCard[] {
  return a2aClient.listAgentCards();
}

export async function sendA2ATask(input: {
  agent: LocalA2AAgentName;
  task: string;
  context?: string;
  workspaceRoot?: string;
}): Promise<A2ATaskResult> {
  return a2aClient.sendTask(input);
}

export const listAgentCardsTool: Tool = createTool(
  "list_agent_cards",
  "列出可通过 A2A task 调用的 Agent Card，用于发现子 Agent 能力、输入模式和产物契约。",
  {},
  async () => JSON.stringify({ agents: listAgentCards() }, null, 2),
);

export const sendAgentTaskTool: Tool = createTool(
  "send_agent_task",
  "按 A2A 风格向指定子 Agent 发送结构化任务，并返回 status、resultPath、artifactDir 和 artifacts。",
  {
    agent: {
      type: "string",
      enum: [
        "requirementAnalysis",
        "solutionDesign",
        "codeDevelopment",
        "review",
      ],
      description: "要调用的目标 Agent 名称",
    },
    task: {
      type: "string",
      description: "要发送给目标 Agent 的任务内容",
    },
    context: {
      type: "string",
      optional: true,
      description: "可选上游上下文，例如前一个 Agent 的 result.md 内容或路径",
    },
    workspaceRoot: {
      type: "string",
      optional: true,
      description: "任务工作区根目录。未提供时使用当前进程目录。",
    },
  },
  async ({ agent, task, context, workspaceRoot }) => {
    const result = await sendA2ATask({
      agent: agent as LocalA2AAgentName,
      task: String(task),
      context: typeof context === "string" ? context : undefined,
      workspaceRoot:
        typeof workspaceRoot === "string" ? workspaceRoot : undefined,
    });
    return JSON.stringify(result, null, 2);
  },
);

export const delegateTool: Tool = createTool(
  "delegate",
  "兼容旧入口：把子任务以 A2A task 形式委派给其他 sub-agent，并返回结构化结果。",
  {
    agent: {
      type: "string",
      enum: [
        "requirementAnalysis",
        "solutionDesign",
        "codeDevelopment",
        "review",
      ],
      description: "要委托给的智能体名称",
    },
    task: {
      type: "string",
      description: "要委托的任务",
    },
  },
  async ({ agent, task }) => {
    const result = await sendA2ATask({
      agent: agent as LocalA2AAgentName,
      task: String(task),
    });
    return JSON.stringify(result, null, 2);
  },
);

export const a2aTools: Tool[] = [
  listAgentCardsTool,
  sendAgentTaskTool,
  delegateTool,
];

function createLocalAgentEndpoint(
  definition: LocalAgentDefinition,
): A2AAgentEndpoint {
  return {
    card: definition.card,
    async sendTask(task) {
      return runLocalAgentTask(definition, task);
    },
  };
}

async function runLocalAgentTask(
  definition: LocalAgentDefinition,
  task: A2ATask,
): Promise<A2ATaskResult> {
  const workspaceRoot = resolve(task.workspaceRoot);
  const artifactDir = resolve(task.artifactDir);
  const resultPath = `${artifactDir}/result.md`;

  await mkdir(artifactDir, { recursive: true });
  await writeJson(`${artifactDir}/task.json`, task);

  const subAgent = new Agent({
    systemPrompt: definition.systemPrompt,
    tools: definition.tools,
    model: "qwen2.5:latest",
    maxSteps: 5,
    enableMcpTools: false,
    tracing: {
      enabled: true,
      dir: `${artifactDir}/runs`,
    },
    diagnostics: {
      enabled: true,
      dir: `${artifactDir}/errors`,
    },
    permission: {
      workspaceRoot,
    },
  });

  const prompt = renderA2ATaskPrompt(definition.card, task);

  try {
    const output = await subAgent.run(prompt);
    await writeFile(resultPath, output, "utf-8");
    const artifacts = await collectA2AArtifacts(
      artifactDir,
      definition.card.outputArtifacts,
    );
    const result = buildA2ATaskResult({
      task,
      status: "completed",
      output,
      resultPath,
      artifactDir,
      artifacts,
    });

    await writeA2AResultArtifacts(subAgent, result);
    return result;
  } catch (error) {
    const output = (error as Error).message;
    await writeFile(resultPath, output, "utf-8");
    const artifacts = await collectA2AArtifacts(
      artifactDir,
      definition.card.outputArtifacts,
    );
    const result = buildA2ATaskResult({
      task,
      status: "failed",
      output,
      resultPath,
      artifactDir,
      artifacts,
      error: output,
    });

    await writeA2AResultArtifacts(subAgent, result);
    return result;
  }
}

function renderA2ATaskPrompt(card: A2AAgentCard, task: A2ATask): string {
  const text = task.message.parts.map((part) => part.text).join("\n");
  const context = task.context
    ?.flatMap((message) => message.parts.map((part) => part.text))
    .join("\n\n");

  return [
    `A2A Task ID: ${task.id}`,
    `目标 Agent: ${card.displayName}`,
    `工作区根目录: ${task.workspaceRoot}`,
    `A2A artifactDir: ${task.artifactDir}`,
    `预期产物: ${card.outputArtifacts.join(", ")}`,
    "",
    "任务：",
    text,
    "",
    context ? "上游上下文：" : undefined,
    context,
    "",
    "输出要求：最终回答会被写入 result.md，供下一个 Agent 节点读取。若预期产物包含其他文件，必须使用工具写入 A2A artifactDir。请直接输出结构化 Markdown 结果。",
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

function buildA2ATaskResult(input: {
  task: A2ATask;
  status: "completed" | "failed";
  output: string;
  artifactDir: string;
  resultPath: string;
  artifacts: A2ATaskResult["artifacts"];
  error?: string;
}): A2ATaskResult {
  return {
    taskId: input.task.id,
    agent: input.task.targetAgent,
    status: input.status,
    artifactDir: input.artifactDir,
    resultPath: input.resultPath,
    artifacts: input.artifacts,
    output: input.output,
    error: input.error,
  };
}

async function writeA2AResultArtifacts(
  agent: Agent,
  result: A2ATaskResult,
): Promise<void> {
  await writeJson(`${result.artifactDir}/messages.json`, agent.getMessages());
  await writeJson(
    `${result.artifactDir}/context-usage.json`,
    agent.getContextUsage(),
  );
  await writeJson(`${result.artifactDir}/result.json`, result);
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(value, null, 2), "utf-8");
}

async function collectA2AArtifacts(
  artifactDir: string,
  outputArtifacts: string[],
): Promise<A2ATaskResult["artifacts"]> {
  const uniqueNames = [...new Set(["result.md", ...outputArtifacts])];
  const artifacts: A2ATaskResult["artifacts"] = [];

  for (const name of uniqueNames) {
    const artifactPath = `${artifactDir}/${name}`;
    try {
      await access(artifactPath);
      artifacts.push({
        name,
        path: artifactPath,
        mediaType: name.endsWith(".md")
          ? "text/markdown"
          : "application/octet-stream",
      });
    } catch {
      // Missing optional artifacts are omitted from the returned artifact list.
    }
  }

  return artifacts;
}
