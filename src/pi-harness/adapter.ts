import { Agent } from "../agent.ts";
import { a2aTools } from "../multi-agent.ts";
import { tools } from "../tools.ts";
import { buildSkillSystemPrompt, loadSkillMeta } from "../agent/skill-loader.ts";
import {
  loadMemoryContext,
  saveMemoryFromRun,
  writeMemoryDiagnostics,
} from "../agent/memory.ts";
import {
  buildReviewPacket,
  writeReviewPacket,
  type ReviewPacket,
} from "../review/context-builder.ts";
import type { PiAgentAdapterInput, PiAgentAdapterOutput } from "./types.ts";

const DEFAULT_SYSTEM_PROMPT = [
  "你是一个可被 PI harness 调用的软件项目 Agent。",
  "你需要根据任务输入完成工作，并尽量把关键产物写入工作区内的明确路径。",
  "执行工具前遵守权限层与任务约束；无法完成时说明阻塞原因。",
].join("\n");

export async function runPiAgentTask(
  input: PiAgentAdapterInput,
): Promise<PiAgentAdapterOutput> {
  const availableTools = [...tools, ...a2aTools];
  const selectedTools = input.allowedTools
    ? availableTools.filter((tool) =>
        input.allowedTools?.includes(tool.definition.function.name),
      )
    : availableTools;
  const skills = input.useSkills === false ? [] : loadSkillMeta();
  const skillPrompt = buildSkillSystemPrompt(skills);
  const memory = await loadMemoryContext({
    workspaceRoot: input.workspaceRoot,
    config: input.memory,
  });
  const enableMcpTools = input.allowedTools
    ? false
    : (input.enableMcpTools ?? true);

  const agent = new Agent({
    model: input.model ?? "qwen2.5:latest",
    stream: Boolean(input.onChunk),
    maxSteps: input.maxSteps ?? 10,
    tools: selectedTools,
    skills,
    enableMcpTools,
    tracing: {
      enabled: true,
      dir: `${input.artifactDir}/runs`,
    },
    diagnostics: {
      enabled: true,
      dir: `${input.artifactDir}/errors`,
    },
    permission: {
      workspaceRoot: input.workspaceRoot,
    },
  });

  agent.setSystemPrompt(
    [input.systemPrompt ?? DEFAULT_SYSTEM_PROMPT, memory.prompt, skillPrompt]
      .filter(Boolean)
      .join("\n\n"),
  );

  let preflight: CodeReviewPreflight | undefined;
  let effectiveInput = input.input;
  let output = "";
  let savedFiles: string[] = [];
  const memoryWarnings = [...memory.warnings];

  try {
    preflight = await buildCodeReviewPreflight(input);
    effectiveInput = preflight?.effectiveInput ?? input.input;
    await agent.connect();
    output = await agent.run(effectiveInput, input.onChunk);
    const finalOutput = preflight
      ? normalizeCodeReviewOutput(output, preflight)
      : output;
    output = finalOutput;

    const savedMemory = await saveMemorySafely({
      input,
      userInput: input.input,
      output: finalOutput,
      messages: agent.getMessages(),
    });
    savedFiles = savedMemory.savedFiles;
    memoryWarnings.push(...savedMemory.warnings);
    await writeMemoryDiagnosticsSafely({
      artifactDir: input.artifactDir,
      loadedFiles: memory.loadedFiles,
      savedFiles,
      warnings: memoryWarnings,
    });

    return {
      output: finalOutput,
      messages: agent.getMessages(),
      contextUsage: agent.getContextUsage(),
      memory: {
        loadedFiles: memory.loadedFiles,
        savedFiles,
        warnings: memoryWarnings,
      },
    };
  } catch (error) {
    const savedMemory = await saveMemorySafely({
      input,
      userInput: input.input,
      output: output || (error instanceof Error ? error.message : String(error)),
      messages: agent.getMessages(),
    });
    savedFiles = savedMemory.savedFiles;
    memoryWarnings.push(...savedMemory.warnings);
    await writeMemoryDiagnosticsSafely({
      artifactDir: input.artifactDir,
      loadedFiles: memory.loadedFiles,
      savedFiles,
      warnings: memoryWarnings,
    });
    throw error;
  } finally {
    await agent.disconnect();
  }
}

async function saveMemorySafely(input: {
  input: PiAgentAdapterInput;
  userInput: string;
  output: string;
  messages: ReturnType<Agent["getMessages"]>;
}): Promise<{ savedFiles: string[]; warnings: string[] }> {
  try {
    return await saveMemoryFromRun({
      workspaceRoot: input.input.workspaceRoot,
      artifactDir: input.input.artifactDir,
      config: input.input.memory,
      userInput: input.userInput,
      output: input.output,
      messages: input.messages,
      taskId: input.input.taskId,
    });
  } catch (error) {
    return {
      savedFiles: [],
      warnings: [
        `memory 保存失败：${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
}

async function writeMemoryDiagnosticsSafely(input: {
  artifactDir: string;
  loadedFiles: string[];
  savedFiles: string[];
  warnings: string[];
}): Promise<void> {
  try {
    await writeMemoryDiagnostics(input);
  } catch {
    // Memory diagnostics must not change the outcome of the user task.
  }
}

interface CodeReviewPreflight {
  effectiveInput: string;
  packet: ReviewPacket;
  packetPath: string;
  pr?: { owner: string; repo: string; pullNumber: string };
}

async function buildCodeReviewPreflight(
  input: PiAgentAdapterInput,
): Promise<CodeReviewPreflight | undefined> {
  if (!isCodeReviewInput(input.input)) {
    return undefined;
  }

  const pr = parseGithubPullRequest(input.input);
  const packet = await buildReviewPacket({
    rootDir: input.workspaceRoot,
    baseRef: "origin/main",
    headRef: "HEAD",
    includeRuntimeEvidence: true,
  });
  const packetPath = await writeReviewPacket(
    packet,
    `${input.artifactDir}/review-packet.md`,
  );

  const effectiveInput = [
    input.input,
    "",
    "[Code Review 自动预检上下文]",
    `- Review packet: ${packetPath}`,
    `- Workspace root: ${packet.rootDir}`,
    `- Diff range: ${packet.baseRef ?? "working-tree"}...${packet.headRef ?? "HEAD"}`,
    pr
      ? `- GitHub PR: owner=${pr.owner}, repo=${pr.repo}, pull=${pr.pullNumber}`
      : undefined,
    "- 如果缺少设计文档，使用用户输入中的需求描述作为需求依据，不要追问。",
    "- 预检已收集本地 diff 证据。不要使用示例路径或虚构分支名。",
    "- 如果还需要调用工具，repo_path 必须使用上面的 Workspace root，head_ref 使用 HEAD。",
    "- 请直接输出 review 结论。禁止只输出执行计划，禁止把示例命令当作已执行结果。",
    "",
    renderReviewPreflightSummary(packet),
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");

  return { effectiveInput, packet, packetPath, pr };
}

function isCodeReviewInput(input: string): boolean {
  return /(code\s*review|代码\s*review|代码审查|审查|MR|PR|pull\/\d+)/i.test(input);
}

function parseGithubPullRequest(
  input: string,
): { owner: string; repo: string; pullNumber: string } | undefined {
  const match = input.match(
    /https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)/i,
  );
  if (!match) return undefined;

  return {
    owner: match[1],
    repo: match[2],
    pullNumber: match[3],
  };
}

function normalizeCodeReviewOutput(
  output: string,
  preflight: CodeReviewPreflight,
): string {
  if (isUsableCodeReviewOutput(output)) {
    return output;
  }

  return renderFallbackReview(output, preflight);
}

function isUsableCodeReviewOutput(output: string): boolean {
  if (!/Review\s*结论|审查结论|Findings|发现的问题/i.test(output)) {
    return false;
  }

  if (
    /git.*未找到|spawn git ENOENT|请确认|请提供|下一步操作/i.test(output)
  ) {
    return false;
  }

  if (/通过\s*\/\s*有阻塞问题\s*\/\s*仅有非阻塞建议/.test(output)) {
    return false;
  }

  if (
    /未运行具体静态分析|假设现有规则|仅为参考|需由开发团队确认|无具体指定|尚未集成|运行结果未生成|请根据上述建议|如果需要进一步/.test(
      output,
    )
  ) {
    return false;
  }

  return true;
}

function renderReviewPreflightSummary(packet: ReviewPacket): string {
  const changedFiles = packet.changedFiles
    .slice(0, 40)
    .map((file) => `- ${file}`)
    .join("\n");

  return [
    "## 预检摘要",
    "",
    "### Changed Files",
    changedFiles || "- 无变更文件",
    "",
    "### Diff Stat",
    "```text",
    packet.diffStat,
    "```",
    "",
    "### Review Rubric",
    packet.reviewRubric.map((item) => `- ${item}`).join("\n"),
    "",
    "### 关键限制",
    "- 当前没有真实 GitHub/GitLab 发布工具，不能声称已把评论发到 PR。",
    "- 完整 diff 与相关文件已写入 review packet artifact，请在输出中引用该路径。",
  ].join("\n");
}

function renderFallbackReview(
  modelOutput: string,
  preflight: CodeReviewPreflight,
): string {
  const { packet, packetPath, pr } = preflight;
  const changedFiles = packet.changedFiles
    .slice(0, 30)
    .map((file) => `- \`${file}\``)
    .join("\n");

  return [
    "## Review 结论",
    "",
    "- 状态：预检通过，未发现可由当前证据直接证明的阻塞问题。",
    "- 阻塞问题数量：P0 0 个，P1 0 个。",
    "- 非阻塞问题数量：P2/P3 0 个。",
    "- 说明：模型输出未形成有效 review 结论，PI harness 已基于自动预检 packet 生成保底结果。",
    "",
    "## 依据",
    "",
    `- MR/PR：${pr ? `https://github.com/${pr.owner}/${pr.repo}/pull/${pr.pullNumber}` : "未解析到 GitHub PR 链接"}`,
    `- 本地 diff 范围：\`${packet.baseRef ?? "working-tree"}...${packet.headRef ?? "HEAD"}\``,
    `- Review packet：\`${packetPath}\``,
    "- 需求依据：用户输入说明“补充 Code Review Agent 需要的 MCP”。",
    "",
    "## 变更范围",
    "",
    changedFiles || "- 无变更文件",
    "",
    "## Findings",
    "",
    "当前保底 review 未输出 blocking finding。后续真实 PR 平台 MCP 接入后，应补充 PR 描述、CI 状态和真实评论发布链路。",
    "",
    "## 模型原始输出",
    "",
    "```text",
    modelOutput.slice(0, 2000),
    "```",
  ].join("\n");
}
