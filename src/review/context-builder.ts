import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface ReviewContextOptions {
  rootDir?: string;
  baseRef?: string;
  headRef?: string;
  includeRuntimeEvidence?: boolean;
  maxChars?: number;
  outputPath?: string;
}

export interface RelatedFileContext {
  path: string;
  reason: string;
  content: string;
  truncated: boolean;
}

export interface RuntimeEvidence {
  latestRun?: string;
  latestError?: string;
}

export interface ReviewPacket {
  generatedAt: string;
  rootDir: string;
  baseRef?: string;
  headRef?: string;
  changedFiles: string[];
  diffStat: string;
  diff: string;
  relatedFiles: RelatedFileContext[];
  runtimeEvidence?: RuntimeEvidence;
  reviewRubric: string[];
  markdown: string;
}

interface RelatedFileRule {
  name: string;
  whenChanged: Array<string | RegExp>;
  include: Array<{ path: string; reason: string }>;
}

const DEFAULT_MAX_CHARS = 80_000;
const DIFF_MAX_CHARS = 35_000;
const RELATED_FILE_MAX_CHARS = 8_000;
const RUNTIME_EVIDENCE_MAX_CHARS = 10_000;

const RELATED_FILE_RULES: RelatedFileRule[] = [
  {
    name: "agent-main-loop",
    whenChanged: ["src/agent.ts"],
    include: [
      { path: "src/types.ts", reason: "Agent 主循环依赖的 Message/Tool/Middleware 类型定义。" },
      { path: "src/agent/tool-registry.ts", reason: "统一工具注册与执行入口，影响 tool_calls 的真实执行路径。" },
      { path: "src/agent/permission.ts", reason: "工具执行前的权限/沙箱检查逻辑。" },
      { path: "src/agent/diagnostics.ts", reason: "失败诊断报告写入逻辑。" },
      { path: "src/agent/tracing.ts", reason: "Run trace 全链路记录逻辑。" },
      { path: "src/agent/tool-call-utils.ts", reason: "工具参数解析、Tool schema 构造与结果序列化。" },
    ],
  },
  {
    name: "tool-registry",
    whenChanged: ["src/agent/tool-registry.ts", "src/tools.ts", "src/mcp/mcp-server.ts"],
    include: [
      { path: "src/agent.ts", reason: "ToolRegistry 在 Agent 主循环中的调用位置。" },
      { path: "src/types.ts", reason: "ToolDefinition/Tool 类型结构。" },
      { path: "src/tools.ts", reason: "本地工具定义与参数 schema。" },
      { path: "src/mcp/mcp-server.ts", reason: "MCP 工具定义与参数 schema。" },
      { path: "src/agent/tool-call-utils.ts", reason: "工具参数标准化与 schema 生成。" },
    ],
  },
  {
    name: "permission-sandbox",
    whenChanged: ["src/agent/permission.ts"],
    include: [
      { path: "src/agent.ts", reason: "确认权限检查是否发生在 toolRegistry.execute 之前。" },
      { path: "src/agent/tool-registry.ts", reason: "riskLevel 来源与工具元信息。" },
      { path: "src/tools.ts", reason: "本地写入/命令工具的参数名。" },
      { path: "src/mcp/mcp-server.ts", reason: "MCP bash/write/list 工具的真实参数 schema。" },
      { path: ".agent/runs/latest.json", reason: "最新运行轨迹，可验证 permission_check/tool_blocked 是否真实发生。" },
      { path: ".agent/errors/latest.md", reason: "最新错误报告，可验证阻断原因是否可被 Agent 消费。" },
    ],
  },
  {
    name: "diagnostics-tracing",
    whenChanged: ["src/agent/diagnostics.ts", "src/agent/tracing.ts"],
    include: [
      { path: "src/agent.ts", reason: "Diagnostics/Tracing 在模型调用、工具调用、失败路径中的接入点。" },
      { path: ".agent/runs/latest.json", reason: "最新 run trace 输出样例。" },
      { path: ".agent/errors/latest.md", reason: "最新 diagnostic 输出样例。" },
    ],
  },
  {
    name: "rag-context",
    whenChanged: ["src/agent/rag.ts", "src/context.ts", "src/context-usage.ts", "src/agent/context-offload.ts"],
    include: [
      { path: "src/agent.ts", reason: "RAG/context/offload 注入到模型调用的路径。" },
      { path: "src/types.ts", reason: "Message 结构决定上下文裁剪与注入格式。" },
      { path: "src/context.ts", reason: "消息裁剪与摘要逻辑。" },
      { path: "src/context-usage.ts", reason: "上下文用量估算逻辑。" },
      { path: "src/agent/context-offload.ts", reason: "超长工具结果 offload 策略。" },
    ],
  },
  {
    name: "skill-routing",
    whenChanged: ["src/agent/skill-loader.ts", /^src\/skills\//, "src/skill.ts"],
    include: [
      { path: "src/agent.ts", reason: "Skill 选择与注入逻辑。" },
      { path: "src/repl.ts", reason: "入口处 skill index prompt 的构造与主 Agent system prompt。" },
      { path: "src/agent/skill-loader.ts", reason: "Skill 元数据加载与 prompt 构造。" },
      { path: "src/skills/brainstorming/SKILL.md", reason: "复杂创造性任务 skill 样例。" },
      { path: "src/skills/commit-review-push/SKILL.md", reason: "代码审查/提交流程 skill 样例。" },
    ],
  },
  {
    name: "repl-entry",
    whenChanged: ["src/repl.ts"],
    include: [
      { path: "src/agent.ts", reason: "REPL 入口驱动的 Agent 核心实现。" },
      { path: "src/agent/skill-loader.ts", reason: "REPL 加载 skills 的依赖。" },
      { path: "src/middlewares.ts", reason: "REPL 使用的 middleware 行为。" },
    ],
  },
  {
    name: "multi-agent",
    whenChanged: ["src/multi-agent.ts"],
    include: [
      { path: "src/agent.ts", reason: "Sub-agent 构造、systemPrompt、工具调用能力依赖 Agent 核心。" },
      { path: "src/tools.ts", reason: "Sub-agent 使用的本地工具定义。" },
      { path: "src/agent/tool-registry.ts", reason: "Sub-agent tools 是否进入统一工具注册表。" },
    ],
  },
];

const BASELINE_RELATED_FILES: Array<{ path: string; reason: string }> = [
  { path: "package.json", reason: "项目脚本与运行入口。" },
  { path: "tsconfig.json", reason: "TypeScript 严格检查与排除规则。" },
  { path: "README.md", reason: "项目对外说明与架构约束。" },
];

export async function buildReviewPacket(
  options: ReviewContextOptions = {},
): Promise<ReviewPacket> {
  const rootDir = resolve(options.rootDir ?? process.cwd());
  const includeRuntimeEvidence = options.includeRuntimeEvidence ?? true;
  const maxChars = options.maxChars ?? DEFAULT_MAX_CHARS;
  const baseRef = options.baseRef ?? (await detectBaseRef(rootDir));
  const headRef = options.headRef ?? "HEAD";

  const [statusShort, workingDiffStat, workingDiff, branchNameStatus, branchDiffStat, branchDiff] = await Promise.all([
    runGit(rootDir, ["status", "--short", "--untracked-files=all"]),
    runGit(rootDir, ["diff", "--stat", "--", ".", ":(exclude).agent"]),
    runGit(rootDir, ["diff", "--unified=40", "--", ".", ":(exclude).agent"]),
    baseRef
      ? runGit(rootDir, ["diff", "--name-status", `${baseRef}...${headRef}`, "--", ".", ":(exclude).agent"])
      : Promise.resolve(""),
    baseRef
      ? runGit(rootDir, ["diff", "--stat", `${baseRef}...${headRef}`, "--", ".", ":(exclude).agent"])
      : Promise.resolve(""),
    baseRef
      ? runGit(rootDir, ["diff", "--unified=40", `${baseRef}...${headRef}`, "--", ".", ":(exclude).agent"])
      : Promise.resolve(""),
  ]);

  const changedFiles = [
    ...new Set([
      ...parseNameStatusFiles(branchNameStatus),
      ...parseChangedFiles(statusShort),
    ]),
  ].sort();
  const diffStat = [branchDiffStat.trim(), workingDiffStat.trim()]
    .filter(Boolean)
    .join("\n\n")
    || "无 git diff stat。";
  const rawDiff = [branchDiff.trim(), workingDiff.trim()]
    .filter(Boolean)
    .join("\n\n");
  const diff = truncate(rawDiff, DIFF_MAX_CHARS).text;
  const relatedSpecs = selectRelatedFileSpecs(changedFiles);
  const relatedFiles = await readRelatedFiles(rootDir, relatedSpecs);
  const runtimeEvidence = includeRuntimeEvidence
    ? await readRuntimeEvidence(rootDir)
    : undefined;

  const packetWithoutMarkdown = {
    generatedAt: new Date().toISOString(),
    rootDir,
    baseRef,
    headRef,
    changedFiles,
    diffStat,
    diff: diff || "无 git diff。注意：未跟踪文件内容会通过 Related Files 收集。",
    relatedFiles,
    runtimeEvidence,
    reviewRubric: buildReviewRubric(changedFiles),
  };

  let markdown = renderReviewPacketMarkdown(packetWithoutMarkdown);
  if (markdown.length > maxChars) {
    markdown = truncate(markdown, maxChars).text;
  }

  return {
    ...packetWithoutMarkdown,
    markdown,
  };
}

export async function writeReviewPacket(
  packet: ReviewPacket,
  outputPath = ".agent/review/latest.md",
): Promise<string> {
  const targetPath = resolve(packet.rootDir, outputPath);
  await mkdir(dirname(targetPath), { recursive: true });
  await writeFile(targetPath, packet.markdown, "utf-8");

  const jsonPath = targetPath.replace(/\.md$/i, ".json");
  await writeFile(
    jsonPath,
    JSON.stringify({ ...packet, markdown: undefined }, null, 2),
    "utf-8",
  );

  return targetPath;
}

function selectRelatedFileSpecs(
  changedFiles: string[],
): Array<{ path: string; reason: string }> {
  const selected = new Map<string, string>();

  for (const file of changedFiles) {
    selected.set(file, "本次变更文件。需要审查其完整上下文或未跟踪文件内容。");
  }

  for (const spec of BASELINE_RELATED_FILES) {
    selected.set(spec.path, spec.reason);
  }

  for (const rule of RELATED_FILE_RULES) {
    if (!changedFiles.some((file) => matchesAny(file, rule.whenChanged))) {
      continue;
    }

    for (const spec of rule.include) {
      selected.set(spec.path, `${spec.reason}（规则：${rule.name}）`);
    }
  }

  return [...selected.entries()].map(([path, reason]) => ({ path, reason }));
}

async function readRelatedFiles(
  rootDir: string,
  specs: Array<{ path: string; reason: string }>,
): Promise<RelatedFileContext[]> {
  const results: RelatedFileContext[] = [];

  for (const spec of specs) {
    const absPath = resolve(rootDir, spec.path);
    if (!existsSync(absPath)) continue;

    const content = await readFile(absPath, "utf-8").catch(() => undefined);
    if (content === undefined) continue;

    const truncated = truncate(content, RELATED_FILE_MAX_CHARS);
    results.push({
      path: spec.path,
      reason: spec.reason,
      content: truncated.text,
      truncated: truncated.truncated,
    });
  }

  return results;
}

async function readRuntimeEvidence(rootDir: string): Promise<RuntimeEvidence> {
  const latestRun = await readOptionalFile(
    resolve(rootDir, ".agent/runs/latest.json"),
    RUNTIME_EVIDENCE_MAX_CHARS,
  );
  const latestError = await readOptionalFile(
    resolve(rootDir, ".agent/errors/latest.md"),
    RUNTIME_EVIDENCE_MAX_CHARS,
  );

  return {
    latestRun,
    latestError,
  };
}

async function readOptionalFile(
  absPath: string,
  maxChars: number,
): Promise<string | undefined> {
  if (!existsSync(absPath)) return undefined;
  const content = await readFile(absPath, "utf-8").catch(() => undefined);
  if (content === undefined) return undefined;
  return truncate(content, maxChars).text;
}

function parseChangedFiles(statusShort: string): string[] {
  const files = new Set<string>();

  for (const line of statusShort.split(/\r?\n/)) {
    if (!line.trim()) continue;

    const pathPart = line.slice(3).trim();
    if (!pathPart || pathPart.startsWith(".agent/")) continue;

    const renamedPath = pathPart.includes(" -> ")
      ? pathPart.split(" -> ").at(-1)?.trim()
      : pathPart;

    if (renamedPath) files.add(renamedPath);
  }

  return [...files].sort();
}

function parseNameStatusFiles(output: string): string[] {
  const files = new Set<string>();

  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;

    const parts = line.trim().split(/\s+/);
    const file = parts.at(-1);
    if (file && !file.startsWith(".agent/")) {
      files.add(file);
    }
  }

  return [...files];
}

async function detectBaseRef(rootDir: string): Promise<string | undefined> {
  const candidates = ["origin/main", "main", "origin/master", "master"];

  for (const candidate of candidates) {
    const result = await runGit(rootDir, ["rev-parse", "--verify", candidate]);
    if (!result.includes("fatal:") && result.trim()) {
      return candidate;
    }
  }

  return undefined;
}

function matchesAny(path: string, patterns: Array<string | RegExp>): boolean {
  return patterns.some((pattern) => {
    if (typeof pattern === "string") return path === pattern;
    return pattern.test(path);
  });
}

function buildReviewRubric(changedFiles: string[]): string[] {
  const rubric = [
    "只报告可执行、可复现、会影响正确性/安全性/可维护性的 review 问题；避免泛泛风格建议。",
    "优先检查本次 diff 引入的问题，不要把历史遗留问题当作 blocking，除非它会被本次改动放大。",
    "每个问题必须给出文件、触发条件、影响、最小修复建议。",
    "验证 ToolRegistry 是否仍是唯一工具执行入口，避免绕过统一权限/trace/diagnostics。",
    "验证成功路径是否静默，失败路径是否写 diagnostics，并把 error_report_path 返回给 Agent loop。",
  ];

  if (changedFiles.some((file) => file.includes("permission"))) {
    rubric.push("权限检查必须发生在工具执行前；破坏性命令和工作区外写入必须被阻断或显式确认。");
  }

  if (changedFiles.some((file) => file.includes("tracing"))) {
    rubric.push("Trace 必须覆盖 model_call/model_response/tool_call/permission_check/tool_result/final_response/run_failed 等关键链路。成功和失败都应 flush。 ");
  }

  if (changedFiles.some((file) => file.includes("diagnostics"))) {
    rubric.push("Diagnostics 报告必须本地可读、结构化、包含 repairPrompt，且不能泄露不必要的大量上下文。 ");
  }

  return rubric;
}

function renderReviewPacketMarkdown(
  packet: Omit<ReviewPacket, "markdown">,
): string {
  const lines: string[] = [];

  lines.push("# Code Review Packet", "");
  lines.push(`- Generated At: \`${packet.generatedAt}\``);
  lines.push(`- Root Dir: \`${packet.rootDir}\``);
  if (packet.baseRef || packet.headRef) {
    lines.push(`- Diff Range: \`${packet.baseRef ?? "working-tree"}...${packet.headRef ?? "HEAD"}\``);
  }
  lines.push("");

  lines.push("## Changed Files", "");
  if (packet.changedFiles.length === 0) {
    lines.push("无 git status 变更。", "");
  } else {
    for (const file of packet.changedFiles) lines.push(`- \`${file}\``);
    lines.push("");
  }

  lines.push("## Diff Stat", "", "```text", packet.diffStat, "```", "");
  lines.push("## Diff", "", "```diff", packet.diff, "```", "");

  lines.push("## Related Files", "");
  for (const file of packet.relatedFiles) {
    lines.push(`### ${file.path}`, "");
    lines.push(`Reason: ${file.reason}`);
    if (file.truncated) lines.push("", "> 内容已截断。请按需读取完整文件。");
    lines.push("", "```text", file.content, "```", "");
  }

  lines.push("## Runtime Evidence", "");
  if (packet.runtimeEvidence?.latestRun) {
    lines.push("### .agent/runs/latest.json", "", "```json", packet.runtimeEvidence.latestRun, "```", "");
  } else {
    lines.push("- 未找到 `.agent/runs/latest.json`。", "");
  }

  if (packet.runtimeEvidence?.latestError) {
    lines.push("### .agent/errors/latest.md", "", "```md", packet.runtimeEvidence.latestError, "```", "");
  } else {
    lines.push("- 未找到 `.agent/errors/latest.md`。", "");
  }

  lines.push("## Review Rubric", "");
  for (const item of packet.reviewRubric) lines.push(`- ${item}`);
  lines.push("");

  lines.push("## Expected Review Output", "");
  lines.push(
    "请输出：Blocking Issues、Non-blocking Suggestions、Verification 三部分。每个 Blocking Issue 必须包含 priority、file、location、problem、impact、reproduction/trigger、suggested fix。",
  );
  lines.push("");

  return lines.join("\n");
}

async function runGit(rootDir: string, args: string[]): Promise<string> {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd: rootDir,
      maxBuffer: 20 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    const err = error as Error & { stdout?: string; stderr?: string };
    return [err.stdout, err.stderr, err.message].filter(Boolean).join("\n");
  }
}

function truncate(text: string, maxChars: number): { text: string; truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }

  return {
    text: `${text.slice(0, maxChars)}\n...[truncated ${text.length - maxChars} chars]`,
    truncated: true,
  };
}

export function relativeToRoot(rootDir: string, absPath: string): string {
  return relative(rootDir, absPath);
}
