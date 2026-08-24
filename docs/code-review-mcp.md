# CodeReviewAgent MCP 能力

内置 stdio MCP Server 现在补充了一组 Code Review 专用工具。默认 `Agent.connect()` 会启动 `src/mcp/mcp-server.ts`，因此这些工具会自动进入 `ToolRegistry`。

## 工具分组

### VCS / Diff

- `vcs_get_pull_request`：获取本地 git 仓库的 PR/MR 审查上下文，支持附带 `pr_id`、`pr_url` 元数据。
- `vcs_list_changed_files`：列出 base/head 或当前工作区的变更文件。
- `vcs_get_diff`：获取全量或单文件 diff。
- `vcs_get_file`：读取某个 ref 下的仓库文件；不传 ref 时读取工作区文件。
- `vcs_get_blame`：获取文件 blame 归属信息，用于判断问题是否历史已有。
- `vcs_get_line_blame`：获取单行 blame，适合 inline finding 归因。
- `vcs_get_commit_history`：获取文件/仓库提交历史摘要。
- `vcs_post_inline_comment`：把行内评论写入本地 outbox 草稿。
- `vcs_post_summary_comment`：把总结评论写入本地 outbox 草稿。
- `vcs_create_check`：把 CI/Review Check 写入本地 outbox 草稿。

> 当前版本不直接调用 GitHub/GitLab API，评论和 Check 会写入 `.agent/code-review/outbox/*.jsonl`，便于后续接真实平台 adapter。

### Code Context

- `code_search`：文本/正则搜索代码，返回文件、行号和上下文。
- `code_grep`：正则 grep 别名。
- `code_get_project_structure`：获取目录结构摘要。
- `code_find_references`：按词边界查找 symbol 引用。
- `code_find_definition`：按常见定义模式查找 symbol 定义。
- `code_get_related_files`：根据变更文件推断同名测试、同目录出口文件和项目配置。

这些工具是 lightweight 实现，不依赖 LSP；后续可以替换为 tsserver/gopls/pyright 等语言服务后端。

### Rules / Team Profile

- `rules_get_repo_config`：读取 `.agent/code-review/config.json`、`.codereview/config.json` 或 `codereview.config.json`。
- `rules_get_team_profile`：读取团队级配置。
- `rules_resolve_effective_rules`：解析最终生效规则，支持按 `language` / `category` 过滤。
- `rules_get_rule_detail`：读取单条规则详情。

如果没有配置文件，会自动提供默认规则：只评论本次变更、评论要解释风险、禁止 secret 泄露、TypeScript 类型检查、行为变化需要测试。

### Analysis

- `analysis_run_lint`：运行 lint；只使用 package.json 中的 lint 脚本。
- `analysis_run_typecheck`：运行类型检查；没有 typecheck 脚本但存在 `tsconfig.json` 时会尝试 `npx tsc --noEmit`。
- `analysis_run_tests`：运行 test；只使用 package.json 中的 test 脚本。
- `analysis_run_security_scan`：运行安全扫描；默认尝试 `npm audit --json`。
- `analysis_parse_ci_logs`：解析 CI 日志中的错误/失败片段。

这些工具会执行命令，Agent 的 permission 层已把 `analysis_run_*` 识别为 `exec` 风险级别。MCP 不接受模型传入任意 shell 命令，命令来源限制为工具内部白名单和 package.json 中的固定脚本名。

### Review Store / Feedback / Metrics

- `review_create_job`：创建 review job，写入 `.agent/code-review/jobs.jsonl`。
- `review_update_job_status`：记录 job 状态流转。
- `review_store_findings`：存储结构化 findings。
- `review_record_feedback`：记录 useful / false_positive / fixed 等反馈。
- `review_get_history`：读取 jobs、findings、feedback、comments、checks 历史。
- `metrics_get_rule_stats`：按规则聚合命中数和误报数。
- `metrics_get_false_positive_rate`：统计整体或单条规则误报率。
- `metrics_get_quality_trend`：按日期聚合 P0/P1/P2/P3 趋势。

## 推荐最小 Review 流程

1. `review_create_job`
2. `vcs_get_pull_request`
3. `vcs_get_diff` / `vcs_get_blame`
4. `code_get_related_files` / `code_search` / `code_find_references`
5. `rules_resolve_effective_rules`
6. 可选：`analysis_run_typecheck` / `analysis_run_tests`
7. LLM 生成结构化 findings
8. `review_store_findings`
9. `vcs_post_inline_comment` / `vcs_post_summary_comment`
10. `vcs_create_check`

## 配置示例

可以复制 `examples/code-review.config.json` 到仓库内：

```bash
mkdir -p .agent/code-review
cp examples/code-review.config.json .agent/code-review/config.json
```

配置优先级：

1. `.agent/code-review/config.json`
2. `.codereview/config.json`
3. `codereview.config.json`
4. 内置默认配置
