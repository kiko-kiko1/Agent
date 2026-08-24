# Code Review Packet

- Generated At: `2026-08-24T07:36:28.781Z`
- Root Dir: `/Users/bytedance/Desktop/廖可/Agent`

## Changed Files

- `README.md`
- `package.json`
- `src/agent.ts`
- `src/agent/context-offload.ts`
- `src/agent/diagnostics.ts`
- `src/agent/graph.ts`
- `src/agent/permission.ts`
- `src/agent/rag.ts`
- `src/agent/tool-call-utils.ts`
- `src/agent/tool-registry.ts`
- `src/agent/tracing.ts`
- `src/context.ts`
- `src/graph-smoke.ts`
- `src/mcp/mcp-server.ts`
- `src/middlewares.ts`
- `src/review/build-review-packet.ts`
- `src/review/context-builder.ts`
- `src/tools.ts`
- `src/types.ts`
- `tsconfig.json`

## Diff Stat

```text
README.md                    |  46 +++
 package.json                 |   3 +-
 src/agent.ts                 | 687 +++++++++++++++++++++++++++++++++++++------
 src/agent/tool-call-utils.ts |  12 +-
 src/context.ts               |  19 +-
 src/mcp/mcp-server.ts        |  18 +-
 src/middlewares.ts           |   9 +-
 src/tools.ts                 |  20 +-
 src/types.ts                 |   1 +
 tsconfig.json                |   3 +-
 10 files changed, 699 insertions(+), 119 deletions(-)
```

## Diff

```diff
diff --git a/README.md b/README.md
index 68c0e25..5cebd15 100644
--- a/README.md
+++ b/README.md
@@ -1 +1,47 @@
 # Agent
+
+## LangGraph 风格状态图
+
+项目提供轻量的 `StateGraph` 运行时，用于把 Agent、工具或普通函数编排成显式状态图。
+
+核心能力：
+
+- `START` / `END` 保留节点
+- `addNode` 注册节点
+- `addEdge` 注册普通边
+- `addConditionalEdges` 注册条件路由
+- `reducers` 合并节点返回的状态增量
+- `compile().invoke(...)` 一次性执行
+- `compile().stream(...)` 流式观察节点开始、结束、checkpoint 和结束事件
+- `MemoryGraphCheckpointer` 内存 checkpoint
+
+示例：
+
+```ts
+import { END, START, StateGraph } from "./src/agent.ts";
+
+interface State {
+  input: string;
+  messages: string[];
+  approved?: boolean;
+}
+
+const graph = new StateGraph<State>({
+  reducers: {
+    messages: (previous, next) => [...previous, ...next],
+  },
+})
+  .addNode("draft", async (state) => ({
+    messages: [`draft: ${state.input}`],
+  }))
+  .addNode("review", async () => ({
+    approved: true,
+    messages: ["review: approved"],
+  }))
+  .addEdge(START, "draft")
+  .addEdge("draft", "review")
+  .addConditionalEdges("review", (state) => (state.approved ? END : "draft"))
+  .compile();
+
+const result = await graph.invoke({ input: "hello", messages: [] });
+```
diff --git a/package.json b/package.json
index d5a6fbd..3ff3502 100644
--- a/package.json
+++ b/package.json
@@ -1,21 +1,22 @@
 {
   "name": "agent",
   "version": "1.0.0",
   "description": "",
   "main": "index.js",
   "scripts": {
     "repl": "tsx src/repl.ts",
     "run": "tsx src/run.ts",
-    "test": "echo \"Error: no test specified\" && exit 1"
+    "test": "echo \"Error: no test specified\" && exit 1",
+    "review:context": "tsx src/review/build-review-packet.ts"
   },
   "keywords": [],
   "author": "",
   "type": "module",
   "license": "ISC",
   "dependencies": {
     "@modelcontextprotocol/sdk": "^1.29.0",
     "@types/node": "^26.1.0",
     "tsx": "^4.23.0",
     "typescript": "^6.0.3"
   }
 }
diff --git a/src/agent.ts b/src/agent.ts
index 0a9a580..fb2ddfb 100644
--- a/src/agent.ts
+++ b/src/agent.ts
@@ -1,367 +1,864 @@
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
 import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio";
 import { Client } from "@modelcontextprotocol/sdk/client";
 import { McpTool } from "./mcp/mcp-server.ts";
 import type { SkillMeta } from "./agent/skill-loader.ts";
 import { readOllamaStream } from "./agent/ollama-stream.ts";
 import {
   normalizeToolArguments,
   stringifyToolResult,
 } from "./agent/tool-call-utils.ts";
-import { inspect } from "node:util";
+import { maybeOffloadContext } from "./agent/context-offload.ts";
+import type { ContextOffloadConfig } from "./agent/context-offload.ts";
+import { buildRagPrompt } from "./agent/rag.ts";
+import type { RagConfig } from "./agent/rag.ts";
+import { ToolRegistry } from "./agent/tool-registry.ts";
+import {
+  isToolResultError,
+  serializeError,
+  truncateForDiagnostic,
+  writeDiagnostic,
+} from "./agent/diagnostics.ts";
+import type { DiagnosticsConfig } from "./agent/diagnostics.ts";
+import { checkToolPermission } from "./agent/permission.ts";
+import type {
+  PermissionConfig,
+  PermissionDecision,
+} from "./agent/permission.ts";
+import { AgentTracer, elapsedMs, nowMs } from "./agent/tracing.ts";
+import type { TracingConfig } from "./agent/tracing.ts";
 
 export interface AgentConfig {
   model?: string;
   baseUrl?: string;
   stream?: boolean;
   middleware?: Middleware[];
   systemPrompt?: string;
   tools?: Tool[];
   maxSteps?: number;
   enableMcpTools?: boolean;
   skills?: SkillMeta[];
+  contextOffload?: ContextOffloadConfig;
+  rag?: RagConfig;
+  diagnostics?: DiagnosticsConfig;
+  permission?: PermissionConfig;
+  tracing?: TracingConfig;
 }
 
 export class Agent {
   private messages: Message[] = [];
   private tools: Tool[] = [];
   private config: AgentConfig;
   private mcpClient: Client;
   private mcpTools: McpTool[] = [];
   private lastContextUsageSnapshot?: ContextUsageSnapshot;
   private loadedSkillNames = new Set<string>();
+  private toolRegistry = new ToolRegistry();
 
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
+      contextOffload: {},
+      rag: {},
+      diagnostics: {},
+      permission: {},
+      tracing: {},
       ...config,
     };
     this.mcpClient = new Client({ name: "mini-helixent", version: "1.0.0" });
+    if (this.config.systemPrompt) {
+      this.setSystemPrompt(this.config.systemPrompt);
+    }
     if (this.config.tools) {
-      this.tools.push(...this.config.tools);
+      this.config.tools.forEach((tool) => this.addTool(tool));
     }
   }
 
   async connect() {
     if (!this.config.enableMcpTools) {
       return;
     }
 
     // 连接mcp server
     const transport = new StdioClientTransport({
       command: "npx",
       args: ["tsx", "src/mcp/mcp-server.ts"],
     });
 
     await this.mcpClient.connect(transport);
 
     const { tools } = await this.mcpClient.listTools();
     this.mcpTools = tools as McpTool[];
-    console.log(
-      `[MCP] 已连接，加载工具：${this.mcpTools.map((t) => t.name).join(", ")}`,
+    this.mcpTools.forEach((tool) =>
+      this.toolRegistry.registerMcpTool(tool, this.mcpClient),
     );
   }
 
   addTool(tool: Tool): this {
     this.tools.push(tool);
+    this.toolRegistry.registerLocalTool(tool);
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
 
-    console.log(`[Agent] 加载技能：${skill.name}`);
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
+    extraMessages: Message[] = [],
+    tracer?: AgentTracer,
   ): Promise<AssistantMessage> {
-    // 处理message
-    const contextMessage = await trimMessage(this.messages);
-    console.log(
-      "🚀 ~ Agent ~ callModel ~ this.messages:",
-      inspect(this.messages, {
-        depth: null,
-        colors: true,
-        maxArrayLength: null,
-        maxStringLength: null,
-      }),
-    );
+    const requestMessages = [...this.messages, ...extraMessages];
+    const contextMessage = await trimMessage(requestMessages);
     this.lastContextUsageSnapshot = createContextUsageSnapshot(
-      this.messages,
+      requestMessages,
       contextMessage,
     );
     const body: Record<string, unknown> = {
       model: this.config.model,
       messages: contextMessage,
       stream: this.config.stream,
     };
 
-    if (
-      includeMcpTools &&
-      this.config.enableMcpTools &&
-      this.mcpTools.length > 0
-    ) {
-      body.tools = this.mcpTools.map((t) => ({
-        type: "function",
-        function: {
-          name: t.name,
-          description: t.description,
-          parameters: t.inputSchema,
-        },
-      }));
+    const modelTools = includeMcpTools
+      ? this.toolRegistry.listModelTools()
+      : [];
+    if (modelTools.length > 0) {
+      body.tools = modelTools;
     }
 
-    const res = await fetch(this.config.baseUrl!, {
-      method: "POST",
-      headers: { "Content-Type": "application/json" },
-      body: JSON.stringify(body),
+    const modelCallStartedAt = nowMs();
+    tracer?.addStep("model_call", {
+      model: this.config.model,
+      stream: this.config.stream,
+      rawMessageCount: requestMessages.length,
+      sentMessageCount: contextMessage.length,
+      contextUsage: this.lastContextUsageSnapshot,
+      tools: modelTools.map((tool) => ({
+        name: tool.function.name,
+        description: tool.function.description,
+        parameters: tool.function.parameters,
+      })),
     });
 
-    if (!res.ok) {
-      const errorText = await res.text().catch(() => "");
-      throw new Error(`HTTP error! status: ${res.status} ${errorText}`);
-    }
+    try {
+      const res = await fetch(this.config.baseUrl!, {
+        method: "POST",
+        headers: { "Content-Type": "application/json" },
+        body: JSON.stringify(body),
+      });
+
+      if (!res.ok) {
+        const errorText = await res.text().catch(() => "");
+        throw new Error(`HTTP error! status: ${res.status} ${errorText}`);
+      }
 
-    let message: AssistantMessage;
+      let message: AssistantMessage;
 
-    if (this.config.stream && res.body) {
-      message = await readOllamaStream(res.body, onChunk);
-    } else {
-      const data = await res.json();
-      message = data.message;
-    }
+      if (this.config.stream && res.body) {
+        message = await readOllamaStream(res.body, onChunk);
+      } else {
+        const data = await res.json();
+        message = data.message;
+      }
 
-    if (!message.content && !message.tool_calls?.length) {
-      message.content = "模型返回了空响应，请换个说法再试。";
-    }
+      if (!message.content && !message.tool_calls?.length) {
+        message.content = "模型返回了空响应，请换个说法再试。";
+      }
 
-    return message;
+      tracer?.addStep(
+        "model_response",
+        {
+          role: message.role,
+          content: message.content,
+          tool_calls: message.tool_calls,
+        },
+        elapsedMs(modelCallStartedAt),
+      );
+
+      return message;
+    } catch (error) {
+      const report = await writeDiagnostic(
+        {
+          kind: "model_call_error",
+          title: "模型调用失败",
+          error: serializeError(error),
+          data: truncateForDiagnostic({
+            baseUrl: this.config.baseUrl,
+            model: this.config.model,
+            stream: this.config.stream,
+            rawMessages: requestMessages,
+            sentMessages: contextMessage,
+            tools: modelTools.map((tool) => ({
+              name: tool.function.name,
+              description: tool.function.description,
+              parameters: tool.function.parameters,
+            })),
+          }),
+        },
+        this.config.diagnostics,
+      );
+      tracer?.addStep("diagnostic_written", {
+        kind: "model_call_error",
+        path: report?.jsonPath,
+      });
+      throw error;
+    }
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
 
+  private async buildRagMessages(userInput: string): Promise<Message[]> {
+    const prompt = await buildRagPrompt(userInput, this.config.rag);
+    if (!prompt) return [];
+
+    return [{ role: "system", content: prompt }];
+  }
+
   async run(
     userInput: string,
     onChunk?: (chunk: string) => void,
   ): Promise<string> {
-    const matchedSkill = await this.selectSkillForInput(userInput);
-    if (matchedSkill) {
-      this.injectSkill(matchedSkill);
-    }
-
-    this.messages.push({ role: "user", content: userInput });
-    this.runMiddleware("beforeAgentRun", {
-      messages: this.messages,
-      tools: this.tools,
-      systemPrompt: this.config.systemPrompt,
-    });
+    const tracer = new AgentTracer(userInput, this.config.tracing);
+    try {
+      const matchedSkill = await this.selectSkillForInput(userInput);
+      tracer.addStep("skill_match", {
+        matched: matchedSkill
+          ? {
+              name: matchedSkill.name,
+              description: matchedSkill.description,
+              skillDir: matchedSkill.skillDir,
+            }
+          : null,
+      });
+      if (matchedSkill) {
+        this.injectSkill(matchedSkill);
+      }
 
-    let assistantMsg = await this.callModel(onChunk);
-    this.messages.push(assistantMsg);
-
-    const maxToolCalls = this.config.maxSteps || 10;
-    let toolCallCount = 0;
-
-    while (
-      assistantMsg.tool_calls &&
-      assistantMsg.tool_calls.length > 0 &&
-      toolCallCount < maxToolCalls
-    ) {
-      const toolMessages = await Promise.all(
-        assistantMsg.tool_calls.map(async (toolCall): Promise<ToolMessage> => {
-          const { arguments: args } = toolCall.function;
-          const result = await this.mcpClient.callTool({
-            name: toolCall.function.name,
-            arguments: normalizeToolArguments(args),
-          });
-          return {
-            role: "tool",
-            content: stringifyToolResult(result),
-          };
-        }),
+      this.messages.push({ role: "user", content: userInput });
+      const ragMessages = await this.buildRagMessages(userInput);
+      if (ragMessages.length > 0) {
+        tracer.addStep("rag_injected", {
+          count: ragMessages.length,
+          messages: ragMessages,
+        });
+      }
+      await this.runMiddleware("beforeAgentRun", {
+        messages: this.messages,
+        tools: this.tools,
+        systemPrompt: this.config.systemPrompt,
+      });
+
+      let assistantMsg = await this.callModel(
+        onChunk,
+        true,
+        ragMessages,
+        tracer,
       );
+      this.messages.push(assistantMsg);
 
-      this.messages.push(...toolMessages);
+      const maxToolCalls = this.config.maxSteps || 10;
+      let toolCallCount = 0;
+
+      while (
+        assistantMsg.tool_calls &&
+        assistantMsg.tool_calls.length > 0 &&
+        toolCallCount < maxToolCalls
+      ) {
+        const toolMessages = await Promise.all(
+          assistantMsg.tool_calls.map(
+            async (toolCall): Promise<ToolMessage> => {
+              const { arguments: args } = toolCall.function;
+              const toolName = toolCall.function.name;
+              const rawArgs = normalizeToolArguments(args) ?? {};
+              const normalizedArgs = this.toolRegistry.normalizeArgs(
+                toolName,
+                rawArgs,
+              );
+              const toolMeta = this.toolRegistry.get(toolName);
+              const middlewareContext = {
+                messages: this.messages,
+                tools: this.tools,
+                systemPrompt: this.config.systemPrompt,
+              };
+
+              tracer.addStep("tool_call", {
+                toolName,
+                rawArgs,
+                normalizedArgs,
+                tool: toolMeta
+                  ? {
+                      name: toolMeta.name,
+                      source: toolMeta.source,
+                      riskLevel: toolMeta.riskLevel,
+                      description: toolMeta.description,
+                    }
+                  : undefined,
+              });
+
+              await this.runMiddleware("beforeToolCall", middlewareContext, {
+                toolName,
+                rawArgs,
+                normalizedArgs,
+                tool: toolMeta,
+              });
+              await this.runMiddleware(
+                "beforeToolExecution",
+                middlewareContext,
+                {
+                  toolName,
+                  args: normalizedArgs,
+                  rawArgs,
+                  tool: toolMeta,
+                },
+              );
+
+              const permissionDecision = checkToolPermission(
+                {
+                  toolName,
+                  riskLevel: toolMeta?.riskLevel ?? "safe",
+                  args: normalizedArgs,
+                  workspaceRoot: this.config.permission?.workspaceRoot,
+                },
+                this.config.permission,
+              );
+              tracer.addStep("permission_check", {
+                toolName,
+                riskLevel: toolMeta?.riskLevel ?? "safe",
+                args: normalizedArgs,
+                decision: permissionDecision,
+              });
+
+              if (!permissionDecision.allowed) {
+                const diagnosticPath = await this.writeToolBlockedDiagnostic({
+                  toolName,
+                  rawArgs,
+                  normalizedArgs,
+                  permissi
...[truncated 116605 chars]