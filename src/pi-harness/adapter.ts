import { Agent } from "../agent.ts";
import { tools } from "../tools.ts";
import { buildSkillSystemPrompt, loadSkillMeta } from "../agent/skill-loader.ts";
import type { PiAgentAdapterInput, PiAgentAdapterOutput } from "./types.ts";

const DEFAULT_SYSTEM_PROMPT = [
  "你是一个可被 PI harness 调用的软件项目 Agent。",
  "你需要根据任务输入完成工作，并尽量把关键产物写入工作区内的明确路径。",
  "执行工具前遵守权限层与任务约束；无法完成时说明阻塞原因。",
].join("\n");

export async function runPiAgentTask(
  input: PiAgentAdapterInput,
): Promise<PiAgentAdapterOutput> {
  const selectedTools = input.allowedTools
    ? tools.filter((tool) =>
        input.allowedTools?.includes(tool.definition.function.name),
      )
    : tools;
  const skills = input.useSkills === false ? [] : loadSkillMeta();
  const skillPrompt = buildSkillSystemPrompt(skills);
  const enableMcpTools = input.allowedTools
    ? false
    : (input.enableMcpTools ?? true);

  const agent = new Agent({
    model: input.model ?? "qwen2.5:latest",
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
    [input.systemPrompt ?? DEFAULT_SYSTEM_PROMPT, skillPrompt]
      .filter(Boolean)
      .join("\n\n"),
  );

  await agent.connect();
  const output = await agent.run(input.input);

  return {
    output,
    messages: agent.getMessages(),
    contextUsage: agent.getContextUsage(),
  };
}
