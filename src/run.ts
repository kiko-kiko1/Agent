// src/run.ts
import { Agent } from "./agent.ts";
import { approveMiddleware, loggerMiddleware } from "./middlewares.ts";
import { a2aTools } from "./multi-agent.ts";
import { ORCHESTRATOR_SYSTEM_PROMPT } from "./orchestrator-prompt.ts";
import { tools } from "./tools.ts";

const agent = new Agent({});

agent.setSystemPrompt(ORCHESTRATOR_SYSTEM_PROMPT);

agent.setMiddleware([loggerMiddleware]);

[...tools, ...a2aTools].forEach((tool) => agent.addTool(tool));

const result = await agent.run(
  "帮我在 src 目录下创建一个 hello.ts 文件，内容是打印 'Hello, Agent!'",
);
console.log("✅ 最终回答：", result);
