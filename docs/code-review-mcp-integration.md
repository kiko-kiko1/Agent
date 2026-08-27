# Code Review Agent MCP 配置清单与集成步骤

## 目标

为 Code Review Agent 建立一组可组合的 MCP Server，使 Agent 能够完成：

- 获取评审事实：diff、文件内容、提交历史、PR 描述、CI 状态。
- 运行验证：类型检查、lint、单测、构建、静态安全扫描。
- 扩展上下文：团队规范、历史决策、需求/任务背景。
- 回写结论：PR 评论、评审摘要、飞书通知或任务状态更新。

当前项目的 `AgentConfig.mcpServers` 已支持三类 transport：

- `stdio`
- `streamable-http`
- `sse`

当前项目也已支持 `toolNamePrefix`，应强制为每个外部 MCP Server 设置前缀，避免 `ToolRegistry` 中同名工具被覆盖。

## 推荐 MCP 清单

### P0：最小可用集

| MCP Server | 前缀 | 主要能力 | 典型工具 |
| --- | --- | --- | --- |
| local workspace | `local` | 本地文件、目录、受控 shell | `read_file`、`list_files`、`bash` |
| git/repo | `git` | diff、commit、branch、blame、历史文件 | `get_diff`、`show_commit`、`blame`、`list_changed_files` |
| code search | `code` | 仓库搜索、符号定位、引用分析 | `search`、`find_references`、`read_symbol` |
| static analysis | `static` | 类型检查、lint、格式检查、Semgrep/CodeQL | `ts_check`、`eslint`、`semgrep` |
| PR platform | `pr` | 读取 PR/MR 元信息、CI、评论、回写 review | `get_pr`、`list_comments`、`get_ci_status`、`create_comment` |

P0 组合适合先把 Agent 做成可评测的 Code Review worker。它可以输出结构化 findings，但外部回写评论建议默认走人工确认。

#### P0 详细规格

P0 的目标不是覆盖所有 Review 场景，而是先保证 Agent 对每条结论都有可追溯证据。P0 MCP 应只解决五件事：

```text
1. 知道本次要审什么：PR/diff/changed files。
2. 能读取相关代码：文件内容、调用点、相邻上下文。
3. 能理解历史背景：commit、blame、merge base。
4. 能跑低成本验证：typecheck、lint、单测、构建。
5. 能回写或生成评审结论：PR comment 或 review packet。
```

P0 不包含浏览器验证、视觉对比、飞书通知、需求系统联动。这些放到 P1/P2，避免第一阶段引入过多不稳定外部依赖。

#### P0-1：`local` workspace MCP

职责边界：

- 只负责工作区内文件读取、目录枚举和受控 shell。
- 不负责 git 语义，不负责 PR 平台语义。
- `bash` 只能作为兜底验证能力，优先使用 `static` 和 `git` 的结构化工具。

必备工具：

```text
local__read_file
local__list_files
local__bash
```

建议 schema：

```json
{
  "local__read_file": {
    "file_path": "string",
    "start_line": "number?",
    "end_line": "number?",
    "max_chars": "number?"
  },
  "local__list_files": {
    "dir_path": "string?",
    "max_entries": "number?"
  },
  "local__bash": {
    "command": "string",
    "cwd": "string?",
    "timeoutMs": "number?"
  }
}
```

集成建议：

- 当前仓库已有 `src/mcp/mcp-server.ts`，第一阶段可以继续复用。
- 后续建议新增 `src/mcp/workspace-server.ts`，把 `get_weather`、`web_search` 等非 Code Review 工具移出 P0。
- `local__bash` 必须继续受 `blockDangerousCommands` 约束。

#### P0-2：`git` repo MCP

职责边界：

- 提供 git 事实，不做主观判断。
- 只开放只读命令。
- 所有输出必须支持 `max_chars`，避免 diff 或 blame 撑爆上下文。

必备工具：

```text
git__status
git__diff
git__list_changed_files
git__show
git__blame
git__merge_base
```

建议 schema：

```json
{
  "git__diff": {
    "base": "string?",
    "head": "string?",
    "staged": "boolean?",
    "pathspecs": "string[]?",
    "context_lines": "number?",
    "max_chars": "number?"
  },
  "git__list_changed_files": {
    "base": "string?",
    "head": "string?",
    "staged": "boolean?"
  },
  "git__show": {
    "rev": "string",
    "path": "string?",
    "max_chars": "number?"
  },
  "git__blame": {
    "file_path": "string",
    "start_line": "number?",
    "end_line": "number?"
  },
  "git__merge_base": {
    "base": "string",
    "head": "string"
  }
}
```

默认 diff 策略：

```text
1. 如果有 PR 平台上下文，优先使用 PR 平台给出的 base/head。
2. 如果没有 PR 上下文，使用 merge-base(main, HEAD)..HEAD。
3. 如果当前只是本地未提交变更，使用 git diff + git diff --staged。
```

安全约束：

- 禁止暴露 `commit`、`push`、`reset`、`checkout`、`clean`、`rebase`、`merge` 等写入或破坏性能力。
- 需要切换分支或修改 git 状态时，由用户手动执行，Agent 只说明需要的命令。

#### P0-3：`code` search MCP

职责边界：

- 提供仓库级检索与代码上下文扩展。
- 优先基于 `rg` 和语言服务/AST；没有 AST 时可先用 `rg` 实现。
- 不负责运行测试，也不负责改文件。

必备工具：

```text
code__search
code__find_references
code__read_context
code__list_symbols
```

建议 schema：

```json
{
  "code__search": {
    "query": "string",
    "path": "string?",
    "glob": "string?",
    "max_results": "number?"
  },
  "code__find_references": {
    "symbol": "string",
    "path": "string?",
    "max_results": "number?"
  },
  "code__read_context": {
    "file_path": "string",
    "line": "number",
    "before": "number?",
    "after": "number?"
  },
  "code__list_symbols": {
    "file_path": "string"
  }
}
```

输出要求：

```json
{
  "results": [
    {
      "file": "src/agent.ts",
      "line": 139,
      "column": 11,
      "text": "const servers = this.config.mcpServers ?? getDefaultMcpServers();"
    }
  ],
  "truncated": false
}
```

Review 使用原则：

- 每个非显然问题至少补一次上下文读取，不能只凭 diff 单行判断。
- 涉及公共 API、配置入口、权限逻辑时必须查引用。

#### P0-4：`static` analysis MCP

职责边界：

- 把本地验证命令包装成结构化结果。
- 命令白名单由 MCP server 内部维护，不接受模型传任意 shell。
- 失败输出要保留 `stdout`、`stderr`、`exitCode` 和解析后的 diagnostics。

必备工具：

```text
static__typecheck
static__lint
static__test
static__build
static__semgrep
static__run_script
```

建议 schema：

```json
{
  "static__typecheck": {
    "timeoutMs": "number?"
  },
  "static__lint": {
    "timeoutMs": "number?"
  },
  "static__test": {
    "test_name": "string?",
    "timeoutMs": "number?"
  },
  "static__build": {
    "timeoutMs": "number?"
  },
  "static__semgrep": {
    "config": "string?",
    "timeoutMs": "number?"
  },
  "static__run_script": {
    "script": "typecheck | lint | test | build",
    "args": "string[]?",
    "timeoutMs": "number?"
  }
}
```

统一输出格式：

```json
{
  "ok": false,
  "command": "npm run typecheck",
  "exitCode": 2,
  "durationMs": 1280,
  "stdout": "",
  "stderr": "src/example.ts(12,5): error TS2322: ...",
  "diagnostics": [
    {
      "file": "src/example.ts",
      "line": 12,
      "column": 5,
      "severity": "error",
      "message": "Type mismatch"
    }
  ]
}
```

第一阶段建议只启用：

```text
static__typecheck
static__run_script(script = "typecheck")
```

等项目里有稳定 lint/test/build 脚本后再打开其它工具，避免 Review Agent 把仓库已有的缺失脚本误判成代码问题。

#### P0-5：`pr` platform MCP

职责边界：

- 读取 PR 元信息、diff、评论、CI 状态。
- 回写评论属于写操作，默认需要人工确认。
- PR 平台差异较大，应通过远程 MCP 或独立 adapter 屏蔽 GitHub/GitLab/Gerrit/内部平台差异。

必备工具：

```text
pr__get_pull_request
pr__get_diff
pr__list_comments
pr__get_ci_status
pr__create_review_comment
pr__submit_review
```

建议 schema：

```json
{
  "pr__get_pull_request": {
    "owner": "string?",
    "repo": "string?",
    "pull_number": "string"
  },
  "pr__get_diff": {
    "pull_number": "string",
    "max_chars": "number?"
  },
  "pr__get_ci_status": {
    "pull_number": "string"
  },
  "pr__create_review_comment": {
    "pull_number": "string",
    "file_path": "string",
    "line": "number",
    "body": "string"
  },
  "pr__submit_review": {
    "pull_number": "string",
    "event": "COMMENT | REQUEST_CHANGES | APPROVE",
    "body": "string"
  }
}
```

第一阶段建议只启用 read-only：

```text
pr__get_pull_request
pr__get_diff
pr__list_comments
pr__get_ci_status
```

写能力接入条件：

- Agent 已能生成结构化 findings。
- Permission layer 能识别 `pr__create_review_comment` 和 `pr__submit_review` 为 `write`。
- 写入前有人工确认或 CI 环境中的显式授权变量，例如 `AGENT_ALLOW_PR_WRITE=1`。

#### P0 工具调用顺序

一次 P0 Code Review 的默认链路：

```text
1. pr__get_pull_request，如果没有 PR 上下文则跳到 git__status。
2. pr__get_diff 或 git__diff 获取变更。
3. git__list_changed_files 收敛文件范围。
4. code__search / code__read_context 补充被调用方、调用方和配置入口。
5. static__typecheck 运行最低成本验证。
6. static__run_script 按项目实际脚本补跑 lint/test/build。
7. 汇总 findings，引用文件行号、命令输出和规范依据。
8. 生成 review packet；PR 写评论默认等待确认。
```

#### P0 配置片段

```ts
import type { McpServerConfig } from "./src/agent.ts";

export function getCodeReviewP0McpServers(): McpServerConfig[] {
  return [
    {
      name: "local",
      command: "npx",
      args: ["tsx", "src/mcp/mcp-server.ts"],
      toolNamePrefix: "local",
    },
    {
      name: "git",
      command: "npx",
      args: ["tsx", "src/mcp/git-server.ts"],
      toolNamePrefix: "git",
    },
    {
      name: "code-search",
      command: "npx",
      args: ["tsx", "src/mcp/code-search-server.ts"],
      toolNamePrefix: "code",
    },
    {
      name: "static-analysis",
      command: "npx",
      args: ["tsx", "src/mcp/static-analysis-server.ts"],
      toolNamePrefix: "static",
    },
    {
      name: "pr-platform",
      transport: "streamable-http",
      url: process.env.PR_MCP_URL!,
      headers: {
        Authorization: `Bearer ${process.env.PR_MCP_TOKEN}`,
      },
      toolNamePrefix: "pr",
      enabled: Boolean(process.env.PR_MCP_URL && process.env.PR_MCP_TOKEN),
    },
  ];
}
```

#### P0 验收标准

P0 完成后，必须能通过一个固定 fixture 跑通：

```text
输入：review 当前工作区未提交变更。
过程：读取 diff -> 补上下文 -> 跑 typecheck -> 输出 findings。
产物：.agent/review/latest.md 或 PI harness artifact。
```

验收检查：

- 工具列表里 P0 工具都有前缀：`local__`、`git__`、`code__`、`static__`、`pr__`。
- `git__diff` 能在没有 PR 平台时读取本地 unstaged/staged diff。
- `code__read_context` 能返回指定行附近上下文。
- `static__typecheck` 返回结构化 JSON，不只是裸日志。
- PR 写工具默认被标记为 `write`，不会静默发评论。
- Review 结果中的 blocking finding 必须有代码位置和工具证据。

### P1：前端 Code Review 增强

| MCP Server | 前缀 | 主要能力 | 典型工具 |
| --- | --- | --- | --- |
| browser/playwright | `browser` | 打开页面、交互、截图、控制台错误 | `open`、`click`、`screenshot`、`console_errors` |
| visual regression | `visual` | 截图对比、布局检查、a11y 基础扫描 | `compare_snapshot`、`check_layout`、`a11y_scan` |
| package/dependency | `pkg` | lockfile、依赖版本、license、CVE | `audit`、`license_check`、`explain_dependency` |

当前用户偏好强调高保真前端实现和视觉验证，因此前端改动进入评审范围时，应优先启用 `browser` 和 `visual`。

### P2：组织协作与知识增强

| MCP Server | 前缀 | 主要能力 | 典型工具 |
| --- | --- | --- | --- |
| docs/rag | `docs` | 团队规范、架构文档、历史决策检索 | `query_rules`、`read_doc` |
| issue/task | `task` | 需求上下文、验收标准、关联任务 | `get_issue`、`list_requirements` |
| lark | `lark` | 飞书通知、审批/任务/消息协作闭环 | `send_message`、`create_task`、`get_doc` |

知识类 MCP 不应替代代码事实。推荐顺序是：先读 diff 和代码，再查规范和任务，最后形成结论。

## 配置样例

### TypeScript 直接配置

当前项目可以在创建 `Agent` 时显式传入多个 MCP Server：

```ts
import { Agent, type McpServerConfig } from "./src/agent.ts";

const mcpServers: McpServerConfig[] = [
  {
    name: "local",
    command: "npx",
    args: ["tsx", "src/mcp/mcp-server.ts"],
    toolNamePrefix: "local",
  },
  {
    name: "git",
    command: "npx",
    args: ["-y", "@modelcontextprotocol/server-git"],
    toolNamePrefix: "git",
  },
  {
    name: "code-search",
    command: "npx",
    args: ["tsx", "src/mcp/code-search-server.ts"],
    toolNamePrefix: "code",
  },
  {
    name: "static-analysis",
    command: "npx",
    args: ["tsx", "src/mcp/static-analysis-server.ts"],
    toolNamePrefix: "static",
  },
  {
    name: "pr-platform",
    transport: "streamable-http",
    url: process.env.PR_MCP_URL!,
    headers: {
      Authorization: `Bearer ${process.env.PR_MCP_TOKEN}`,
    },
    toolNamePrefix: "pr",
  },
  {
    name: "browser",
    transport: "streamable-http",
    url: process.env.BROWSER_MCP_URL!,
    headers: process.env.BROWSER_MCP_TOKEN
      ? { Authorization: `Bearer ${process.env.BROWSER_MCP_TOKEN}` }
      : undefined,
    toolNamePrefix: "browser",
    enabled: process.env.AGENT_ENABLE_BROWSER_MCP === "1",
  },
  {
    name: "lark",
    command: process.env.LARK_MCP_COMMAND!,
    args: process.env.LARK_MCP_ARGS ? JSON.parse(process.env.LARK_MCP_ARGS) : [],
    toolNamePrefix: "lark",
    enabled: process.env.AGENT_ENABLE_LARK_MCP === "1",
  },
];

const agent = new Agent({
  enableMcpTools: true,
  mcpServers,
});

await agent.connect();
```

说明：

- `src/mcp/code-search-server.ts` 和 `src/mcp/static-analysis-server.ts` 是建议新增的本地 MCP Server，目前仓库内尚未实现。
- PR 平台 MCP 依赖具体平台，建议优先用远程 `streamable-http`，避免把平台 token 泄露到模型可控的 shell 环境。
- 飞书 MCP 当前项目已有环境变量入口：`AGENT_ENABLE_LARK_MCP`、`LARK_MCP_COMMAND`、`LARK_MCP_ARGS`、`LARK_MCP_TOOL_PREFIX`。

### 环境变量清单

```bash
# P0: PR/MR 平台
PR_MCP_URL="https://example.com/mcp"
PR_MCP_TOKEN="<token>"

# P1: 浏览器/视觉验证
AGENT_ENABLE_BROWSER_MCP=1
BROWSER_MCP_URL="http://127.0.0.1:7331/mcp"
BROWSER_MCP_TOKEN=""

# P2: 飞书协作，可选
AGENT_ENABLE_LARK_MCP=1
LARK_MCP_COMMAND="<your-lark-mcp-server-command>"
LARK_MCP_ARGS='[]'
LARK_MCP_TOOL_PREFIX="lark"
```

## 工具命名规范

所有外部 MCP 工具进入模型前统一使用：

```text
<prefix>__<tool_name>
```

推荐前缀：

```text
local__
git__
code__
static__
pr__
browser__
visual__
docs__
task__
lark__
pkg__
```

禁止无前缀接入外部 MCP Server。原因是当前 `ToolRegistry` 使用 `Map` 保存工具，同名工具后注册会覆盖先注册工具。

## 权限与风险分级

Code Review Agent 应按工具风险分层授权：

| 风险级别 | 工具类型 | 默认策略 |
| --- | --- | --- |
| safe/read | 读文件、读 diff、查 PR、查文档 | 自动允许 |
| network | PR 平台、飞书、外部文档检索 | 允许读取；写操作需确认 |
| exec | shell、测试、构建、扫描 | 仅允许白名单命令 |
| write | PR 评论、飞书消息、任务状态更新、文件写入 | 默认人工确认 |

建议 shell 白名单：

```text
npm run typecheck
npm test
npm run lint
npm run build
npx tsc --noEmit
npx eslint .
npx semgrep scan
git diff
git status
git show
rg
```

继续保留并默认开启 `blockDangerousCommands`。

## 集成步骤

### 1. 固化 MCP 配置入口

新增一个集中配置模块，例如：

```text
src/mcp/code-review-config.ts
```

职责：

- 从环境变量读取远程 MCP 地址和 token。
- 构造 `McpServerConfig[]`。
- 为每个 server 设置 `toolNamePrefix`。
- 根据环境变量控制 P1/P2 server 是否启用。

不要把配置散落在 `repl.ts`、`run.ts`、`agent.ts` 多个入口里。

### 2. 拆分本地 MCP Server

当前 `src/mcp/mcp-server.ts` 同时包含文件、shell、web、weather、todos 等工具。Code Review 场景建议拆成更清晰的 server：

```text
src/mcp/workspace-server.ts
src/mcp/code-search-server.ts
src/mcp/static-analysis-server.ts
```

第一阶段可以先复用现有 `mcp-server.ts`，但应在工具描述中弱化无关工具，例如 `get_weather`，避免 Code Review 过程中被模型误选。

### 3. 接入 Git/Repo 能力

优先支持这些读能力：

```text
git__status
git__diff
git__show
git__list_changed_files
git__blame
git__merge_base
```

如果没有成熟 Git MCP，可以先用本地 MCP 包装只读 git 命令。不要开放任意 `git` 写命令。

### 4. 接入静态分析能力

为当前 TypeScript 项目至少提供：

```text
static__typecheck
static__run_script
static__eslint
static__semgrep
```

输出建议统一成结构化 JSON：

```json
{
  "ok": false,
  "command": "npm run typecheck",
  "exitCode": 2,
  "diagnostics": [
    {
      "file": "src/example.ts",
      "line": 12,
      "column": 5,
      "severity": "error",
      "message": "Type mismatch"
    }
  ]
}
```

### 5. 接入 PR 平台

PR MCP 至少需要支持：

```text
pr__get_pull_request
pr__get_diff
pr__list_comments
pr__get_ci_status
pr__create_review_comment
pr__submit_review
```

写评论前应由 Agent 生成 review packet，并由策略层判断是否需要人工确认。

### 6. 接入知识上下文

复用当前项目已有 RAG 思路，把团队规范和历史决策纳入 `docs__query_rules`：

```text
docs__query_rules({ query, scope })
docs__read_doc({ id })
```

Review 输出中必须区分：

- 代码事实：来自 diff、文件、测试、静态分析。
- 团队规范：来自 docs/rag。
- 模型判断：无法被工具直接证明的推理。

### 7. 接入前端验证能力

当 diff 触及 UI、样式、路由、组件交互时启用：

```text
browser__open
browser__screenshot
browser__console_errors
browser__click
visual__compare_snapshot
visual__check_layout
```

验收要求：

- 至少覆盖桌面和移动两个 viewport。
- 截图不能空白。
- 控制台不能有新增 error。
- 文本不能明显溢出或重叠。

### 8. Review 编排顺序

推荐执行链路：

```text
1. pr__get_pull_request / git__diff
2. git__list_changed_files
3. code__search / local__read_file 补上下文
4. docs__query_rules 获取团队规范
5. static__typecheck / static__eslint / static__semgrep
6. browser__screenshot / visual__compare_snapshot，按需执行
7. 生成结构化 findings
8. pr__create_review_comment / lark__send_message，写操作前确认
```

### 9. Review 输出格式

每条 finding 建议统一包含：

```json
{
  "severity": "blocking | warning | nit",
  "category": "correctness | security | performance | maintainability | ux | test",
  "file": "src/example.ts",
  "line": 42,
  "evidence": "工具或代码证据",
  "reason": "为什么这是问题",
  "recommendation": "建议修改方式"
}
```

最终摘要按严重程度排序，blocking findings 在前。

### 10. 验收标准

完成集成后至少验证：

- `Agent.connect()` 能连接所有 enabled MCP Server。
- `agent.listTools()` 或模型 tools 中工具名均带前缀。
- 任意两个 MCP Server 存在同名原始工具时不会覆盖。
- `static__typecheck` 能返回结构化结果。
- `git__diff` 能限定在当前 review 范围内。
- PR 写评论能力默认需要确认，不能静默写入。
- 前端 review 场景能产出截图证据。
- PI-style Harness 能用一个固定 fixture 跑通 review 流程，并生成 artifacts。

## 推荐落地顺序

第一阶段：P0 read-only review

```text
local + git + code + static + pr(read-only)
```

第二阶段：PR 回写闭环

```text
pr(write with confirmation) + lark(optional)
```

第三阶段：前端质量门禁

```text
browser + visual + package/security
```

第四阶段：组织规范增强

```text
docs/rag + task/issue context
```

这个顺序可以先保证评审结论可复现，再逐步增加写操作和组织协作能力。
