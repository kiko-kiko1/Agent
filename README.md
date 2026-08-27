# Agent

## MCP Servers

`Agent.connect()` 默认会启动项目内置的 stdio MCP Server：

```ts
new Agent({
  enableMcpTools: true,
});
```

也可以显式传入多个 MCP Server。Agent 会分别 `listTools()`，再聚合进同一个 `ToolRegistry`，最后转成当前 Ollama/OpenAI 风格的 function calling `tools`。

```ts
const agent = new Agent({
  mcpServers: [
    {
      name: "local",
      command: "npx",
      args: ["tsx", "src/mcp/mcp-server.ts"],
    },
    {
      name: "lark",
      command: "npx",
      args: [
        "-y",
        "@larksuiteoapi/lark-mcp",
        "mcp",
        "-a",
        "<your_app_id>",
        "-s",
        "<your_app_secret>"
      ],
      toolNamePrefix: "lark",
    },
  ],
});
```

飞书 MCP 可以通过环境变量启用，默认工具名前缀是 `lark__`，用于避免和本地工具重名：

```bash
AGENT_ENABLE_LARK_MCP=1 LARK_MCP_APP_ID="<your_app_id>" LARK_MCP_APP_SECRET="<your_app_secret>" npm run repl
```

需要用户身份时，先登录：

```bash
npx -y @larksuiteoapi/lark-mcp login -a "<your_app_id>" -s "<your_app_secret>"
AGENT_ENABLE_LARK_MCP=1 LARK_MCP_APP_ID="<your_app_id>" LARK_MCP_APP_SECRET="<your_app_secret>" LARK_MCP_OAUTH=1 npm run repl
```

`LARK_MCP_OAUTH=1` 会追加 `--oauth --token-mode user_access_token`。

如果 MCP Server 启动命令需要参数，可以设置：

```bash
AGENT_ENABLE_LARK_MCP=1 LARK_MCP_COMMAND="<your-lark-mcp-server-command>" LARK_MCP_ARGS='["arg1","arg2"]' npm run repl
```

官方远程 MCP Server 需要先在飞书 MCP 配置平台创建个人服务，然后把平台生成的服务器 URL 传入：

```bash
AGENT_ENABLE_LARK_MCP=1 LARK_MCP_URL="<server-url-from-feishu-mcp-platform>" npm run repl
```

注意：`lark-cli` 1.0.89 没有暴露 `mcp` 子命令，不能直接用 `lark-cli mcp` 作为启动命令。

远程 MCP Server 可用 `streamable-http` 或 `sse`：

```ts
const agent = new Agent({
  mcpServers: [
    {
      name: "lark-remote",
      transport: "streamable-http",
      url: "https://example.com/mcp",
      headers: {
        Authorization: `Bearer ${process.env.LARK_MCP_TOKEN}`,
      },
      toolNamePrefix: "lark",
    },
  ],
});
```

## LangGraph 风格状态图

项目提供轻量的 `StateGraph` 运行时，用于把 Agent、工具或普通函数编排成显式状态图。

核心能力：

- `START` / `END` 保留节点
- `addNode` 注册节点
- `addEdge` 注册普通边
- `addConditionalEdges` 注册条件路由
- `reducers` 合并节点返回的状态增量
- `compile().invoke(...)` 一次性执行
- `compile().stream(...)` 流式观察节点开始、结束、checkpoint 和结束事件
- `MemoryGraphCheckpointer` 内存 checkpoint

示例：

```ts
import { END, START, StateGraph } from "./src/agent.ts";

interface State {
  input: string;
  messages: string[];
  approved?: boolean;
}

const graph = new StateGraph<State>({
  reducers: {
    messages: (previous, next) => [...previous, ...next],
  },
})
  .addNode("draft", async (state) => ({
    messages: [`draft: ${state.input}`],
  }))
  .addNode("review", async () => ({
    approved: true,
    messages: ["review: approved"],
  }))
  .addEdge(START, "draft")
  .addEdge("draft", "review")
  .addConditionalEdges("review", (state) => (state.approved ? END : "draft"))
  .compile();

const result = await graph.invoke({ input: "hello", messages: [] });
```

## CodeReviewAgent MCP Tools

内置 MCP Server 还包含一组 Code Review 专用能力，详见 `docs/code-review-mcp.md`。

能力覆盖：

- VCS / Diff：`vcs_get_pull_request`、`vcs_list_changed_files`、`vcs_get_diff`、`vcs_get_file`、`vcs_get_blame`、`vcs_get_line_blame`、`vcs_get_commit_history`
- Review 输出草稿：`vcs_post_inline_comment`、`vcs_post_summary_comment`、`vcs_create_check`
- 代码上下文：`code_search`、`code_grep`、`code_get_project_structure`、`code_find_references`、`code_find_definition`、`code_get_related_files`
- 规则/团队配置：`rules_get_repo_config`、`rules_get_team_profile`、`rules_resolve_effective_rules`、`rules_get_rule_detail`
- 静态验证：`analysis_run_lint`、`analysis_run_typecheck`、`analysis_run_tests`、`analysis_run_security_scan`、`analysis_parse_ci_logs`
- 任务/反馈/指标：`review_create_job`、`review_update_job_status`、`review_store_findings`、`review_record_feedback`、`review_get_history`、`metrics_get_rule_stats`、`metrics_get_false_positive_rate`、`metrics_get_quality_trend`

最小配置示例在 `examples/code-review.config.json`。复制到 `.agent/code-review/config.json` 后，`rules_*` 工具会优先使用该配置；没有配置时使用内置默认规则。

## Code Review Skill

新增技能文件：`src/skills/code-review/SKILL.md`。当用户要求 review MR/PR、对照设计文档审查 diff、生成 review comments 时，Skill Router 会优先加载该技能。

该 Skill 规定了标准流程：

1. 创建 review job
2. 获取 MR/PR 或本地 diff 上下文
3. 读取设计文档并提取验收标准
4. 加载团队规则
5. 搜索代码上下文、查定义/引用/相关文件
6. 使用 blame 过滤历史问题
7. 运行 lint/typecheck/test/security scan
8. 生成并存储结构化 findings
9. 写入评论草稿和 check 草稿
10. 输出 review 结论与限制

当前如果没有真实 GitLab/GitHub MCP，评论只会写入本地 outbox，不会自动发布到远程 MR。
