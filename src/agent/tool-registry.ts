import type { Client } from "@modelcontextprotocol/sdk/client";
import type { McpTool } from "../mcp/mcp-server.ts";
import type { Tool, ToolDefinition } from "../types.ts";
import { stringifyToolResult } from "./tool-call-utils.ts";

export type ToolSource = "local" | "mcp";
export type ToolRiskLevel = "safe" | "read" | "write" | "network" | "exec";

export interface RegisteredTool {
  name: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  source: ToolSource;
  serverName?: string;
  originalName?: string;
  riskLevel: ToolRiskLevel;
  execute(args: Record<string, unknown>): Promise<string>;
}

export interface RegisterMcpToolOptions {
  serverName: string;
  modelName?: string;
  descriptionPrefix?: string;
  riskLevel?: ToolRiskLevel;
}

export class ToolRegistry {
  private tools = new Map<string, RegisteredTool>();

  registerLocalTool(
    tool: Tool,
    riskLevel = inferToolRiskLevel(tool.definition.function.name),
  ): void {
    const { name, description, parameters } = tool.definition.function;

    this.tools.set(name, {
      name,
      description,
      inputSchema: parameters,
      source: "local",
      riskLevel,
      execute: async (args) => stringifyToolResult(await tool.execute(args)),
    });
  }

  registerMcpTool(
    tool: McpTool,
    client: Client,
    options: RegisterMcpToolOptions,
  ): void {
    const modelName = options.modelName ?? tool.name;
    const description = options.descriptionPrefix
      ? `${options.descriptionPrefix}${tool.description ?? ""}`
      : tool.description;

    this.tools.set(modelName, {
      name: modelName,
      description,
      inputSchema: tool.inputSchema,
      source: "mcp",
      serverName: options.serverName,
      originalName: tool.name,
      riskLevel: options.riskLevel ?? inferToolRiskLevel(tool.name),
      execute: async (args) => {
        const result = await client.callTool({
          name: tool.name,
          arguments: args,
        });
        return stringifyToolResult(result);
      },
    });
  }

  list(): RegisteredTool[] {
    return [...this.tools.values()];
  }

  listModelTools(): ToolDefinition[] {
    return this.list().map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description ?? "",
        parameters: tool.inputSchema as ToolDefinition["function"]["parameters"],
      },
    }));
  }

  get(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  normalizeArgs(
    name: string,
    args: Record<string, unknown>,
  ): Record<string, unknown> {
    return normalizeToolArgs(name, args);
  }

  async execute(name: string, args: Record<string, unknown>): Promise<string> {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new Error(`工具不存在：${name}`);
    }

    return tool.execute(this.normalizeArgs(name, args));
  }
}

function normalizeToolArgs(
  toolName: string,
  args: Record<string, unknown>,
): Record<string, unknown> {
  if (toolName === "list_files") {
    return normalizeListFilesArgs(args);
  }

  return args;
}

function normalizeListFilesArgs(
  args: Record<string, unknown>,
): Record<string, unknown> {
  const normalizedArgs = { ...args };

  if (typeof normalizedArgs.dir_path !== "string") {
    if (typeof normalizedArgs.directory === "string") {
      normalizedArgs.dir_path = normalizedArgs.directory;
    } else {
      normalizedArgs.dir_path = ".";
    }
  }

  if (typeof normalizedArgs.directory !== "string") {
    normalizedArgs.directory = normalizedArgs.dir_path;
  }

  return normalizedArgs;
}

export function inferToolRiskLevel(name: string): ToolRiskLevel {
  const normalizedName = name.toLowerCase();

  if (
    normalizedName.includes("bash") ||
    normalizedName.includes("exec") ||
    normalizedName === "delegate" ||
    normalizedName === "send_agent_task" ||
    normalizedName.startsWith("analysis_run_") ||
    normalizedName.includes("run_tests") ||
    normalizedName.includes("run_lint") ||
    normalizedName.includes("run_typecheck") ||
    normalizedName.includes("security_scan")
  ) {
    return "exec";
  }

  if (
    normalizedName.includes("write") ||
    normalizedName.includes("create") ||
    normalizedName.includes("delete") ||
    normalizedName.includes("update")
  ) {
    return "write";
  }

  if (
    normalizedName.includes("web") ||
    normalizedName.includes("fetch") ||
    normalizedName.includes("weather") ||
    normalizedName.includes("search")
  ) {
    return "network";
  }

  if (
    normalizedName.includes("read") ||
    normalizedName.includes("list") ||
    normalizedName.includes("get")
  ) {
    return "read";
  }

  return "safe";
}
