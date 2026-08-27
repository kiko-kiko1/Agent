# AGENTS.md

## 项目概览

- 这是一个自研 TypeScript Agent 项目。
- `src/agent.ts` 是核心 Runtime，负责模型调用、工具调用循环、middleware、权限、诊断、tracing、RAG 和 context offload。
- `src/pi-harness/` 是任务编排、运行产物和评测层。
- `src/a2a.ts` 和 `src/multi-agent.ts` 提供轻量 A2A 多 Agent 协作能力。

## 常用命令

- `npm run repl`：启动交互式 REPL。
- `npm run api`：启动 PI Harness HTTP API。
- `npm run typecheck`：执行 TypeScript 类型检查。
- `npm run pi:harness <task.json>`：运行指定 PI Harness task。

## 工程约束

- 保持 Agent Runtime 与 PI Harness 解耦。
- 不要把完整历史 `messages.json` 当作长期记忆直接注入。
- A2A 子 Agent 默认不共享全局长期记忆，必要上下文由主 Agent 显式传递。
- 外部 MCP 工具使用 `<prefix>__<tool_name>` 命名规范。
- 运行产物写入 `.agent/` 下，避免污染源码目录。

## 修改要求

- 修改前先理解现有模块边界，优先复用本仓库已有模式。
- 新增跨入口能力时，优先接入 PI Harness adapter，确保 REPL 和 HTTP API 行为一致。
- 不保存 secret、token、私密凭证、一次性命令输出或完整代码 diff 到长期记忆。
