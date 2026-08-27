# REPL 与 HTTP API 长期记忆能力

## 背景

当前 Agent 只在单个 `Agent` 实例内部保留短期对话历史。REPL 和 HTTP API 入口都通过 PI Harness 执行任务，每次任务都会创建新的 `Agent` 实例，因此下一次任务默认拿不到上一轮上下文。PI Harness 会记录 `messages.json` 等运行产物，但它们是审计与复现材料，不应该被当作长期记忆直接回放。现有 RAG 面向项目文件检索，context offload 面向大型工具结果落盘，也不等价于长期记忆。

主流 Coding Agent 的长期记忆不是单一文件，而是分层体系：

- Codex 使用 `AGENTS.md` 作为自动加载的仓库指令文件，支持全局、项目、子目录分层，以及 `AGENTS.override.md` 覆盖。
- Claude Code 使用 `CLAUDE.md` / `.claude/` / 用户级记忆等分层文件，并支持自动记忆和可编辑记忆。
- Claude Memory Tool / Managed Agents Memory Store 将长期记忆抽象为可读写的文本文件集合，由宿主应用控制存储位置、权限和审计。

因此，本项目不应把长期记忆简化成“只有一个 `Agent.md`”，也不应把所有内容都塞进 `.agent/memory/project.md`。更合理的方案是：仓库指令、用户偏好、自动沉淀记忆、会话审计各有边界。

## 目标

为以下入口增加本地、可审计、可关闭的长期记忆能力：

- `npm run repl`
- HTTP API `POST /tasks`

第一阶段不默认给 A2A 子 Agent 接入长期记忆。主 Agent 可以在后续设计中按任务选择性地把必要背景传给子 Agent，但子 Agent 不直接共享全局长期记忆。

## 非目标

- 不替换现有 Agent runtime loop。
- 不把上一轮完整 `messages.json` 恢复进上下文。
- 不在本阶段引入向量数据库或 embedding 依赖。
- 不保存 secret、token、私密凭证、原始命令输出、完整工具结果或完整代码 diff。
- 不把短期会话历史、仓库规范、用户偏好和自动总结混在同一个文件里。
- 当新记忆与旧记忆冲突时，不静默覆盖旧内容。

## 设计原则

1. **分层加载**：越通用的记忆越早加载，越靠近当前工作目录的指令越晚加载，后者在冲突时优先。
2. **指令与事实分离**：`AGENTS.md` 记录 Agent 应如何在本仓库工作；自动记忆记录从任务中沉淀出的事实、偏好和待办。
3. **人类可审计**：所有长期记忆都用 Markdown / JSONL 文件落地，不写入不可见黑盒。
4. **不回放全文历史**：session 记录用于审计和调试，不作为默认上下文全文注入。
5. **默认保守写入**：只保存明确、长期有效、可复用的信息；冲突写入待确认区。
6. **可演进**：先做文件型记忆，接口预留给未来的向量检索或外部 memory store。

## 记忆分层

### 1. Agent 指令记忆

用途：保存仓库级、目录级的 Agent 工作规范，例如项目结构、测试命令、代码风格、禁止事项、完成标准。

文件约定：

```text
AGENTS.md
AGENTS.override.md
src/**/AGENTS.md
src/**/AGENTS.override.md
```

加载规则参考 Codex：

1. 从项目根目录开始，沿当前工作目录路径逐层查找。
2. 同一目录下 `AGENTS.override.md` 优先于 `AGENTS.md`。
3. 从根目录到当前目录依次拼接，越靠近当前目录的规则越晚出现，冲突时语义上优先。
4. 空文件跳过。
5. 总注入内容受 `maxInjectedChars` 限制。

兼容规则：

- 主规范使用 `AGENTS.md`，不使用 `Agent.md` 作为主文件名。
- 可配置 fallback 文件名，例如 `CLAUDE.md`、`Agent.md`，用于兼容已有项目。
- 第一阶段默认 fallback 为 `["CLAUDE.md", "Agent.md"]`。

### 2. 用户级记忆

用途：保存用户跨项目偏好，例如沟通语言、是否偏好先写计划、测试习惯、提交习惯。

默认位置：

```text
~/.mini-helixent/memory/user.md
```

考虑到当前实现优先服务本仓库，第一阶段也允许镜像到：

```text
.agent/memory/user.md
```

优先级：

1. 用户级全局记忆。
2. 项目内用户记忆。

项目内记忆可以补充全局偏好，但不应无提示覆盖全局偏好。

### 3. 项目自动记忆

用途：保存 Agent 从 REPL/API 任务中自动沉淀出的长期事实。

默认位置：

```text
.agent/memory/auto/
  decisions.md
  lessons.md
  facts.md
  pending.md
```

建议分类：

- `decisions.md`：架构决策、技术选型、边界约定。
- `lessons.md`：已验证的问题、踩坑、修复经验。
- `facts.md`：稳定项目事实，例如入口、目录职责、命令。
- `pending.md`：未完成任务、冲突记忆、需要用户确认的内容。

写入策略：

- 默认只追加，不自动重写大段内容。
- 如果检测到冲突，写入 `pending.md` 的“待确认冲突”区。
- 只有用户明确确认后，才把冲突结果迁移到稳定记忆文件。

### 4. 会话审计记忆

用途：记录每次 REPL/API task 的轻量事件，便于复现和调试，但不作为默认长期上下文全文注入。

默认位置：

```text
.agent/memory/sessions/
  repl.jsonl
  api.jsonl
```

每条 JSONL 建议包含：

```ts
interface MemorySessionEvent {
  timestamp: string;
  sessionId: string;
  entrypoint: "repl" | "api";
  taskId?: string;
  userInputSummary: string;
  finalOutputSummary?: string;
  savedMemoryFiles: string[];
  warnings?: string[];
}
```

## 运行流程

每次 PI Harness task 启动前：

1. 解析 `MemoryConfig`。
2. 发现并加载 Agent 指令记忆。
3. 加载用户级记忆和项目自动记忆。
4. 按优先级和大小限制生成 memory prompt。
5. 在创建 Agent 前，将 memory prompt 拼接到 task system prompt。

每次 PI Harness task 结束后：

1. 读取用户输入、最终输出和必要的近期 messages。
2. 提取长期记忆候选项。
3. 按类别写入 `auto/*.md` 或用户记忆。
4. 写入 session JSONL 审计事件。
5. 如果有冲突或保存失败，写入 artifact 诊断文件，不中断主任务。

记忆注入和保存应集中在 `src/pi-harness/adapter.ts`，确保 REPL 与 HTTP API 行为一致。

## 配置

新增 `MemoryConfig`，并通过 PI Harness task 类型向外暴露：

```ts
interface MemoryConfig {
  enabled?: boolean;
  rootDir?: string;
  sessionId?: string;
  entrypoint?: "repl" | "api";
  includeAgentInstructions?: boolean;
  includeUserMemory?: boolean;
  includeAutoMemory?: boolean;
  autoSave?: boolean;
  maxInjectedChars?: number;
  instructionFilenames?: string[];
  fallbackInstructionFilenames?: string[];
}
```

默认值：

- `enabled: true`
- `rootDir: ".agent/memory"`
- `sessionId: "default"`
- `includeAgentInstructions: true`
- `includeUserMemory: true`
- `includeAutoMemory: true`
- `autoSave: true`
- `maxInjectedChars: 12000`
- `instructionFilenames: ["AGENTS.override.md", "AGENTS.md"]`
- `fallbackInstructionFilenames: ["CLAUDE.md", "Agent.md"]`

入口默认：

- REPL：`sessionId: "repl"`，`entrypoint: "repl"`。
- HTTP API：`sessionId: "api"`，`entrypoint: "api"`，允许请求体覆盖。
- 请求可通过 `memory.enabled=false` 同时关闭记忆注入与写入。

## 组件设计

新增 `src/agent/memory.ts`，职责包括：

- 解析 memory 配置。
- 初始化 `.agent/memory/auto/` 和 `.agent/memory/sessions/`。
- 按工作目录发现 `AGENTS.override.md` / `AGENTS.md` / fallback 指令文件。
- 加载用户级记忆和项目自动记忆。
- 构建 memory prompt。
- 提取并保存长期记忆候选项。
- 写入 session JSONL。
- 记录 memory warning，不中断 Agent 主任务。

尽量不修改 `src/agent.ts`。Agent runtime 仍然专注于模型调用、工具调用、middleware、权限、诊断和 tracing。

更新 PI Harness 类型：

- 给 `PiHarnessTask` 增加 `memory?: MemoryConfig`。
- 给 `PiAgentAdapterInput` 增加 `memory?: MemoryConfig`。

更新入口：

- `src/repl.ts`：默认启用 memory，传入 `entrypoint: "repl"` 和 `sessionId: "repl"`。
- `src/pi-harness/server.ts`：规范化 HTTP `memory` 配置，默认 `entrypoint: "api"` 和 `sessionId: "api"`。
- `src/pi-harness/adapter.ts`：在最终确定 `new Agent` 的 system prompt 前加载 memory，并在任务完成后保存 memory。

## Memory Prompt 结构

注入到 system prompt 的内容应明确标记来源和优先级：

```text
## Long-Term Memory

### Agent Instructions
Source: AGENTS.md, src/.../AGENTS.md
...

### User Memory
Source: ~/.mini-helixent/memory/user.md, .agent/memory/user.md
...

### Project Auto Memory
Source: .agent/memory/auto/*.md
...
```

约束：

- 不把 session JSONL 全量注入。
- 不把 PI Harness `messages.json` 全量注入。
- 超过大小限制时，优先保留目录级 Agent 指令、pending 冲突、用户偏好和最近确认的项目决策。

## 错误处理

- 如果 `AGENTS.md` 不存在，首轮可生成一个最小模板。
- 如果 memory 目录不存在，自动创建。
- 如果 memory 读取失败，不中断 Agent task，并将 warning 写入运行产物。
- 如果 memory 保存失败，不让用户任务失败，只在 artifact 目录记录失败信息。
- 如果发现 secret/token 模式，跳过保存并记录 warning。

## 测试

增加聚焦测试或 smoke check：

- adapter 可以读取根目录 `AGENTS.md` 并完成 memory 注入。
- 子目录 `AGENTS.override.md` 能覆盖根目录 `AGENTS.md`。
- HTTP task 可以通过 `memory.enabled=false` 关闭 memory。
- 第二个 task 可以读取第一个 task 沉淀的 `auto/decisions.md` 或 `auto/facts.md`。
- memory 不会注入完整历史 `messages.json`。
- session JSONL 会写入配置指定的 session ID 文件。
- A2A 子 Agent 默认不接收长期记忆。

## 验收标准

- REPL task 和 HTTP `/tasks` 使用同一套 memory 实现。
- 长期记忆可以跨独立 PI Harness task 生效。
- Agent 指令记忆、用户记忆、自动项目记忆和 session 审计边界清晰。
- 每个 task 都可以关闭 memory。
- A2A 子 Agent 默认不接收长期记忆。
- memory 文件可读、可审计、可手动编辑。
- 现有 Agent runtime、工具、tracing、diagnostics、RAG 和 context offload 行为保持兼容。

## 参考依据

- OpenAI Codex `AGENTS.md`：使用全局、项目、子目录分层指令文件，支持 override 和 fallback，按目录链拼接并受大小限制。
- Claude Code memory：使用 `CLAUDE.md`、用户级记忆、项目级记忆、自动记忆和 `/memory` 编辑入口。
- Claude Memory Tool / Managed Agents Memory Store：将长期记忆建模为宿主应用控制的文本文件集合，强调按需读取、权限边界和审计。
