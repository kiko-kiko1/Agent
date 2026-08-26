import {
  Middleware,
  MiddlewareContext,
  ToolParameter,
  ToolDefinition,
  ToolCall,
  AssistantMessage,
  ToolMessage,
  Message,
  Tool,
} from "./types.ts";
import { trimMessage } from "./context.ts";
import {
  ContextUsageSnapshot,
  createContextUsageSnapshot,
  getContextUsage,
} from "./context-usage.ts";
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from "@modelcontextprotocol/sdk/client/stdio";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp";
import { Client } from "@modelcontextprotocol/sdk/client";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport";
import type { McpTool } from "./mcp/mcp-server.ts";
import type { SkillMeta } from "./agent/skill-loader.ts";
import { readOllamaStream } from "./agent/ollama-stream.ts";
import { normalizeToolArguments } from "./agent/tool-call-utils.ts";
import { maybeOffloadContext } from "./agent/context-offload.ts";
import type { ContextOffloadConfig } from "./agent/context-offload.ts";
import { buildRagPrompt } from "./agent/rag.ts";
import type { RagConfig } from "./agent/rag.ts";
import { ToolRegistry } from "./agent/tool-registry.ts";
import {
  isToolResultError,
  serializeError,
  truncateForDiagnostic,
  writeDiagnostic,
} from "./agent/diagnostics.ts";
import type { DiagnosticsConfig } from "./agent/diagnostics.ts";
import { checkToolPermission } from "./agent/permission.ts";
import type {
  PermissionConfig,
  PermissionDecision,
} from "./agent/permission.ts";
import { AgentTracer, elapsedMs, nowMs } from "./agent/tracing.ts";
import type { TracingConfig } from "./agent/tracing.ts";

interface BaseMcpServerConfig {
  name: string;
  enabled?: boolean;
  toolNamePrefix?: string;
}

export interface StdioMcpServerConfig extends BaseMcpServerConfig {
  transport?: "stdio";
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface HttpMcpServerConfig extends BaseMcpServerConfig {
  transport: "streamable-http";
  url: string;
  headers?: Record<string, string>;
}

export interface SseMcpServerConfig extends BaseMcpServerConfig {
  transport: "sse";
  url: string;
  headers?: Record<string, string>;
}

export type McpServerConfig =
  | StdioMcpServerConfig
  | HttpMcpServerConfig
  | SseMcpServerConfig;

export interface AgentConfig {
  model?: string;
  baseUrl?: string;
  stream?: boolean;
  middleware?: Middleware[];
  systemPrompt?: string;
  tools?: Tool[];
  maxSteps?: number;
  enableMcpTools?: boolean;
  mcpServers?: McpServerConfig[];
  skills?: SkillMeta[];
  contextOffload?: ContextOffloadConfig;
  rag?: RagConfig;
  diagnostics?: DiagnosticsConfig;
  permission?: PermissionConfig;
  tracing?: TracingConfig;
}

export class Agent {
  private messages: Message[] = [];
  private tools: Tool[] = [];
  private config: AgentConfig;
  private mcpClients = new Map<string, Client>();
  private mcpTools: McpTool[] = [];
  private lastContextUsageSnapshot?: ContextUsageSnapshot;
  private loadedSkillNames = new Set<string>();
  private toolRegistry = new ToolRegistry();

  constructor(config: AgentConfig = {}) {
    this.config = {
      model: "qwen2.5:latest",
      baseUrl: "http://localhost:11434/api/chat",
      stream: false,
      middleware: [],
      systemPrompt: undefined,
      tools: [],
      maxSteps: 10,
      enableMcpTools: true,
      contextOffload: {},
      rag: {},
      diagnostics: {},
      permission: {},
      tracing: {},
      ...config,
    };
    if (this.config.systemPrompt) {
      this.setSystemPrompt(this.config.systemPrompt);
    }
    if (this.config.tools) {
      this.config.tools.forEach((tool) => this.addTool(tool));
    }
  }

  async connect() {
    if (!this.config.enableMcpTools) {
      return;
    }

    const servers = this.config.mcpServers ?? getDefaultMcpServers();

    for (const server of servers) {
      if (server.enabled === false) {
        continue;
      }

      const client = new Client({
        name: `mini-helixent-${server.name}`,
        version: "1.0.0",
      });
      const transport = createMcpTransport(server);

      await client.connect(transport);

      const { tools } = await client.listTools();
      this.mcpClients.set(server.name, client);
      this.mcpTools.push(...(tools as McpTool[]));

      for (const tool of tools as McpTool[]) {
        const modelName = buildMcpModelToolName(server, tool.name);
        this.toolRegistry.registerMcpTool(tool, client, {
          serverName: server.name,
          modelName,
          descriptionPrefix:
            modelName === tool.name ? undefined : `[${server.name}] `,
        });
      }
    }
  }

  async disconnect(): Promise<void> {
    const clients = [...this.mcpClients.values()];
    this.mcpClients.clear();
    this.mcpTools = [];

    await Promise.allSettled(clients.map((client) => client.close()));
  }

  addTool(tool: Tool): this {
    this.tools.push(tool);
    this.toolRegistry.registerLocalTool(tool);
    return this;
  }

  private async selectSkillForInput(
    userInput: string,
  ): Promise<SkillMeta | undefined> {
    const skills = this.config.skills;
    if (!skills || skills.length === 0) return undefined;

    const skillIndex = skills
      .map((skill) => `- ${skill.name}: ${skill.description}`)
      .join("\n");
    const res = await fetch(this.config.baseUrl!, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: this.config.model,
        stream: false,
        messages: [
          {
            role: "system",
            content: [
              "你是一个 Skill 路由器。",
              "你只能根据用户输入和 Skill 的 name/description 判断是否需要使用 Skill。",
              '如果需要，返回严格 JSON：{"skillName":"<name>"}。',
              '如果不需要，返回严格 JSON：{"skillName":null}。',
              "不要输出任何解释、Markdown 或代码块。",
              "",
              "可用 Skills：",
              skillIndex,
            ].join("\n"),
          },
          { role: "user", content: userInput },
        ],
      }),
    });

    if (!res.ok) {
      const errorText = await res.text().catch(() => "");
      throw new Error(`Skill 路由失败：${res.status} ${errorText}`);
    }

    const data = await res.json();
    const content = String(data.message?.content ?? "").trim();
    const jsonText = content.match(/\{[\s\S]*\}/)?.[0] ?? content;

    try {
      const parsed = JSON.parse(jsonText) as { skillName?: unknown };
      if (typeof parsed.skillName !== "string") return undefined;
      return skills.find((skill) => skill.name === parsed.skillName);
    } catch {
      return undefined;
    }
  }

  private injectSkill(skill: SkillMeta): boolean {
    if (this.loadedSkillNames.has(skill.name)) {
      return false;
    }

    this.messages.push({
      role: "system",
      content: [
        `[技能 ${skill.name} 完整说明]`,
        `SKILL_DIR：${skill.skillDir}`,
        skill.rawContent,
      ].join("\n"),
    });
    this.loadedSkillNames.add(skill.name);
    return true;
  }

  setSystemPrompt(prompt: string): this {
    const existingIndex = this.messages.findIndex(
      (msg) => msg.role === "system",
    );
    if (existingIndex >= 0) {
      this.messages[existingIndex] = { role: "system", content: prompt };
    } else {
      this.messages.unshift({ role: "system", content: prompt });
    }
    return this;
  }

  setMiddleware(middlewares: Middleware[]): this {
    this.config.middleware && this.config.middleware.push(...middlewares);
    return this;
  }

  private async callModel(
    onChunk?: (chunk: string) => void,
    includeMcpTools = true,
    extraMessages: Message[] = [],
    tracer?: AgentTracer,
  ): Promise<AssistantMessage> {
    const requestMessages = [...this.messages, ...extraMessages];
    const contextMessage = await trimMessage(requestMessages);
    this.lastContextUsageSnapshot = createContextUsageSnapshot(
      requestMessages,
      contextMessage,
    );
    const body: Record<string, unknown> = {
      model: this.config.model,
      messages: contextMessage,
      stream: this.config.stream,
    };

    const modelTools = includeMcpTools
      ? this.toolRegistry.listModelTools()
      : [];
    if (modelTools.length > 0) {
      body.tools = modelTools;
    }

    const modelCallStartedAt = nowMs();
    tracer?.addStep("model_call", {
      model: this.config.model,
      stream: this.config.stream,
      rawMessageCount: requestMessages.length,
      sentMessageCount: contextMessage.length,
      contextUsage: this.lastContextUsageSnapshot,
      tools: modelTools.map((tool) => ({
        name: tool.function.name,
        description: tool.function.description,
        parameters: tool.function.parameters,
      })),
    });

    try {
      const res = await fetch(this.config.baseUrl!, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });

      if (!res.ok) {
        const errorText = await res.text().catch(() => "");
        throw new Error(`HTTP error! status: ${res.status} ${errorText}`);
      }

      let message: AssistantMessage;

      if (this.config.stream && res.body) {
        message = await readOllamaStream(res.body, onChunk);
      } else {
        const data = await res.json();
        message = data.message;
      }

      if (!message.content && !message.tool_calls?.length) {
        message.content = "模型返回了空响应，请换个说法再试。";
      }

      tracer?.addStep(
        "model_response",
        {
          role: message.role,
          content: message.content,
          tool_calls: message.tool_calls,
        },
        elapsedMs(modelCallStartedAt),
      );

      return message;
    } catch (error) {
      const report = await writeDiagnostic(
        {
          kind: "model_call_error",
          title: "模型调用失败",
          error: serializeError(error),
          data: truncateForDiagnostic({
            baseUrl: this.config.baseUrl,
            model: this.config.model,
            stream: this.config.stream,
            rawMessages: requestMessages,
            sentMessages: contextMessage,
            tools: modelTools.map((tool) => ({
              name: tool.function.name,
              description: tool.function.description,
              parameters: tool.function.parameters,
            })),
          }),
        },
        this.config.diagnostics,
      );
      tracer?.addStep("diagnostic_written", {
        kind: "model_call_error",
        path: report?.jsonPath,
      });
      throw error;
    }
  }

  private async runMiddleware<T extends keyof Middleware>(
    hook: T,
    context: MiddlewareContext,
    params?: Record<string, unknown>,
  ): Promise<void> {
    if (!this.config.middleware) return;

    for (const mid of this.config.middleware) {
      const handler = mid[hook];
      if (handler) {
        await handler(context, params);
      }
    }
  }

  private async buildRagMessages(userInput: string): Promise<Message[]> {
    const prompt = await buildRagPrompt(userInput, this.config.rag);
    if (!prompt) return [];

    return [{ role: "system", content: prompt }];
  }

  async run(
    userInput: string,
    onChunk?: (chunk: string) => void,
  ): Promise<string> {
    const tracer = new AgentTracer(userInput, this.config.tracing);
    try {
      const matchedSkill = await this.selectSkillForInput(userInput);
      tracer.addStep("skill_match", {
        matched: matchedSkill
          ? {
              name: matchedSkill.name,
              description: matchedSkill.description,
              skillDir: matchedSkill.skillDir,
            }
          : null,
      });
      if (matchedSkill) {
        this.injectSkill(matchedSkill);
      }

      this.messages.push({ role: "user", content: userInput });
      const ragMessages = await this.buildRagMessages(userInput);
      if (ragMessages.length > 0) {
        tracer.addStep("rag_injected", {
          count: ragMessages.length,
          messages: ragMessages,
        });
      }
      await this.runMiddleware("beforeAgentRun", {
        messages: this.messages,
        tools: this.tools,
        systemPrompt: this.config.systemPrompt,
      });

      let assistantMsg = await this.callModel(
        onChunk,
        true,
        ragMessages,
        tracer,
      );
      this.messages.push(assistantMsg);

      const maxToolCalls = this.config.maxSteps || 10;
      let toolCallCount = 0;

      while (
        assistantMsg.tool_calls &&
        assistantMsg.tool_calls.length > 0 &&
        toolCallCount < maxToolCalls
      ) {
        const toolMessages = await Promise.all(
          assistantMsg.tool_calls.map(
            async (toolCall): Promise<ToolMessage> => {
              const { arguments: args } = toolCall.function;
              const toolName = toolCall.function.name;
              const rawArgs = normalizeToolArguments(args) ?? {};
              const normalizedArgs = this.toolRegistry.normalizeArgs(
                toolName,
                rawArgs,
              );
              const toolMeta = this.toolRegistry.get(toolName);
              const middlewareContext = {
                messages: this.messages,
                tools: this.tools,
                systemPrompt: this.config.systemPrompt,
              };

              tracer.addStep("tool_call", {
                toolName,
                rawArgs,
                normalizedArgs,
                tool: toolMeta
                  ? {
                      name: toolMeta.name,
                      source: toolMeta.source,
                      riskLevel: toolMeta.riskLevel,
                      description: toolMeta.description,
                    }
                  : undefined,
              });

              await this.runMiddleware("beforeToolCall", middlewareContext, {
                toolName,
                rawArgs,
                normalizedArgs,
                tool: toolMeta,
              });
              await this.runMiddleware(
                "beforeToolExecution",
                middlewareContext,
                {
                  toolName,
                  args: normalizedArgs,
                  rawArgs,
                  tool: toolMeta,
                },
              );

              const permissionDecision = checkToolPermission(
                {
                  toolName,
                  riskLevel: toolMeta?.riskLevel ?? "safe",
                  args: normalizedArgs,
                  workspaceRoot: this.config.permission?.workspaceRoot,
                },
                this.config.permission,
              );
              tracer.addStep("permission_check", {
                toolName,
                riskLevel: toolMeta?.riskLevel ?? "safe",
                args: normalizedArgs,
                decision: permissionDecision,
              });

              if (!permissionDecision.allowed) {
                const diagnosticPath = await this.writeToolBlockedDiagnostic({
                  toolName,
                  rawArgs,
                  normalizedArgs,
                  permissionDecision,
                });
                tracer.addStep("diagnostic_written", {
                  kind: "tool_blocked",
                  toolName,
                  path: diagnosticPath,
                });
                const content = await maybeOffloadContext(
                  {
                    content: buildToolBlockedMessage(
                      permissionDecision,
                      diagnosticPath,
                    ),
                    toolName,
                  },
                  this.config.contextOffload,
                );
                await this.runMiddleware("afterToolCall", middlewareContext, {
                  toolName,
                  args: normalizedArgs,
                  rawArgs,
                  tool: toolMeta,
                  blocked: true,
                  permissionDecision,
                  diagnosticPath,
                });
                tracer.addStep("tool_blocked", {
                  toolName,
                  rawArgs,
                  normalizedArgs,
                  permissionDecision,
                  diagnosticPath,
                });
                return {
                  role: "tool",
                  content,
                };
              }

              let result: string;
              try {
                const toolStartedAt = nowMs();
                result = await this.toolRegistry.execute(toolName, rawArgs);
                tracer.addStep(
                  "tool_result",
                  {
                    toolName,
                    rawArgs,
                    normalizedArgs,
                    result,
                  },
                  elapsedMs(toolStartedAt),
                );
              } catch (error) {
                const diagnosticPath = await this.writeToolExceptionDiagnostic({
                  toolName,
                  rawArgs,
                  normalizedArgs,
                  error,
                });
                tracer.addStep("diagnostic_written", {
                  kind: "tool_exception",
                  toolName,
                  path: diagnosticPath,
                });
                const content = await maybeOffloadContext(
                  {
                    content: buildToolExceptionMessage(error, diagnosticPath),
                    toolName,
                  },
                  this.config.contextOffload,
                );
                await this.runMiddleware("afterToolCall", middlewareContext, {
                  toolName,
                  args: normalizedArgs,
                  rawArgs,
                  tool: toolMeta,
                  error: serializeError(error),
                  diagnosticPath,
                });
                tracer.addStep("tool_result", {
                  toolName,
                  rawArgs,
                  normalizedArgs,
                  error: serializeError(error),
                  diagnosticPath,
                });
                return {
                  role: "tool",
                  content,
                };
              }

              await this.runMiddleware(
                "afterToolExecution",
                middlewareContext,
                {
                  toolName,
                  args: normalizedArgs,
                  rawArgs,
                  result,
                  tool: toolMeta,
                },
              );
              const diagnosticPath = await this.writeToolDiagnosticIfNeeded({
                toolName,
                rawArgs,
                normalizedArgs,
                result,
              });
              if (diagnosticPath) {
                tracer.addStep("diagnostic_written", {
                  kind: "tool_result_error",
                  toolName,
                  path: diagnosticPath,
                });
              }
              const content = await maybeOffloadContext(
                {
                  content: buildToolMessageContent(result, diagnosticPath),
                  toolName,
                },
                this.config.contextOffload,
              );
              await this.runMiddleware("afterToolCall", middlewareContext, {
                toolName,
                args: normalizedArgs,
                rawArgs,
                result,
                diagnosticPath,
                tool: toolMeta,
              });
              return {
                role: "tool",
                content,
              };
            },
          ),
        );

        this.messages.push(...toolMessages);

        assistantMsg = await this.callModel(onChunk, true, ragMessages, tracer);
        this.messages.push(assistantMsg);
        toolCallCount++;
      }

      if (toolCallCount >= maxToolCalls) {
        throw new Error("工具调用次数超过上限，可能存在死循环");
      }

      await this.runMiddleware("afterAgentRun", {
        messages: this.messages,
        tools: this.tools,
        systemPrompt: this.config.systemPrompt,
      });

      const finalResponse = assistantMsg.content || "";
      tracer.markSuccess(finalResponse);
      await tracer.flush();
      return finalResponse;
    } catch (error) {
      const report = await writeDiagnostic(
        {
          kind: "agent_run_error",
          title: "Agent 运行失败",
          error: serializeError(error),
          data: truncateForDiagnostic({
            userInput,
            messages: this.messages,
            contextUsage: this.getContextUsage(),
            tools: this.toolRegistry.list().map((tool) => ({
              name: tool.name,
              source: tool.source,
              riskLevel: tool.riskLevel,
              description: tool.description,
            })),
          }),
        },
        this.config.diagnostics,
      );
      tracer.addStep("diagnostic_written", {
        kind: "agent_run_error",
        path: report?.jsonPath,
      });
      tracer.markFailed(serializeError(error));
      await tracer.flush();
      throw error;
    }
  }

  private async writeToolDiagnosticIfNeeded(input: {
    toolName: string;
    rawArgs: Record<string, unknown>;
    normalizedArgs: Record<string, unknown>;
    result: string;
  }): Promise<string | undefined> {
    if (!isToolResultError(input.result)) {
      return undefined;
    }

    const report = await writeDiagnostic(
      {
        kind: "tool_call_error",
        title: `工具调用失败：${input.toolName}`,
        data: truncateForDiagnostic({
          toolName: input.toolName,
          rawArgs: input.rawArgs,
          normalizedArgs: input.normalizedArgs,
          result: input.result,
          recentMessages: this.messages.slice(-8),
        }),
        repairPrompt: [
          "你是当前 Agent 的自修复执行器。",
          "工具调用失败了。请根据 toolName、rawArgs、normalizedArgs 和 result 判断原因。",
          "优先尝试修正参数并重新调用合适工具；如果是工具 schema 或实现问题，请指出需要修改的代码文件。",
          `失败工具：${input.toolName}`,
        ].join("\n"),
      },
      this.config.diagnostics,
    );

    return report?.jsonPath;
  }

  private async writeToolExceptionDiagnostic(input: {
    toolName: string;
    rawArgs: Record<string, unknown>;
    normalizedArgs: Record<string, unknown>;
    error: unknown;
  }): Promise<string | undefined> {
    const report = await writeDiagnostic(
      {
        kind: "tool_call_error",
        title: `工具执行异常：${input.toolName}`,
        error: serializeError(input.error),
        data: truncateForDiagnostic({
          toolName: input.toolName,
          rawArgs: input.rawArgs,
          normalizedArgs: input.normalizedArgs,
          recentMessages: this.messages.slice(-8),
        }),
        repairPrompt: [
          "你是当前 Agent 的自修复执行器。",
          "工具执行过程中抛出了异常。请根据 toolName、rawArgs、normalizedArgs 和 error 判断原因。",
          "优先判断是否是参数错误、工具未注册、MCP 连接问题或工具实现异常。",
          "如果可以通过修正参数继续执行，请重新调用合适工具；如果需要改代码，请指出最小修改文件。",
          `失败工具：${input.toolName}`,
        ].join("\n"),
      },
      this.config.diagnostics,
    );

    return report?.jsonPath;
  }

  private async writeToolBlockedDiagnostic(input: {
    toolName: string;
    rawArgs: Record<string, unknown>;
    normalizedArgs: Record<string, unknown>;
    permissionDecision: PermissionDecision;
  }): Promise<string | undefined> {
    const report = await writeDiagnostic(
      {
        kind: "tool_call_error",
        title: `工具调用被权限层阻断：${input.toolName}`,
        data: truncateForDiagnostic({
          toolName: input.toolName,
          rawArgs: input.rawArgs,
          normalizedArgs: input.normalizedArgs,
          permissionDecision: input.permissionDecision,
          permissionConfig: this.config.permission,
          recentMessages: this.messages.slice(-8),
        }),
        repairPrompt: [
          "你是当前 Agent 的自修复执行器。",
          "工具调用被 Permission Layer 阻断。请根据 permissionDecision、toolName 和参数判断原因。",
          "不要绕过安全策略。请改用更安全的工具或生成一个需要用户确认的最小操作方案。",
          "如果是路径越界，请改为工作区内路径；如果是危险命令，请改为安全命令或向用户解释风险。",
          `被阻断工具：${input.toolName}`,
        ].join("\n"),
      },
      this.config.diagnostics,
    );

    return report?.jsonPath;
  }

  getMessages(): Message[] {
    return [...this.messages];
  }

  getContextUsage() {
    return {
      current: getContextUsage(this.messages),
      lastRequest: this.lastContextUsageSnapshot,
    };
  }

  async callMcpTool(
    name: string,
    args: Record<string, unknown>,
  ): Promise<string> {
    const tool = this.toolRegistry.get(name);
    if (!tool || tool.source !== "mcp") {
      throw new Error(`MCP 工具不存在：${name}`);
    }

    return tool.execute(args);
  }

  clearMessages(): this {
    this.messages = this.messages.filter(
      (msg) =>
        msg.role === "system" &&
        !msg.content.startsWith("[技能 ") &&
        !msg.content.includes("完整说明]"),
    );
    this.lastContextUsageSnapshot = undefined;
    this.loadedSkillNames.clear();
    return this;
  }
}

function getDefaultMcpServers(): McpServerConfig[] {
  const servers: McpServerConfig[] = [
    {
      name: "local",
      command: "npx",
      args: ["tsx", "src/mcp/mcp-server.ts"],
    },
  ];

  if (process.env.AGENT_ENABLE_LARK_MCP === "1") {
    const larkMcpUrl = process.env.LARK_MCP_URL;
    if (larkMcpUrl) {
      servers.push({
        name: "lark",
        transport: "streamable-http",
        url: larkMcpUrl,
        headers: process.env.LARK_MCP_TOKEN
          ? {
              Authorization: `Bearer ${process.env.LARK_MCP_TOKEN}`,
            }
          : undefined,
        toolNamePrefix: process.env.LARK_MCP_TOOL_PREFIX ?? "lark",
      });
      return servers;
    }

    const larkMcpCommand = process.env.LARK_MCP_COMMAND ?? "npx";
    const larkMcpArgs = parseArgsEnv(process.env.LARK_MCP_ARGS);
    const larkMcpAppId = process.env.LARK_MCP_APP_ID;
    const larkMcpAppSecret = process.env.LARK_MCP_APP_SECRET;

    if (!larkMcpArgs && (!larkMcpAppId || !larkMcpAppSecret)) {
      throw new Error(
        "AGENT_ENABLE_LARK_MCP=1 时必须设置 LARK_MCP_URL，或设置 LARK_MCP_ARGS，或同时设置 LARK_MCP_APP_ID/LARK_MCP_APP_SECRET。",
      );
    }

    servers.push({
      name: "lark",
      command: larkMcpCommand,
      args: larkMcpArgs ?? [
        "-y",
        "@larksuiteoapi/lark-mcp",
        "mcp",
        "-a",
        larkMcpAppId!,
        "-s",
        larkMcpAppSecret!,
        ...(process.env.LARK_MCP_OAUTH === "1"
          ? ["--oauth", "--token-mode", "user_access_token"]
          : []),
      ],
      toolNamePrefix: process.env.LARK_MCP_TOOL_PREFIX ?? "lark",
    });
  }

  return servers;
}

function buildMcpModelToolName(
  server: McpServerConfig,
  toolName: string,
): string {
  if (!server.toolNamePrefix) {
    return sanitizeToolName(toolName);
  }

  return sanitizeToolName(`${server.toolNamePrefix}__${toolName}`);
}

function createMcpTransport(server: McpServerConfig): Transport {
  if (server.transport === "streamable-http") {
    return new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: server.headers
        ? {
            headers: server.headers,
          }
        : undefined,
    });
  }

  if (server.transport === "sse") {
    return new SSEClientTransport(new URL(server.url), {
      requestInit: server.headers
        ? {
            headers: server.headers,
          }
        : undefined,
    });
  }

  return new StdioClientTransport({
    command: server.command,
    args: server.args,
    env: {
      ...getDefaultEnvironment(),
      PATH: process.env.PATH ?? "",
      ...server.env,
    },
    cwd: server.cwd,
  });
}

function sanitizeToolName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, "_");
}

function parseArgsEnv(value: string | undefined): string[] | undefined {
  if (!value) {
    return undefined;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }

  if (trimmed.startsWith("[")) {
    const parsed = JSON.parse(trimmed);
    if (
      !Array.isArray(parsed) ||
      !parsed.every((item) => typeof item === "string")
    ) {
      throw new Error("LARK_MCP_ARGS 必须是字符串数组 JSON 或空格分隔字符串");
    }
    return parsed;
  }

  return trimmed.split(/\s+/);
}

function buildToolMessageContent(
  result: string,
  diagnosticPath?: string,
): string {
  if (!diagnosticPath) {
    return result;
  }

  return [
    "[Tool execution error]",
    `error_report_path: ${diagnosticPath}`,
    "",
    "The tool call failed. Use the error report to adjust arguments, choose another tool, or propose a code fix.",
    "",
    "raw_result:",
    result,
  ].join("\n");
}

function buildToolExceptionMessage(
  error: unknown,
  diagnosticPath?: string,
): string {
  const serializedError = serializeError(error);

  return [
    "[Tool execution exception]",
    diagnosticPath ? `error_report_path: ${diagnosticPath}` : undefined,
    "",
    "The tool threw an exception. Use the error report to adjust arguments, choose another tool, or propose a code fix.",
    "",
    "error:",
    JSON.stringify(serializedError, null, 2),
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

function buildToolBlockedMessage(
  decision: PermissionDecision,
  diagnosticPath?: string,
): string {
  return [
    "[Tool blocked by permission layer]",
    diagnosticPath ? `error_report_path: ${diagnosticPath}` : undefined,
    `reason: ${decision.reason ?? "工具调用被权限策略阻断。"}`,
    `severity: ${decision.severity ?? "error"}`,
    "",
    "Do not bypass the permission layer. Choose a safer tool/argument, keep operations inside the workspace, or ask the user for an explicit safe alternative.",
  ]
    .filter((line): line is string => line !== undefined)
    .join("\n");
}

export { createTool } from "./agent/tool-call-utils.ts";
export {
  CompiledStateGraph,
  END,
  MemoryGraphCheckpointer,
  START,
  StateGraph,
} from "./agent/graph.ts";

export type {
  ToolParameter,
  ToolDefinition,
  ToolCall,
  AssistantMessage,
  ToolMessage,
  Message,
  Tool,
  Middleware,
  MiddlewareContext,
};

export type {
  ConditionalRoute,
  ConditionalRouter,
  GraphCheckpoint,
  GraphCheckpointer,
  GraphEvent,
  GraphNode,
  GraphNodeContext,
  GraphNodeName,
  InvokeOptions,
  StateReducers,
  StateUpdate,
} from "./agent/graph.ts";
