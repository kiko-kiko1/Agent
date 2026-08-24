import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";

const execFileAsync = promisify(execFile);

const DEFAULT_STORE_DIR = ".agent/code-review";
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const MAX_COMMAND_TIMEOUT_MS = 120_000;
const MAX_TEXT_CHARS = 60_000;

const SeveritySchema = z.enum(["P0", "P1", "P2", "P3"]);
const FindingStatusSchema = z.enum([
  "open",
  "fixed",
  "ignored",
  "false_positive",
]);
const FeedbackTypeSchema = z.enum([
  "useful",
  "false_positive",
  "not_important",
  "fixed",
  "unclear",
  "rule_not_applicable",
]);

interface ReviewJobRecord {
  id: string;
  repoPath: string;
  repoId?: string;
  prId?: string;
  baseRef?: string;
  headRef?: string;
  status: string;
  triggeredBy?: string;
  createdAt: string;
  updatedAt: string;
  metadata?: Record<string, unknown>;
}

interface ReviewFindingRecord {
  id: string;
  jobId: string;
  repoId?: string;
  prId?: string;
  filePath: string;
  lineStart?: number;
  lineEnd?: number;
  severity: string;
  category?: string;
  ruleId?: string;
  title: string;
  message: string;
  suggestion?: string;
  confidence?: number;
  status: string;
  createdAt: string;
}

interface ReviewFeedbackRecord {
  id: string;
  findingId: string;
  feedbackType: string;
  userId?: string;
  comment?: string;
  createdAt: string;
}

interface CodeReviewConfig {
  repo?: {
    id?: string;
    platform?: string;
    owner?: string;
    name?: string;
    defaultBranch?: string;
    teamId?: string;
    enabled?: boolean;
    ruleSetIds?: string[];
    reviewPolicy?: Record<string, unknown>;
  };
  teams?: Record<string, unknown>;
  rulesets?: Record<string, { rules?: string[]; extends?: string[] }>;
  rules?: Record<string, unknown>;
  ignore?: string[];
  promptTemplates?: Record<string, string>;
}

type CommandResult = {
  command: string;
  cwd: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
};

type McpTextResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
};

export function registerCodeReviewTools(server: McpServer): void {
  registerVcsTools(server);
  registerCodeContextTools(server);
  registerRulesTools(server);
  registerAnalysisTools(server);
  registerReviewStoreTools(server);
  registerMetricsTools(server);
}

function registerVcsTools(server: McpServer): void {
  server.tool(
    "vcs_get_pull_request",
    "获取本地仓库的 PR/MR 审查上下文。当前实现以 git 工作区为事实来源，可传 prUrl/prId 作为元数据。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      pr_id: z
        .string()
        .optional()
        .describe("PR/MR ID，可选；本地模式只作为元数据返回。"),
      pr_url: z
        .string()
        .optional()
        .describe("PR/MR URL，可选；本地模式只作为元数据返回。"),
      base_ref: z
        .string()
        .optional()
        .describe("目标分支或 base ref，默认尝试 origin/main、main、master。"),
      head_ref: z
        .string()
        .optional()
        .describe("源分支或 head ref，默认 HEAD。"),
    },
    async ({ repo_path, pr_id, pr_url, base_ref, head_ref }) => {
      try {
        const repoPath = resolveRepoPath(repo_path);
        const [root, branch, headSha, status, remotes] = await Promise.all([
          git(repoPath, ["rev-parse", "--show-toplevel"]),
          git(repoPath, ["branch", "--show-current"]).catch(() => ""),
          git(repoPath, ["rev-parse", String(head_ref ?? "HEAD")]),
          git(repoPath, ["status", "--short", "--untracked-files=all"]),
          git(repoPath, ["remote", "-v"]).catch(() => ""),
        ]);
        const resolvedBase = base_ref ?? (await detectBaseRef(repoPath));
        const baseSha = resolvedBase
          ? await git(repoPath, ["rev-parse", resolvedBase]).catch(
              () => undefined,
            )
          : undefined;
        const changedFiles = await listChangedFiles(
          repoPath,
          resolvedBase,
          head_ref,
        );

        return jsonResult({
          mode: "local-git",
          repoPath: root.trim(),
          repoId: await inferRepoId(repoPath),
          prId: pr_id,
          prUrl: pr_url,
          baseRef: resolvedBase,
          headRef: head_ref ?? "HEAD",
          baseSha: baseSha?.trim(),
          headSha: headSha.trim(),
          currentBranch: branch.trim(),
          changedFiles,
          hasUncommittedChanges: status.trim().length > 0,
          statusShort: status.trim(),
          remotes: parseRemotes(remotes),
        });
      } catch (error) {
        return errorResult(error, "获取 PR/MR 上下文失败");
      }
    },
  );

  server.tool(
    "vcs_list_changed_files",
    "列出 base/head 之间或当前工作区的变更文件，返回结构化文件列表。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      base_ref: z
        .string()
        .optional()
        .describe("base ref。未提供时尝试 origin/main、main、master。"),
      head_ref: z.string().optional().describe("head ref，默认 HEAD。"),
      include_untracked: z
        .boolean()
        .optional()
        .describe("是否包含未跟踪文件，默认 true。"),
    },
    async ({ repo_path, base_ref, head_ref, include_untracked }) => {
      try {
        const repoPath = resolveRepoPath(repo_path);
        const resolvedBase = base_ref ?? (await detectBaseRef(repoPath));
        const files = await listChangedFiles(
          repoPath,
          resolvedBase,
          head_ref,
          include_untracked ?? true,
        );
        return jsonResult({
          repoPath,
          baseRef: resolvedBase,
          headRef: head_ref ?? "HEAD",
          files,
        });
      } catch (error) {
        return errorResult(error, "列出变更文件失败");
      }
    },
  );

  server.tool(
    "vcs_get_diff",
    "获取仓库 diff。支持全量 diff 或单文件 diff，默认自动选择 base ref 到 HEAD。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      base_ref: z
        .string()
        .optional()
        .describe("base ref。未提供时尝试 origin/main、main、master。"),
      head_ref: z
        .string()
        .optional()
        .describe("head ref，默认 HEAD；若获取工作区 diff 可省略。"),
      file_path: z.string().optional().describe("只获取某个文件的 diff。"),
      max_chars: z
        .number()
        .int()
        .positive()
        .max(200000)
        .optional()
        .describe("最大返回字符数，默认 60000。"),
    },
    async ({ repo_path, base_ref, head_ref, file_path, max_chars }) => {
      try {
        const repoPath = resolveRepoPath(repo_path);
        const resolvedBase = base_ref ?? (await detectBaseRef(repoPath));
        const args = buildDiffArgs(resolvedBase, head_ref, file_path);
        const diff = await git(repoPath, args);
        const truncated = truncate(diff, max_chars ?? MAX_TEXT_CHARS);
        return jsonResult({
          repoPath,
          baseRef: resolvedBase,
          headRef: head_ref ?? "HEAD",
          filePath: file_path,
          diff: truncated.text,
          truncated: truncated.truncated,
        });
      } catch (error) {
        return errorResult(error, "获取 diff 失败");
      }
    },
  );

  server.tool(
    "vcs_get_file",
    "读取仓库中某个 ref 下的文件内容；未传 ref 时读取工作区文件。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      file_path: z.string().describe("仓库内文件路径。"),
      ref: z
        .string()
        .optional()
        .describe("Git ref，例如 HEAD、main、commit sha。未提供则读取工作区。"),
      max_chars: z
        .number()
        .int()
        .positive()
        .max(200000)
        .optional()
        .describe("最大返回字符数，默认 60000。"),
    },
    async ({ repo_path, file_path, ref, max_chars }) => {
      try {
        const repoPath = resolveRepoPath(repo_path);
        assertRelativePath(file_path);
        const content = ref
          ? await git(repoPath, ["show", `${ref}:${file_path}`])
          : await readFile(path.resolve(repoPath, file_path), "utf-8");
        const truncated = truncate(content, max_chars ?? MAX_TEXT_CHARS);
        return jsonResult({
          repoPath,
          filePath: file_path,
          ref: ref ?? "working-tree",
          content: truncated.text,
          truncated: truncated.truncated,
        });
      } catch (error) {
        return errorResult(error, "读取仓库文件失败");
      }
    },
  );

  server.tool(
    "vcs_get_blame",
    "获取文件的 git blame 归属信息，用于区分历史已有代码和本次变更相关代码。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      file_path: z.string().describe("仓库内文件路径。"),
      ref: z.string().optional().describe("Git ref，默认 HEAD。"),
      start_line: z.number().int().positive().optional().describe("起始行号。"),
      end_line: z.number().int().positive().optional().describe("结束行号。"),
      max_lines: z
        .number()
        .int()
        .positive()
        .max(5000)
        .optional()
        .describe("最多返回 blame 行数，默认 500。"),
    },
    async ({ repo_path, file_path, ref, start_line, end_line, max_lines }) => {
      try {
        const repoPath = resolveRepoPath(repo_path);
        assertRelativePath(file_path);
        const args = ["blame", "--line-porcelain"];
        if (start_line) {
          args.push("-L", `${start_line},${end_line ?? start_line}`);
        }
        args.push(ref ?? "HEAD", "--", file_path);
        const output = await git(repoPath, args);
        const entries = parseBlamePorcelain(output).slice(0, max_lines ?? 500);
        return jsonResult({
          repoPath,
          filePath: file_path,
          ref: ref ?? "HEAD",
          startLine: start_line,
          endLine: end_line,
          entries,
          truncated: entries.length >= (max_lines ?? 500),
        });
      } catch (error) {
        return errorResult(error, "获取 git blame 失败");
      }
    },
  );

  server.tool(
    "vcs_get_line_blame",
    "获取文件某一行的 git blame 归属信息。适合判断单条 Review 评论是否针对历史代码。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      file_path: z.string().describe("仓库内文件路径。"),
      line: z.number().int().positive().describe("行号。"),
      ref: z.string().optional().describe("Git ref，默认 HEAD。"),
    },
    async ({ repo_path, file_path, line, ref }) => {
      try {
        const repoPath = resolveRepoPath(repo_path);
        assertRelativePath(file_path);
        const output = await git(repoPath, [
          "blame",
          "--line-porcelain",
          "-L",
          `${line},${line}`,
          ref ?? "HEAD",
          "--",
          file_path,
        ]);
        const entry = parseBlamePorcelain(output)[0];
        return jsonResult({
          repoPath,
          filePath: file_path,
          ref: ref ?? "HEAD",
          line,
          blame: entry,
        });
      } catch (error) {
        return errorResult(error, "获取单行 git blame 失败");
      }
    },
  );

  server.tool(
    "vcs_get_commit_history",
    "获取某个文件或整个仓库的提交历史摘要，用于判断热点文件、频繁变更区域和历史背景。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      file_path: z
        .string()
        .optional()
        .describe("仓库内文件路径；不传则返回仓库历史。"),
      max_count: z
        .number()
        .int()
        .positive()
        .max(200)
        .optional()
        .describe("最多返回提交数，默认 30。"),
      since: z
        .string()
        .optional()
        .describe("git log --since 参数，例如 '30 days ago'。"),
    },
    async ({ repo_path, file_path, max_count, since }) => {
      try {
        const repoPath = resolveRepoPath(repo_path);
        if (file_path) assertRelativePath(file_path);
        const args = [
          "log",
          `--max-count=${max_count ?? 30}`,
          "--date=iso",
          "--pretty=format:%H%x1f%an%x1f%ae%x1f%ad%x1f%s%x1e",
        ];
        if (since) args.push(`--since=${since}`);
        if (file_path) args.push("--", file_path);
        const output = await git(repoPath, args);
        return jsonResult({
          repoPath,
          filePath: file_path,
          commits: parseCommitLog(output),
        });
      } catch (error) {
        return errorResult(error, "获取提交历史失败");
      }
    },
  );

  server.tool(
    "vcs_post_inline_comment",
    "写入一条行内 Review 评论草稿到本地 .agent/code-review/outbox。当前实现不直接调用外部平台，便于人工确认后发布。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      pr_id: z.string().optional().describe("PR/MR ID。"),
      file_path: z.string().describe("评论对应文件路径。"),
      line: z.number().int().positive().describe("评论对应行号。"),
      message: z.string().min(1).describe("评论内容。"),
      severity: SeveritySchema.optional().describe("严重级别 P0/P1/P2/P3。"),
      finding_id: z.string().optional().describe("关联 finding id。"),
    },
    async (args) => {
      try {
        const repoPath = resolveRepoPath(args.repo_path);
        const record = {
          id: randomUUID(),
          type: "inline_comment",
          createdAt: new Date().toISOString(),
          prId: args.pr_id,
          filePath: args.file_path,
          line: args.line,
          message: args.message,
          severity: args.severity,
          findingId: args.finding_id,
        };
        const outboxPath = await appendJsonl(
          repoPath,
          "outbox/comments.jsonl",
          record,
        );
        return jsonResult({ ...record, outboxPath });
      } catch (error) {
        return errorResult(error, "写入行内评论草稿失败");
      }
    },
  );

  server.tool(
    "vcs_post_summary_comment",
    "写入 PR/MR 总结 Review 评论草稿到本地 .agent/code-review/outbox。当前实现不直接调用外部平台。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      pr_id: z.string().optional().describe("PR/MR ID。"),
      message: z.string().min(1).describe("总结评论内容。"),
      status: z
        .enum(["passed", "failed", "warning", "neutral"])
        .optional()
        .describe("总结状态。"),
    },
    async (args) => {
      try {
        const repoPath = resolveRepoPath(args.repo_path);
        const record = {
          id: randomUUID(),
          type: "summary_comment",
          createdAt: new Date().toISOString(),
          prId: args.pr_id,
          message: args.message,
          status: args.status ?? "neutral",
        };
        const outboxPath = await appendJsonl(
          repoPath,
          "outbox/comments.jsonl",
          record,
        );
        return jsonResult({ ...record, outboxPath });
      } catch (error) {
        return errorResult(error, "写入总结评论草稿失败");
      }
    },
  );

  server.tool(
    "vcs_create_check",
    "写入一次 Review Check 结果到本地 .agent/code-review/outbox/checks.jsonl。用于模拟或暂存 CI Check。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      pr_id: z.string().optional().describe("PR/MR ID。"),
      name: z
        .string()
        .optional()
        .describe("Check 名称，默认 Code Review Agent。"),
      status: z
        .enum(["success", "failure", "neutral", "cancelled"])
        .describe("Check 状态。"),
      summary: z.string().describe("Check 摘要。"),
      details: z.string().optional().describe("Check 详情。"),
    },
    async (args) => {
      try {
        const repoPath = resolveRepoPath(args.repo_path);
        const record = {
          id: randomUUID(),
          type: "check",
          createdAt: new Date().toISOString(),
          prId: args.pr_id,
          name: args.name ?? "Code Review Agent",
          status: args.status,
          summary: args.summary,
          details: args.details,
        };
        const outboxPath = await appendJsonl(
          repoPath,
          "outbox/checks.jsonl",
          record,
        );
        return jsonResult({ ...record, outboxPath });
      } catch (error) {
        return errorResult(error, "写入 Check 结果失败");
      }
    },
  );
}

function registerCodeContextTools(server: McpServer): void {
  server.tool(
    "code_search",
    "在仓库中搜索文本或正则，返回匹配文件、行号和上下文片段。用于理解 diff 周边上下文和同类实现。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      query: z.string().min(1).describe("搜索关键词或正则。"),
      regex: z.boolean().optional().describe("是否按正则搜索，默认 false。"),
      file_glob: z
        .string()
        .optional()
        .describe("简单文件后缀过滤，例如 .ts、.tsx、*.ts。"),
      max_results: z
        .number()
        .int()
        .positive()
        .max(200)
        .optional()
        .describe("最多返回结果数，默认 50。"),
      context_lines: z
        .number()
        .int()
        .min(0)
        .max(10)
        .optional()
        .describe("每条匹配返回的上下文行数，默认 2。"),
    },
    async ({
      repo_path,
      query,
      regex,
      file_glob,
      max_results,
      context_lines,
    }) => {
      try {
        const repoPath = resolveRepoPath(repo_path);
        const files = await walkRepoFiles(repoPath, { fileGlob: file_glob });
        const matcher = buildMatcher(query, regex ?? false);
        const results = await searchInFiles(
          repoPath,
          files,
          matcher,
          max_results ?? 50,
          context_lines ?? 2,
        );
        return jsonResult({
          repoPath,
          query,
          regex: regex ?? false,
          fileGlob: file_glob,
          results,
        });
      } catch (error) {
        return errorResult(error, "代码搜索失败");
      }
    },
  );

  server.tool(
    "code_grep",
    "按正则在仓库中 grep。是 code_search 的正则优先别名。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      pattern: z.string().min(1).describe("正则表达式。"),
      file_glob: z
        .string()
        .optional()
        .describe("简单文件后缀过滤，例如 .ts、.tsx、*.ts。"),
      max_results: z
        .number()
        .int()
        .positive()
        .max(200)
        .optional()
        .describe("最多返回结果数，默认 50。"),
      context_lines: z
        .number()
        .int()
        .min(0)
        .max(10)
        .optional()
        .describe("上下文行数，默认 2。"),
    },
    async ({ repo_path, pattern, file_glob, max_results, context_lines }) => {
      try {
        const repoPath = resolveRepoPath(repo_path);
        const files = await walkRepoFiles(repoPath, { fileGlob: file_glob });
        const results = await searchInFiles(
          repoPath,
          files,
          buildMatcher(pattern, true),
          max_results ?? 50,
          context_lines ?? 2,
        );
        return jsonResult({ repoPath, pattern, fileGlob: file_glob, results });
      } catch (error) {
        return errorResult(error, "代码 grep 失败");
      }
    },
  );

  server.tool(
    "code_get_project_structure",
    "获取仓库目录结构摘要，默认忽略 node_modules、.git、dist、.agent 等目录。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      max_depth: z
        .number()
        .int()
        .positive()
        .max(8)
        .optional()
        .describe("最大深度，默认 3。"),
      max_entries: z
        .number()
        .int()
        .positive()
        .max(1000)
        .optional()
        .describe("最多返回条目，默认 200。"),
    },
    async ({ repo_path, max_depth, max_entries }) => {
      try {
        const repoPath = resolveRepoPath(repo_path);
        const entries = await buildProjectStructure(
          repoPath,
          max_depth ?? 3,
          max_entries ?? 200,
        );
        return jsonResult({ repoPath, entries });
      } catch (error) {
        return errorResult(error, "获取项目结构失败");
      }
    },
  );

  server.tool(
    "code_find_references",
    "查找 symbol 在仓库中的引用位置。当前为词边界文本搜索，适合 TypeScript/JS/Go/Java/Python 等轻量上下文检索。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      symbol: z.string().min(1).describe("函数、变量、类名或其他标识符。"),
      file_glob: z
        .string()
        .optional()
        .describe("简单文件后缀过滤，例如 .ts、.tsx、*.go。"),
      max_results: z
        .number()
        .int()
        .positive()
        .max(200)
        .optional()
        .describe("最多返回结果数，默认 80。"),
    },
    async ({ repo_path, symbol, file_glob, max_results }) => {
      try {
        const repoPath = resolveRepoPath(repo_path);
        const files = await walkRepoFiles(repoPath, { fileGlob: file_glob });
        const pattern = new RegExp(`\\b${escapeRegExp(symbol)}\\b`);
        const results = await searchInFiles(
          repoPath,
          files,
          (line) => pattern.test(line),
          max_results ?? 80,
          1,
        );
        return jsonResult({
          repoPath,
          symbol,
          fileGlob: file_glob,
          references: results,
        });
      } catch (error) {
        return errorResult(error, "查找引用失败");
      }
    },
  );

  server.tool(
    "code_find_definition",
    "按常见语言定义模式查找 symbol 定义位置。当前为轻量正则实现，不依赖 LSP。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      symbol: z.string().min(1).describe("函数、变量、类名或其他标识符。"),
      file_glob: z
        .string()
        .optional()
        .describe("简单文件后缀过滤，例如 .ts、.tsx、*.go。"),
      max_results: z
        .number()
        .int()
        .positive()
        .max(100)
        .optional()
        .describe("最多返回结果数，默认 30。"),
    },
    async ({ repo_path, symbol, file_glob, max_results }) => {
      try {
        const repoPath = resolveRepoPath(repo_path);
        const files = await walkRepoFiles(repoPath, { fileGlob: file_glob });
        const definitionMatcher = buildDefinitionMatcher(symbol);
        const results = await searchInFiles(
          repoPath,
          files,
          definitionMatcher,
          max_results ?? 30,
          3,
        );
        return jsonResult({
          repoPath,
          symbol,
          fileGlob: file_glob,
          definitions: results,
        });
      } catch (error) {
        return errorResult(error, "查找定义失败");
      }
    },
  );

  server.tool(
    "code_get_related_files",
    "根据变更文件推断相关上下文文件，例如同名测试、同目录配置、package/tsconfig 等。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      changed_files: z
        .array(z.string())
        .optional()
        .describe("变更文件列表；未提供时自动从 git diff 获取。"),
      base_ref: z.string().optional().describe("base ref，未提供时自动检测。"),
      head_ref: z.string().optional().describe("head ref，默认 HEAD。"),
      max_files: z
        .number()
        .int()
        .positive()
        .max(100)
        .optional()
        .describe("最多返回文件数，默认 30。"),
    },
    async ({ repo_path, changed_files, base_ref, head_ref, max_files }) => {
      try {
        const repoPath = resolveRepoPath(repo_path);
        const resolvedBase = base_ref ?? (await detectBaseRef(repoPath));
        const changed =
          changed_files ??
          (await listChangedFiles(repoPath, resolvedBase, head_ref, true)).map(
            (file) => file.path,
          );
        const related = await inferRelatedFiles(
          repoPath,
          changed,
          max_files ?? 30,
        );
        return jsonResult({
          repoPath,
          changedFiles: changed,
          relatedFiles: related,
        });
      } catch (error) {
        return errorResult(error, "推断相关文件失败");
      }
    },
  );
}

function registerRulesTools(server: McpServer): void {
  server.tool(
    "rules_get_repo_config",
    "读取 CodeReviewAgent 仓库配置。默认从 .agent/code-review/config.json 读取；不存在时根据 git 信息生成默认配置。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
    },
    async ({ repo_path }) => {
      try {
        const repoPath = resolveRepoPath(repo_path);
        const config = await loadConfig(repoPath);
        return jsonResult({
          repoPath,
          repo: config.repo ?? (await defaultRepoConfig(repoPath)),
        });
      } catch (error) {
        return errorResult(error, "读取仓库配置失败");
      }
    },
  );

  server.tool(
    "rules_get_team_profile",
    "读取团队画像与团队级 Review 配置。默认从 .agent/code-review/config.json 的 teams 字段读取。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      team_id: z
        .string()
        .optional()
        .describe("团队 ID；未提供时使用 repo.teamId。"),
    },
    async ({ repo_path, team_id }) => {
      try {
        const repoPath = resolveRepoPath(repo_path);
        const config = await loadConfig(repoPath);
        const teamId = team_id ?? config.repo?.teamId ?? "default";
        const profile = config.teams?.[teamId] ?? defaultTeamProfile(teamId);
        return jsonResult({ repoPath, teamId, profile });
      } catch (error) {
        return errorResult(error, "读取团队配置失败");
      }
    },
  );

  server.tool(
    "rules_resolve_effective_rules",
    "解析组织/团队/仓库最终生效规则。支持按 language/category 过滤。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      team_id: z.string().optional().describe("团队 ID。"),
      language: z
        .string()
        .optional()
        .describe("语言过滤，例如 typescript、go、python。"),
      category: z
        .string()
        .optional()
        .describe("分类过滤，例如 security、correctness、performance。"),
    },
    async ({ repo_path, team_id, language, category }) => {
      try {
        const repoPath = resolveRepoPath(repo_path);
        const config = await loadConfig(repoPath);
        const rules = resolveEffectiveRules(
          config,
          team_id,
          language,
          category,
        );
        return jsonResult({
          repoPath,
          teamId: team_id ?? config.repo?.teamId ?? "default",
          language,
          category,
          rules,
        });
      } catch (error) {
        return errorResult(error, "解析生效规则失败");
      }
    },
  );

  server.tool(
    "rules_get_rule_detail",
    "读取单条 Review 规则详情。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      rule_id: z.string().describe("规则 ID。"),
    },
    async ({ repo_path, rule_id }) => {
      try {
        const repoPath = resolveRepoPath(repo_path);
        const config = await loadConfig(repoPath);
        const rule = (config.rules ?? defaultRules())[rule_id];
        if (!rule) throw new Error(`规则不存在：${rule_id}`);
        return jsonResult({ repoPath, ruleId: rule_id, rule });
      } catch (error) {
        return errorResult(error, "读取规则详情失败");
      }
    },
  );
}

function registerAnalysisTools(server: McpServer): void {
  const commandToolSchema = {
    repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
    timeout_ms: z
      .number()
      .int()
      .positive()
      .max(MAX_COMMAND_TIMEOUT_MS)
      .optional()
      .describe("超时时间，默认 30000ms，最大 120000ms。"),
  };

  server.tool(
    "analysis_run_lint",
    "运行 lint 检查。优先使用 package.json 中的 lint 脚本。",
    commandToolSchema,
    async ({ repo_path, timeout_ms }) =>
      runAnalysisCommand(repo_path, ["lint"], timeout_ms),
  );

  server.tool(
    "analysis_run_typecheck",
    "运行类型检查。优先使用 typecheck 脚本，其次使用 npx tsc --noEmit。",
    commandToolSchema,
    async ({ repo_path, timeout_ms }) =>
      runAnalysisCommand(repo_path, ["typecheck", "tsc --noEmit"], timeout_ms),
  );

  server.tool(
    "analysis_run_tests",
    "运行测试。优先使用 package.json 中的 test 脚本。",
    {
      ...commandToolSchema,
      test_pattern: z
        .string()
        .optional()
        .describe("测试过滤关键词；当前仅记录到结果中，不拼接 shell 命令。"),
    },
    async ({ repo_path, timeout_ms, test_pattern }) => {
      const result = await runAnalysisCommand(repo_path, ["test"], timeout_ms);
      const parsed = JSON.parse(result.content[0].text) as Record<
        string,
        unknown
      >;
      return jsonResult({ ...parsed, testPattern: test_pattern });
    },
  );

  server.tool(
    "analysis_run_security_scan",
    "运行轻量安全扫描。默认执行 npm audit --json（如果存在 package.json）。",
    commandToolSchema,
    async ({ repo_path, timeout_ms }) =>
      runAnalysisCommand(repo_path, ["npm audit --json"], timeout_ms),
  );

  server.tool(
    "analysis_parse_ci_logs",
    "解析 CI 日志文本，提取失败摘要、疑似错误行和测试失败片段。",
    {
      log_text: z.string().min(1).describe("CI 日志文本。"),
      max_findings: z
        .number()
        .int()
        .positive()
        .max(50)
        .optional()
        .describe("最多返回错误片段数量，默认 20。"),
    },
    async ({ log_text, max_findings }) => {
      const lines = log_text.split(/\r?\n/);
      const patterns = [
        /\berror\b/i,
        /\bfailed\b/i,
        /exception/i,
        /traceback/i,
        /cannot find/i,
        /not found/i,
      ];
      const findings = lines
        .map((line, index) => ({ lineNumber: index + 1, text: line }))
        .filter((line) => patterns.some((pattern) => pattern.test(line.text)))
        .slice(0, max_findings ?? 20);
      return jsonResult({ totalLines: lines.length, findings });
    },
  );
}

function registerReviewStoreTools(server: McpServer): void {
  server.tool(
    "review_create_job",
    "创建 Code Review 任务记录，写入 .agent/code-review/jobs.jsonl。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      repo_id: z.string().optional().describe("仓库 ID。"),
      pr_id: z.string().optional().describe("PR/MR ID。"),
      base_ref: z.string().optional().describe("base ref。"),
      head_ref: z.string().optional().describe("head ref。"),
      triggered_by: z
        .string()
        .optional()
        .describe("触发来源，例如 manual、webhook、ci。"),
      metadata: z
        .record(z.string(), z.unknown())
        .optional()
        .describe("附加元数据。"),
    },
    async (args) => {
      try {
        const repoPath = resolveRepoPath(args.repo_path);
        const now = new Date().toISOString();
        const record: ReviewJobRecord = {
          id: randomUUID(),
          repoPath,
          repoId: args.repo_id,
          prId: args.pr_id,
          baseRef: args.base_ref,
          headRef: args.head_ref,
          triggeredBy: args.triggered_by ?? "manual",
          status: "pending",
          createdAt: now,
          updatedAt: now,
          metadata: args.metadata,
        };
        const storePath = await appendJsonl(repoPath, "jobs.jsonl", record);
        return jsonResult({ job: record, storePath });
      } catch (error) {
        return errorResult(error, "创建 Review 任务失败");
      }
    },
  );

  server.tool(
    "review_update_job_status",
    "更新 Review 任务状态。追加状态事件，并返回最新状态事件路径。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      job_id: z.string().describe("任务 ID。"),
      status: z
        .enum([
          "pending",
          "fetching_context",
          "running_static_checks",
          "running_llm_review",
          "publishing_comments",
          "completed",
          "failed",
          "cancelled",
        ])
        .describe("任务状态。"),
      message: z.string().optional().describe("状态说明或失败原因。"),
    },
    async (args) => {
      try {
        const repoPath = resolveRepoPath(args.repo_path);
        const record = {
          id: randomUUID(),
          jobId: args.job_id,
          status: args.status,
          message: args.message,
          createdAt: new Date().toISOString(),
        };
        const storePath = await appendJsonl(
          repoPath,
          "job-events.jsonl",
          record,
        );
        return jsonResult({ event: record, storePath });
      } catch (error) {
        return errorResult(error, "更新 Review 任务状态失败");
      }
    },
  );

  server.tool(
    "review_store_findings",
    "存储结构化 Review findings 到 .agent/code-review/findings.jsonl。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      job_id: z.string().describe("Review 任务 ID。"),
      findings: z
        .array(
          z.object({
            id: z.string().optional(),
            repo_id: z.string().optional(),
            pr_id: z.string().optional(),
            file_path: z.string().min(1),
            line_start: z.number().int().positive().optional(),
            line_end: z.number().int().positive().optional(),
            severity: SeveritySchema,
            category: z.string().optional(),
            rule_id: z.string().optional(),
            title: z.string().min(1),
            message: z.string().min(1),
            suggestion: z.string().optional(),
            confidence: z.number().min(0).max(1).optional(),
            status: FindingStatusSchema.optional(),
          }),
        )
        .describe("结构化问题列表。"),
    },
    async ({ repo_path, job_id, findings }) => {
      try {
        const repoPath = resolveRepoPath(repo_path);
        const now = new Date().toISOString();
        const records: ReviewFindingRecord[] = findings.map((finding) => ({
          id: finding.id ?? randomUUID(),
          jobId: job_id,
          repoId: finding.repo_id,
          prId: finding.pr_id,
          filePath: finding.file_path,
          lineStart: finding.line_start,
          lineEnd: finding.line_end,
          severity: finding.severity,
          category: finding.category,
          ruleId: finding.rule_id,
          title: finding.title,
          message: finding.message,
          suggestion: finding.suggestion,
          confidence: finding.confidence,
          status: finding.status ?? "open",
          createdAt: now,
        }));
        const storePath = await appendJsonl(
          repoPath,
          "findings.jsonl",
          records,
        );
        return jsonResult({
          count: records.length,
          findings: records,
          storePath,
        });
      } catch (error) {
        return errorResult(error, "存储 Review findings 失败");
      }
    },
  );

  server.tool(
    "review_record_feedback",
    "记录开发者对 Review finding 的反馈，用于误报学习和规则优化。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      finding_id: z.string().describe("finding ID。"),
      feedback_type: FeedbackTypeSchema.describe("反馈类型。"),
      user_id: z.string().optional().describe("反馈用户。"),
      comment: z.string().optional().describe("补充说明。"),
    },
    async (args) => {
      try {
        const repoPath = resolveRepoPath(args.repo_path);
        const record: ReviewFeedbackRecord = {
          id: randomUUID(),
          findingId: args.finding_id,
          feedbackType: args.feedback_type,
          userId: args.user_id,
          comment: args.comment,
          createdAt: new Date().toISOString(),
        };
        const storePath = await appendJsonl(repoPath, "feedback.jsonl", record);
        return jsonResult({ feedback: record, storePath });
      } catch (error) {
        return errorResult(error, "记录反馈失败");
      }
    },
  );

  server.tool(
    "review_get_history",
    "读取本地 Code Review 历史记录，支持 jobs/findings/feedback/comments/checks。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      kind: z
        .enum([
          "jobs",
          "job-events",
          "findings",
          "feedback",
          "comments",
          "checks",
        ])
        .describe("历史类型。"),
      limit: z
        .number()
        .int()
        .positive()
        .max(500)
        .optional()
        .describe("返回条数，默认 50。"),
    },
    async ({ repo_path, kind, limit }) => {
      try {
        const repoPath = resolveRepoPath(repo_path);
        const filePath =
          kind === "comments" || kind === "checks"
            ? storePath(repoPath, `outbox/${kind}.jsonl`)
            : storePath(repoPath, `${kind}.jsonl`);
        const records = await readJsonl(filePath);
        return jsonResult({
          repoPath,
          kind,
          records: records.slice(-(limit ?? 50)),
        });
      } catch (error) {
        return errorResult(error, "读取 Review 历史失败");
      }
    },
  );
}

function registerMetricsTools(server: McpServer): void {
  server.tool(
    "metrics_get_rule_stats",
    "按 ruleId 聚合本地 review findings 与反馈，计算命中数和误报数。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
    },
    async ({ repo_path }) => {
      try {
        const repoPath = resolveRepoPath(repo_path);
        const findings = (await readJsonl(
          storePath(repoPath, "findings.jsonl"),
        )) as ReviewFindingRecord[];
        const feedback = (await readJsonl(
          storePath(repoPath, "feedback.jsonl"),
        )) as ReviewFeedbackRecord[];
        const falsePositiveIds = new Set(
          feedback
            .filter((item) => item.feedbackType === "false_positive")
            .map((item) => item.findingId),
        );
        const stats = new Map<
          string,
          {
            ruleId: string;
            findings: number;
            falsePositives: number;
            falsePositiveRate: number;
          }
        >();
        for (const finding of findings) {
          const ruleId = finding.ruleId ?? "__no_rule__";
          const current = stats.get(ruleId) ?? {
            ruleId,
            findings: 0,
            falsePositives: 0,
            falsePositiveRate: 0,
          };
          current.findings += 1;
          if (
            falsePositiveIds.has(finding.id) ||
            finding.status === "false_positive"
          )
            current.falsePositives += 1;
          current.falsePositiveRate =
            current.findings === 0
              ? 0
              : current.falsePositives / current.findings;
          stats.set(ruleId, current);
        }
        return jsonResult({
          repoPath,
          stats: [...stats.values()].sort((a, b) => b.findings - a.findings),
        });
      } catch (error) {
        return errorResult(error, "统计规则指标失败");
      }
    },
  );

  server.tool(
    "metrics_get_false_positive_rate",
    "获取整体或某条规则的误报率。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      rule_id: z.string().optional().describe("规则 ID；未提供时统计整体。"),
    },
    async ({ repo_path, rule_id }) => {
      try {
        const repoPath = resolveRepoPath(repo_path);
        const findings = (await readJsonl(
          storePath(repoPath, "findings.jsonl"),
        )) as ReviewFindingRecord[];
        const feedback = (await readJsonl(
          storePath(repoPath, "feedback.jsonl"),
        )) as ReviewFeedbackRecord[];
        const targetFindings = rule_id
          ? findings.filter((finding) => finding.ruleId === rule_id)
          : findings;
        const targetIds = new Set(targetFindings.map((finding) => finding.id));
        const falsePositiveCount = feedback.filter(
          (item) =>
            item.feedbackType === "false_positive" &&
            targetIds.has(item.findingId),
        ).length;
        const rate =
          targetFindings.length === 0
            ? 0
            : falsePositiveCount / targetFindings.length;
        return jsonResult({
          repoPath,
          ruleId: rule_id,
          findings: targetFindings.length,
          falsePositives: falsePositiveCount,
          falsePositiveRate: rate,
        });
      } catch (error) {
        return errorResult(error, "统计误报率失败");
      }
    },
  );

  server.tool(
    "metrics_get_quality_trend",
    "按日期聚合本地 review findings，输出质量趋势。",
    {
      repo_path: z.string().optional().describe("仓库路径，默认当前工作目录。"),
      days: z
        .number()
        .int()
        .positive()
        .max(365)
        .optional()
        .describe("最近天数，默认 30。"),
    },
    async ({ repo_path, days }) => {
      try {
        const repoPath = resolveRepoPath(repo_path);
        const findings = (await readJsonl(
          storePath(repoPath, "findings.jsonl"),
        )) as ReviewFindingRecord[];
        const since = Date.now() - (days ?? 30) * 24 * 60 * 60 * 1000;
        const buckets = new Map<string, Record<string, number>>();
        for (const finding of findings) {
          const time = Date.parse(finding.createdAt);
          if (Number.isFinite(time) && time < since) continue;
          const day = finding.createdAt.slice(0, 10);
          const bucket = buckets.get(day) ?? {
            total: 0,
            P0: 0,
            P1: 0,
            P2: 0,
            P3: 0,
          };
          bucket.total += 1;
          bucket[finding.severity] = (bucket[finding.severity] ?? 0) + 1;
          buckets.set(day, bucket);
        }
        const trend = [...buckets.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([date, counts]) => ({ date, ...counts }));
        return jsonResult({ repoPath, days: days ?? 30, trend });
      } catch (error) {
        return errorResult(error, "统计质量趋势失败");
      }
    },
  );
}

async function runAnalysisCommand(
  repoPathInput: string | undefined,
  fallbackScripts: string[],
  timeoutMsInput: number | undefined,
): Promise<McpTextResult> {
  try {
    const repoPath = resolveRepoPath(repoPathInput);
    const command = await inferPackageCommand(repoPath, fallbackScripts);
    if (!command) {
      return jsonResult({
        repoPath,
        skipped: true,
        reason: `未找到可用脚本：${fallbackScripts.join(", ")}`,
      });
    }

    const result = await runShellCommand(repoPath, command, timeoutMsInput);
    return jsonResult(
      {
        repoPath,
        ok: result.exitCode === 0,
        ...result,
        stdout: truncate(result.stdout, MAX_TEXT_CHARS).text,
        stderr: truncate(result.stderr, MAX_TEXT_CHARS).text,
      },
      result.exitCode !== 0,
    );
  } catch (error) {
    return errorResult(error, "运行分析命令失败");
  }
}

async function runShellCommand(
  cwd: string,
  command: string,
  timeoutMs?: number,
): Promise<CommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync(
      "/bin/bash",
      ["-lc", command],
      {
        cwd,
        timeout: Math.min(
          timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
          MAX_COMMAND_TIMEOUT_MS,
        ),
        maxBuffer: 10 * 1024 * 1024,
      },
    );
    return { command, cwd, exitCode: 0, stdout, stderr };
  } catch (error) {
    const err = error as Error & {
      stdout?: string;
      stderr?: string;
      code?: number | string;
      signal?: string;
    };
    return {
      command,
      cwd,
      exitCode: typeof err.code === "number" ? err.code : 1,
      stdout: err.stdout ?? "",
      stderr: [err.stderr, err.message].filter(Boolean).join("\n"),
      timedOut: err.signal === "SIGTERM",
    };
  }
}

async function inferPackageCommand(
  repoPath: string,
  candidates: string[],
): Promise<string | undefined> {
  const packageJsonPath = path.resolve(repoPath, "package.json");
  const packageJson = (await readJson(packageJsonPath).catch(
    () => undefined,
  )) as { scripts?: Record<string, string> } | undefined;
  const scripts = packageJson?.scripts ?? {};

  for (const candidate of candidates) {
    if (candidate.includes(" ")) {
      const [binary, ...args] = candidate.split(" ");
      if (
        binary === "tsc" &&
        existsSync(path.resolve(repoPath, "tsconfig.json"))
      )
        return `npx ${candidate}`;
      if (binary === "npm" && existsSync(packageJsonPath)) return candidate;
      continue;
    }
    if (scripts[candidate]) return `npm run ${candidate}`;
  }

  return undefined;
}

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout;
}

async function detectBaseRef(repoPath: string): Promise<string | undefined> {
  const candidates = ["origin/main", "main", "origin/master", "master"];
  for (const candidate of candidates) {
    try {
      await git(repoPath, ["rev-parse", "--verify", candidate]);
      return candidate;
    } catch {
      // try next
    }
  }
  return undefined;
}

async function listChangedFiles(
  repoPath: string,
  baseRef?: string,
  headRef?: string,
  includeUntracked = true,
): Promise<Array<{ path: string; status: string; language?: string }>> {
  const args = baseRef
    ? ["diff", "--name-status", `${baseRef}...${headRef ?? "HEAD"}`]
    : ["diff", "--name-status"];
  const output = await git(repoPath, args).catch(() => "");
  const files = parseNameStatus(output);

  if (includeUntracked) {
    const untracked = await git(repoPath, [
      "ls-files",
      "--others",
      "--exclude-standard",
    ]).catch(() => "");
    for (const file of untracked.split(/\r?\n/).filter(Boolean)) {
      files.push({ path: file, status: "??", language: inferLanguage(file) });
    }
  }

  return files;
}

function buildDiffArgs(
  baseRef?: string,
  headRef?: string,
  filePath?: string,
): string[] {
  const args = baseRef
    ? ["diff", "--unified=80", `${baseRef}...${headRef ?? "HEAD"}`]
    : ["diff", "--unified=80"];
  if (filePath) {
    assertRelativePath(filePath);
    args.push("--", filePath);
  }
  return args;
}

function parseNameStatus(
  output: string,
): Array<{ path: string; status: string; language?: string }> {
  return output
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [status, ...rest] = line.split(/\s+/);
      const filePath = rest[rest.length - 1] ?? "";
      return { path: filePath, status, language: inferLanguage(filePath) };
    });
}

function inferLanguage(filePath: string): string | undefined {
  const ext = path.extname(filePath).toLowerCase();
  const map: Record<string, string> = {
    ".ts": "typescript",
    ".tsx": "typescript-react",
    ".js": "javascript",
    ".jsx": "javascript-react",
    ".go": "go",
    ".java": "java",
    ".py": "python",
    ".rs": "rust",
    ".rb": "ruby",
    ".php": "php",
    ".cs": "csharp",
    ".kt": "kotlin",
    ".swift": "swift",
    ".md": "markdown",
    ".json": "json",
    ".yaml": "yaml",
    ".yml": "yaml",
    ".sql": "sql",
  };
  return map[ext];
}

async function defaultRepoConfig(
  repoPath: string,
): Promise<NonNullable<CodeReviewConfig["repo"]>> {
  const repoId = await inferRepoId(repoPath);
  return {
    id: repoId,
    platform: "local-git",
    name: path.basename(repoPath),
    defaultBranch: await detectBaseRef(repoPath),
    teamId: "default",
    enabled: true,
    ruleSetIds: ["org-basic"],
  };
}

async function inferRepoId(repoPath: string): Promise<string> {
  const remoteUrl = await git(repoPath, ["remote", "get-url", "origin"]).catch(
    () => "",
  );
  if (!remoteUrl.trim()) return path.basename(repoPath);
  return remoteUrl
    .trim()
    .replace(/^git@([^:]+):/, "$1/")
    .replace(/^https?:\/\//, "")
    .replace(/\.git$/, "");
}

function parseRemotes(
  output: string,
): Array<{ name: string; url: string; type: string }> {
  return output
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const match = line.match(/^(\S+)\s+(\S+)\s+\((fetch|push)\)$/);
      return match
        ? { name: match[1], url: match[2], type: match[3] }
        : { name: "unknown", url: line, type: "unknown" };
    });
}

async function loadConfig(repoPath: string): Promise<CodeReviewConfig> {
  const candidates = [
    path.resolve(repoPath, ".agent/code-review/config.json"),
    path.resolve(repoPath, ".codereview/config.json"),
    path.resolve(repoPath, "codereview.config.json"),
  ];

  for (const candidate of candidates) {
    const config = (await readJson(candidate).catch(() => undefined)) as
      | CodeReviewConfig
      | undefined;
    if (config) return mergeDefaultConfig(config);
  }

  return mergeDefaultConfig({ repo: await defaultRepoConfig(repoPath) });
}

function mergeDefaultConfig(config: CodeReviewConfig): CodeReviewConfig {
  const rules = { ...defaultRules(), ...(config.rules ?? {}) };
  const rulesets = {
    "org-basic": { rules: Object.keys(defaultRules()) },
    ...(config.rulesets ?? {}),
  };
  return { ...config, rules, rulesets };
}

function defaultTeamProfile(teamId: string): Record<string, unknown> {
  return {
    id: teamId,
    strictness: "medium",
    maxCommentsPerPR: 20,
    minConfidence: 0.7,
    blockOn: ["P0", "P1"],
    rulesets: ["org-basic"],
  };
}

function defaultRules(): Record<string, unknown> {
  return {
    "review-only-changed-lines": {
      id: "review-only-changed-lines",
      severity: "P2",
      category: "maintainability",
      languages: ["*"],
      description: "优先评论本次 PR/MR 引入的问题，避免翻历史旧账。",
      enabled: true,
    },
    "must-explain-risk": {
      id: "must-explain-risk",
      severity: "P2",
      category: "review-quality",
      languages: ["*"],
      description: "每条评论必须说明影响、触发条件和建议修复方式。",
      enabled: true,
    },
    "no-secret-leak": {
      id: "no-secret-leak",
      severity: "P1",
      category: "security",
      languages: ["*"],
      description: "禁止提交 token、secret、cookie、私钥或证书等敏感信息。",
      enabled: true,
    },
    "typescript-run-typecheck": {
      id: "typescript-run-typecheck",
      severity: "P1",
      category: "correctness",
      languages: ["typescript", "typescript-react"],
      description: "TypeScript 变更应运行类型检查，避免类型回归。",
      enabled: true,
    },
    "tests-for-behavior-change": {
      id: "tests-for-behavior-change",
      severity: "P2",
      category: "testability",
      languages: ["*"],
      description: "行为变化、边界条件修复或 bugfix 应补充测试或说明验证方式。",
      enabled: true,
    },
  };
}

function resolveEffectiveRules(
  config: CodeReviewConfig,
  teamIdInput?: string,
  language?: string,
  category?: string,
): unknown[] {
  const teamId = teamIdInput ?? config.repo?.teamId ?? "default";
  const teamProfile =
    (config.teams?.[teamId] as
      | { rulesets?: string[]; rules?: Record<string, unknown> }
      | undefined) ?? {};
  const ruleSetIds = [
    ...(config.repo?.ruleSetIds ?? ["org-basic"]),
    ...(teamProfile.rulesets ?? []),
  ];
  const ruleIds = new Set<string>();
  for (const ruleSetId of ruleSetIds) {
    collectRulesFromRuleset(config, ruleSetId, ruleIds, new Set());
  }
  for (const ruleId of Object.keys(teamProfile.rules ?? {})) {
    ruleIds.add(ruleId);
  }

  const rules = config.rules ?? {};
  return [...ruleIds]
    .map((ruleId) => {
      const baseRule = rules[ruleId];
      const override = teamProfile.rules?.[ruleId];
      if (!baseRule && !override) return undefined;
      return {
        ...(typeof baseRule === "object" && baseRule !== null
          ? baseRule
          : { id: ruleId, description: String(baseRule) }),
        ...(typeof override === "object" && override !== null ? override : {}),
        id: ruleId,
      } as Record<string, unknown>;
    })
    .filter((rule): rule is Record<string, unknown> => Boolean(rule))
    .filter((rule) => rule.enabled !== false)
    .filter((rule) => !category || rule.category === category)
    .filter((rule) => {
      if (!language) return true;
      const languages = rule.languages;
      return (
        !Array.isArray(languages) ||
        languages.includes("*") ||
        languages.includes(language)
      );
    });
}

function collectRulesFromRuleset(
  config: CodeReviewConfig,
  ruleSetId: string,
  out: Set<string>,
  seen: Set<string>,
): void {
  if (seen.has(ruleSetId)) return;
  seen.add(ruleSetId);
  const ruleset = config.rulesets?.[ruleSetId];
  if (!ruleset) return;
  for (const parent of ruleset.extends ?? [])
    collectRulesFromRuleset(config, parent, out, seen);
  for (const ruleId of ruleset.rules ?? []) out.add(ruleId);
}

interface BlameEntry {
  commit: string;
  originalLine: number;
  finalLine: number;
  author?: string;
  authorMail?: string;
  authorTime?: string;
  summary?: string;
  previous?: string;
  content: string;
}

interface SearchResult {
  filePath: string;
  lineNumber: number;
  line: string;
  before: string[];
  after: string[];
}

function parseBlamePorcelain(output: string): BlameEntry[] {
  const entries: BlameEntry[] = [];
  const lines = output.split(/\r?\n/);
  let current: Partial<BlameEntry> | undefined;

  for (const line of lines) {
    const header = line.match(/^([0-9a-f]{40})\s+(\d+)\s+(\d+)/);
    if (header) {
      current = {
        commit: header[1],
        originalLine: Number(header[2]),
        finalLine: Number(header[3]),
        content: "",
      };
      continue;
    }

    if (!current) continue;

    if (line.startsWith("author "))
      current.author = line.slice("author ".length);
    else if (line.startsWith("author-mail "))
      current.authorMail = line.slice("author-mail ".length);
    else if (line.startsWith("author-time "))
      current.authorTime = new Date(
        Number(line.slice("author-time ".length)) * 1000,
      ).toISOString();
    else if (line.startsWith("summary "))
      current.summary = line.slice("summary ".length);
    else if (line.startsWith("previous "))
      current.previous = line.slice("previous ".length);
    else if (line.startsWith("\t")) {
      current.content = line.slice(1);
      entries.push(current as BlameEntry);
      current = undefined;
    }
  }

  return entries;
}

function parseCommitLog(output: string): Array<Record<string, string>> {
  return output
    .split("\x1e")
    .map((record) => record.trim())
    .filter(Boolean)
    .map((record) => {
      const [hash, authorName, authorEmail, date, subject] =
        record.split("\x1f");
      return { hash, authorName, authorEmail, date, subject };
    });
}

const DEFAULT_IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  ".turbo",
  ".cache",
  ".agent",
  "output",
]);

const DEFAULT_TEXT_EXTENSIONS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
  ".md",
  ".yaml",
  ".yml",
  ".css",
  ".scss",
  ".html",
  ".go",
  ".java",
  ".py",
  ".rs",
  ".rb",
  ".php",
  ".cs",
  ".kt",
  ".swift",
  ".sql",
  ".sh",
  ".toml",
  ".xml",
]);

async function walkRepoFiles(
  repoPath: string,
  options: { fileGlob?: string; maxFiles?: number } = {},
): Promise<string[]> {
  const maxFiles = options.maxFiles ?? 5000;
  const result: string[] = [];

  async function visit(dir: string): Promise<void> {
    if (result.length >= maxFiles) return;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      if (result.length >= maxFiles) return;
      if (entry.name.startsWith(".") && entry.name !== ".github") {
        if (DEFAULT_IGNORED_DIRS.has(entry.name)) continue;
      }
      const abs = path.join(dir, entry.name);
      const rel = path.relative(repoPath, abs);
      if (entry.isDirectory()) {
        if (DEFAULT_IGNORED_DIRS.has(entry.name)) continue;
        await visit(abs);
      } else if (
        entry.isFile() &&
        isLikelyTextFile(rel) &&
        matchesFileGlob(rel, options.fileGlob)
      ) {
        result.push(rel);
      }
    }
  }

  await visit(repoPath);
  return result;
}

function isLikelyTextFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return DEFAULT_TEXT_EXTENSIONS.has(ext) || !ext;
}

function matchesFileGlob(filePath: string, fileGlob?: string): boolean {
  if (!fileGlob) return true;
  if (fileGlob.startsWith("*.")) return filePath.endsWith(fileGlob.slice(1));
  if (fileGlob.startsWith(".")) return filePath.endsWith(fileGlob);
  return filePath.includes(fileGlob.replaceAll("*", ""));
}

function buildMatcher(
  query: string,
  regex: boolean,
): (line: string) => boolean {
  if (!regex) return (line) => line.includes(query);
  const pattern = new RegExp(query);
  return (line) => pattern.test(line);
}

async function searchInFiles(
  repoPath: string,
  files: string[],
  matcher: (line: string) => boolean,
  maxResults: number,
  contextLines: number,
): Promise<SearchResult[]> {
  const results: SearchResult[] = [];
  for (const filePath of files) {
    if (results.length >= maxResults) break;
    const abs = path.resolve(repoPath, filePath);
    const stats = await stat(abs).catch(() => undefined);
    if (!stats || stats.size > 1024 * 1024) continue;
    const content = await readFile(abs, "utf-8").catch(() => undefined);
    if (content === undefined) continue;
    const lines = content.split(/\r?\n/);
    for (const [index, line] of lines.entries()) {
      if (results.length >= maxResults) break;
      if (!matcher(line)) continue;
      results.push({
        filePath,
        lineNumber: index + 1,
        line,
        before: lines.slice(Math.max(0, index - contextLines), index),
        after: lines.slice(
          index + 1,
          Math.min(lines.length, index + 1 + contextLines),
        ),
      });
    }
  }
  return results;
}

function buildDefinitionMatcher(symbol: string): (line: string) => boolean {
  const escaped = escapeRegExp(symbol);
  const patterns = [
    new RegExp(
      `\\b(function|class|interface|type|const|let|var)\\s+${escaped}\\b`,
    ),
    new RegExp(
      `\\bexport\\s+(async\\s+)?(function|class|interface|type|const|let|var)\\s+${escaped}\\b`,
    ),
    new RegExp(
      `\\b${escaped}\\s*[:=]\\s*(async\\s*)?(\\([^)]*\\)|function\\b)`,
    ),
    new RegExp(`\\bdef\\s+${escaped}\\b`),
    new RegExp(`\\bfunc\\s+${escaped}\\b`),
    new RegExp(`\\b${escaped}\\s*:=\\s*func\\b`),
  ];
  return (line) => patterns.some((pattern) => pattern.test(line));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function buildProjectStructure(
  repoPath: string,
  maxDepth: number,
  maxEntries: number,
): Promise<
  Array<{
    path: string;
    type: "file" | "directory";
    depth: number;
    language?: string;
  }>
> {
  const results: Array<{
    path: string;
    type: "file" | "directory";
    depth: number;
    language?: string;
  }> = [];

  async function visit(dir: string, depth: number): Promise<void> {
    if (results.length >= maxEntries || depth > maxDepth) return;
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (results.length >= maxEntries) return;
      if (DEFAULT_IGNORED_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      const rel = path.relative(repoPath, abs) || ".";
      if (entry.isDirectory()) {
        results.push({ path: rel, type: "directory", depth });
        await visit(abs, depth + 1);
      } else if (entry.isFile()) {
        results.push({
          path: rel,
          type: "file",
          depth,
          language: inferLanguage(rel),
        });
      }
    }
  }

  await visit(repoPath, 1);
  return results;
}

async function inferRelatedFiles(
  repoPath: string,
  changedFiles: string[],
  maxFiles: number,
): Promise<
  Array<{ path: string; reason: string; exists: boolean; language?: string }>
> {
  const candidates = new Map<string, string>();
  const baseline = [
    "package.json",
    "tsconfig.json",
    "README.md",
    ".eslintrc",
    ".eslintrc.json",
    "eslint.config.js",
    "vitest.config.ts",
    "jest.config.js",
  ];
  for (const file of baseline)
    candidates.set(file, "项目级配置/说明，影响 Review 规则和验证命令。 ");

  for (const changed of changedFiles) {
    if (!changed) continue;
    assertRelativePath(changed);
    const dir = path.dirname(changed);
    const ext = path.extname(changed);
    const base = path.basename(changed, ext);
    const possibleTests = [
      path.join(dir, `${base}.test${ext}`),
      path.join(dir, `${base}.spec${ext}`),
      path.join(dir, "__tests__", `${base}.test${ext}`),
      path.join(dir, "__tests__", `${base}.spec${ext}`),
    ];
    for (const testFile of possibleTests)
      candidates.set(testFile, `变更文件 ${changed} 的同名测试候选。`);
    candidates.set(
      path.join(dir, "index.ts"),
      `变更文件 ${changed} 同目录出口文件。`,
    );
    candidates.set(
      path.join(dir, "index.tsx"),
      `变更文件 ${changed} 同目录出口文件。`,
    );
  }

  const results: Array<{
    path: string;
    reason: string;
    exists: boolean;
    language?: string;
  }> = [];
  for (const [candidate, reason] of candidates) {
    if (results.length >= maxFiles) break;
    const exists = existsSync(path.resolve(repoPath, candidate));
    if (exists || baseline.includes(candidate)) {
      results.push({
        path: candidate,
        reason,
        exists,
        language: inferLanguage(candidate),
      });
    }
  }
  return results;
}

async function readJson(filePath: string): Promise<unknown> {
  const content = await readFile(filePath, "utf-8");
  return JSON.parse(content);
}

function resolveRepoPath(repoPath?: string): string {
  return path.resolve(repoPath ?? process.cwd());
}

function assertRelativePath(filePath: string): void {
  if (path.isAbsolute(filePath) || filePath.split(/[\\/]/).includes("..")) {
    throw new Error(`只允许仓库内相对路径：${filePath}`);
  }
}

function storePath(repoPath: string, relativePath: string): string {
  return path.resolve(repoPath, DEFAULT_STORE_DIR, relativePath);
}

async function appendJsonl(
  repoPath: string,
  relativePath: string,
  recordOrRecords: unknown,
): Promise<string> {
  const targetPath = storePath(repoPath, relativePath);
  await mkdir(path.dirname(targetPath), { recursive: true });
  const records = Array.isArray(recordOrRecords)
    ? recordOrRecords
    : [recordOrRecords];
  const content =
    records.map((record) => JSON.stringify(record)).join("\n") + "\n";
  await writeFile(targetPath, content, { encoding: "utf-8", flag: "a" });
  return targetPath;
}

async function readJsonl(filePath: string): Promise<unknown[]> {
  if (!existsSync(filePath)) return [];
  const content = await readFile(filePath, "utf-8");
  return content
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function truncate(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  if (text.length <= maxChars) return { text, truncated: false };
  return {
    text: `${text.slice(0, maxChars)}\n...[truncated ${text.length - maxChars} chars]`,
    truncated: true,
  };
}

function jsonResult(data: unknown, isError = false): McpTextResult {
  return {
    content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
    isError: isError || undefined,
  };
}

function errorResult(error: unknown, title: string): McpTextResult {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            error: title,
            message: error instanceof Error ? error.message : String(error),
          },
          null,
          2,
        ),
      },
    ],
    isError: true,
  };
}
