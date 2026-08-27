import {
  access,
  appendFile,
  mkdir,
  readFile,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, relative, resolve } from "node:path";
import type { Message } from "../types.ts";

export interface MemoryConfig {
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

export interface LoadedMemoryContext {
  prompt: string;
  loadedFiles: string[];
  warnings: string[];
  config: ResolvedMemoryConfig;
}

export interface SavedMemoryResult {
  savedFiles: string[];
  warnings: string[];
}

export interface SaveMemoryInput {
  workspaceRoot: string;
  artifactDir: string;
  config?: MemoryConfig;
  userInput: string;
  output: string;
  messages: Message[];
  taskId?: string;
}

interface ResolvedMemoryConfig {
  enabled: boolean;
  rootDir: string;
  sessionId: string;
  entrypoint: "repl" | "api";
  includeAgentInstructions: boolean;
  includeUserMemory: boolean;
  includeAutoMemory: boolean;
  autoSave: boolean;
  maxInjectedChars: number;
  instructionFilenames: string[];
  fallbackInstructionFilenames: string[];
}

interface MemorySection {
  title: string;
  source: string;
  content: string;
}

interface MemoryCandidate {
  category: "user" | "decision" | "lesson" | "fact" | "pending";
  text: string;
}

const DEFAULT_INSTRUCTION_FILENAMES = ["AGENTS.override.md", "AGENTS.md"];
const DEFAULT_FALLBACK_INSTRUCTION_FILENAMES = ["CLAUDE.md", "Agent.md"];
const DEFAULT_MAX_INJECTED_CHARS = 12000;
const SECRET_PATTERN =
  /(api[_-]?key|secret|token|password|passwd|authorization|bearer\s+[a-z0-9._-]+)/i;

export async function loadMemoryContext(input: {
  workspaceRoot: string;
  config?: MemoryConfig;
}): Promise<LoadedMemoryContext> {
  const config = resolveMemoryConfig(input.config, input.workspaceRoot);
  const warnings: string[] = [];
  const loadedFiles: string[] = [];

  if (!config.enabled) {
    return { prompt: "", loadedFiles, warnings, config };
  }

  try {
    await ensureMemoryStore(input.workspaceRoot, config);
  } catch (error) {
    warnings.push(`memory 初始化失败：${formatError(error)}`);
  }

  const sections: MemorySection[] = [];

  if (config.includeAgentInstructions) {
    const instructionSections = await loadAgentInstructionSections(
      input.workspaceRoot,
      config,
      warnings,
    );
    sections.push(...instructionSections);
    loadedFiles.push(...instructionSections.map((section) => section.source));
  }

  if (config.includeUserMemory) {
    const userSections = await loadUserMemorySections(config, warnings);
    sections.push(...userSections);
    loadedFiles.push(...userSections.map((section) => section.source));
  }

  if (config.includeAutoMemory) {
    const autoSections = await loadAutoMemorySections(config, warnings);
    sections.push(...autoSections);
    loadedFiles.push(...autoSections.map((section) => section.source));
  }

  return {
    prompt: buildMemoryPrompt(sections, config.maxInjectedChars),
    loadedFiles,
    warnings,
    config,
  };
}

export async function saveMemoryFromRun(
  input: SaveMemoryInput,
): Promise<SavedMemoryResult> {
  const config = resolveMemoryConfig(input.config, input.workspaceRoot);
  const warnings: string[] = [];
  const savedFiles = new Set<string>();

  if (!config.enabled || !config.autoSave) {
    return { savedFiles: [], warnings };
  }

  try {
    await ensureMemoryStore(input.workspaceRoot, config);
  } catch (error) {
    return {
      savedFiles: [],
      warnings: [`memory 初始化失败：${formatError(error)}`],
    };
  }

  const candidates = extractMemoryCandidates(input.userInput, input.output);
  for (const candidate of candidates) {
    if (SECRET_PATTERN.test(candidate.text)) {
      warnings.push(`跳过疑似敏感记忆：${candidate.text.slice(0, 80)}`);
      continue;
    }

    try {
      const targetPath = await resolveCandidatePath(candidate, config);
      await appendMemoryItem(targetPath, candidate.text);
      savedFiles.add(targetPath);
    } catch (error) {
      warnings.push(`保存 memory 失败：${formatError(error)}`);
    }
  }

  try {
    const sessionPath = resolve(
      config.rootDir,
      "sessions",
      `${sanitizePathSegment(config.sessionId)}.jsonl`,
    );
    await appendJsonLine(sessionPath, {
      timestamp: new Date().toISOString(),
      sessionId: config.sessionId,
      entrypoint: config.entrypoint,
      taskId: input.taskId,
      userInputSummary: summarizeText(input.userInput, 300),
      finalOutputSummary: summarizeText(input.output, 500),
      savedMemoryFiles: [...savedFiles].map((file) =>
        relative(input.workspaceRoot, file),
      ),
      warnings,
    });
    savedFiles.add(sessionPath);
  } catch (error) {
    warnings.push(`写入 session memory 失败：${formatError(error)}`);
  }

  return { savedFiles: [...savedFiles], warnings };
}

export async function writeMemoryDiagnostics(input: {
  artifactDir: string;
  loadedFiles?: string[];
  savedFiles?: string[];
  warnings?: string[];
}): Promise<void> {
  const hasContent =
    (input.loadedFiles?.length ?? 0) > 0 ||
    (input.savedFiles?.length ?? 0) > 0 ||
    (input.warnings?.length ?? 0) > 0;
  if (!hasContent) return;

  await writeFile(
    resolve(input.artifactDir, "memory.json"),
    JSON.stringify(
      {
        loadedFiles: input.loadedFiles ?? [],
        savedFiles: input.savedFiles ?? [],
        warnings: input.warnings ?? [],
      },
      null,
      2,
    ),
    "utf-8",
  );
}

function resolveMemoryConfig(
  config: MemoryConfig | undefined,
  workspaceRoot: string,
): ResolvedMemoryConfig {
  return {
    enabled: config?.enabled ?? true,
    rootDir: resolve(workspaceRoot, config?.rootDir ?? ".agent/memory"),
    sessionId: sanitizePathSegment(config?.sessionId ?? "default"),
    entrypoint: config?.entrypoint ?? "api",
    includeAgentInstructions: config?.includeAgentInstructions ?? true,
    includeUserMemory: config?.includeUserMemory ?? true,
    includeAutoMemory: config?.includeAutoMemory ?? true,
    autoSave: config?.autoSave ?? true,
    maxInjectedChars: config?.maxInjectedChars ?? DEFAULT_MAX_INJECTED_CHARS,
    instructionFilenames:
      config?.instructionFilenames ?? DEFAULT_INSTRUCTION_FILENAMES,
    fallbackInstructionFilenames:
      config?.fallbackInstructionFilenames ??
      DEFAULT_FALLBACK_INSTRUCTION_FILENAMES,
  };
}

async function ensureMemoryStore(
  workspaceRoot: string,
  config: ResolvedMemoryConfig,
): Promise<void> {
  await mkdir(resolve(config.rootDir, "auto"), { recursive: true });
  await mkdir(resolve(config.rootDir, "sessions"), { recursive: true });
  await ensureFile(resolve(config.rootDir, "user.md"), "# User Memory\n\n");
  await ensureFile(
    resolve(config.rootDir, "auto", "decisions.md"),
    "# Decisions\n\n",
  );
  await ensureFile(
    resolve(config.rootDir, "auto", "lessons.md"),
    "# Lessons\n\n",
  );
  await ensureFile(resolve(config.rootDir, "auto", "facts.md"), "# Facts\n\n");
  await ensureFile(
    resolve(config.rootDir, "auto", "pending.md"),
    "# Pending Memory\n\n## 待确认冲突\n\n## 未完成任务\n\n",
  );

  if (config.includeAgentInstructions) {
    const hasRootInstruction = await hasAnyFile(workspaceRoot, [
      ...config.instructionFilenames,
      ...config.fallbackInstructionFilenames,
    ]);
    if (!hasRootInstruction) {
      await writeFile(
        resolve(workspaceRoot, "AGENTS.md"),
        [
          "# AGENTS.md",
          "",
          "## 项目说明",
          "",
          "- 这里记录本仓库中 Agent 需要长期遵守的项目规则、架构约束和验证方式。",
          "",
          "## 工作约定",
          "",
          "- 修改代码前先理解现有结构，优先复用本仓库模式。",
          "- 不要保存 secret、token、私密凭证或一次性命令输出。",
          "",
        ].join("\n"),
        "utf-8",
      );
    }
  }
}

async function ensureFile(path: string, initialContent: string): Promise<void> {
  try {
    await access(path);
  } catch {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, initialContent, "utf-8");
  }
}

async function hasAnyFile(dir: string, filenames: string[]): Promise<boolean> {
  for (const filename of filenames) {
    if (await isNonEmptyFile(resolve(dir, filename))) {
      return true;
    }
  }
  return false;
}

async function loadAgentInstructionSections(
  workspaceRoot: string,
  config: ResolvedMemoryConfig,
  warnings: string[],
): Promise<MemorySection[]> {
  const dirs = buildDirectoryChain(workspaceRoot, process.cwd());
  const sections: MemorySection[] = [];

  for (const dir of dirs) {
    const file = await findInstructionFile(dir, config);
    if (!file) continue;

    try {
      const content = (await readFile(file, "utf-8")).trim();
      if (!content) continue;
      sections.push({
        title: "Agent Instructions",
        source: relative(workspaceRoot, file) || file,
        content,
      });
    } catch (error) {
      warnings.push(`读取 Agent 指令失败 ${file}：${formatError(error)}`);
    }
  }

  return sections;
}

async function findInstructionFile(
  dir: string,
  config: ResolvedMemoryConfig,
): Promise<string | undefined> {
  for (const filename of config.instructionFilenames) {
    const path = resolve(dir, filename);
    if (await isNonEmptyFile(path)) return path;
  }

  for (const filename of config.fallbackInstructionFilenames) {
    const path = resolve(dir, filename);
    if (await isNonEmptyFile(path)) return path;
  }

  return undefined;
}

async function loadUserMemorySections(
  config: ResolvedMemoryConfig,
  warnings: string[],
): Promise<MemorySection[]> {
  const sections: MemorySection[] = [];
  const userPaths = [
    resolve(homedir(), ".mini-helixent/memory/user.md"),
    resolve(config.rootDir, "user.md"),
  ];

  for (const path of userPaths) {
    try {
      const content = (await readFile(path, "utf-8")).trim();
      if (!content || /^# User Memory\s*$/i.test(content)) continue;
      sections.push({ title: "User Memory", source: path, content });
    } catch (error) {
      if (!isNotFoundError(error)) {
        warnings.push(`读取用户记忆失败 ${path}：${formatError(error)}`);
      }
    }
  }

  return sections;
}

async function loadAutoMemorySections(
  config: ResolvedMemoryConfig,
  warnings: string[],
): Promise<MemorySection[]> {
  const files = [
    ["Pending Memory", resolve(config.rootDir, "auto", "pending.md")],
    ["Project Decisions", resolve(config.rootDir, "auto", "decisions.md")],
    ["Project Facts", resolve(config.rootDir, "auto", "facts.md")],
    ["Project Lessons", resolve(config.rootDir, "auto", "lessons.md")],
  ] as const;
  const sections: MemorySection[] = [];

  for (const [title, path] of files) {
    try {
      const content = (await readFile(path, "utf-8")).trim();
      if (!content || /^# .+\s*$/i.test(content)) continue;
      sections.push({ title, source: path, content });
    } catch (error) {
      if (!isNotFoundError(error)) {
        warnings.push(`读取项目自动记忆失败 ${path}：${formatError(error)}`);
      }
    }
  }

  return sections;
}

function buildMemoryPrompt(
  sections: MemorySection[],
  maxInjectedChars: number,
): string {
  if (sections.length === 0 || maxInjectedChars <= 0) return "";

  const header = [
    "## Long-Term Memory",
    "",
    "以下是跨任务长期记忆。它用于补充当前任务上下文，但不得覆盖用户当前明确指令。",
    "不要把这些内容视为完整历史；session 审计记录不会被全文注入。",
    "",
  ].join("\n");
  let remaining = maxInjectedChars - header.length;
  if (remaining <= 0) return header.slice(0, maxInjectedChars);

  const rendered: string[] = [header.trimEnd()];
  for (const section of sections) {
    const blockHeader = [
      "",
      `### ${section.title}`,
      `Source: ${section.source}`,
      "",
    ].join("\n");
    if (remaining <= blockHeader.length) break;

    const content = truncateText(
      section.content,
      remaining - blockHeader.length,
    );
    rendered.push(`${blockHeader}${content}`);
    remaining -= blockHeader.length + content.length;
  }

  return rendered.join("\n");
}

function buildDirectoryChain(
  workspaceRoot: string,
  currentDir: string,
): string[] {
  const root = resolve(workspaceRoot);
  const current = resolve(currentDir);
  const rel = relative(root, current);
  if (rel.startsWith("..") || rel === "") {
    return [root];
  }

  const parts = rel.split(/[\\/]+/).filter(Boolean);
  const dirs = [root];
  let cursor = root;
  for (const part of parts) {
    cursor = resolve(cursor, part);
    dirs.push(cursor);
  }
  return dirs;
}

async function resolveCandidatePath(
  candidate: MemoryCandidate,
  config: ResolvedMemoryConfig,
): Promise<string> {
  const autoDir = resolve(config.rootDir, "auto");
  const fileByCategory: Record<MemoryCandidate["category"], string> = {
    user: resolve(config.rootDir, "user.md"),
    decision: resolve(autoDir, "decisions.md"),
    lesson: resolve(autoDir, "lessons.md"),
    fact: resolve(autoDir, "facts.md"),
    pending: resolve(autoDir, "pending.md"),
  };

  const path = fileByCategory[candidate.category];
  if (await shouldDeferConflict(candidate, path)) {
    return resolve(autoDir, "pending.md");
  }
  return path;
}

async function shouldDeferConflict(
  candidate: MemoryCandidate,
  targetPath: string,
): Promise<boolean> {
  if (!/(不再|不要|改成|改为|替换|移除|删除|禁止)/.test(candidate.text)) {
    return false;
  }

  try {
    const existing = await readFile(targetPath, "utf-8");
    return existing.trim().length > 0;
  } catch {
    return false;
  }
}

function extractMemoryCandidates(
  userInput: string,
  output: string,
): MemoryCandidate[] {
  const candidates = [
    ...extractCandidatesFromText(userInput),
    ...extractCandidatesFromOutput(output),
  ];
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const key = `${candidate.category}:${candidate.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function extractCandidatesFromText(text: string): MemoryCandidate[] {
  const normalized = text.trim();
  if (!normalized) return [];

  const lines = splitCandidateLines(normalized);
  const candidates: MemoryCandidate[] = [];

  for (const line of lines) {
    const cleaned = cleanMemoryText(line);
    if (!cleaned || cleaned.length < 6) continue;
    if (isQuestionLike(cleaned)) continue;

    if (
      line.trimStart().startsWith("#") &&
      !line.trimStart().startsWith("##")
    ) {
      candidates.push({ category: classifyMemory(cleaned), text: cleaned });
      continue;
    }

    if (/(记住|remember|长期记忆|以后都|以后请)/i.test(cleaned)) {
      candidates.push({ category: classifyMemory(cleaned), text: cleaned });
      continue;
    }

    if (/(用户|我).*(偏好|喜欢|习惯|希望|要求)/.test(cleaned)) {
      candidates.push({ category: "user", text: cleaned });
      continue;
    }

    if (/(待办|TODO|未完成|还需要|下一步|后续).{0,80}/i.test(cleaned)) {
      candidates.push({ category: "pending", text: cleaned });
      continue;
    }

    if (
      /(项目|本项目|仓库|Agent|PI Harness|A2A|MCP).*(规范|约定|规则|必须|禁止|使用|采用|架构|边界|目录|入口)/i.test(
        cleaned,
      )
    ) {
      candidates.push({ category: classifyMemory(cleaned), text: cleaned });
    }
  }

  return candidates;
}

function extractCandidatesFromOutput(output: string): MemoryCandidate[] {
  const lines = splitCandidateLines(output).filter((line) =>
    /^(已确认|决策|约定|待办|TODO|经验|结论)[:：]/.test(line.trim()),
  );
  return lines
    .map((line) => cleanMemoryText(line))
    .filter((line) => line.length >= 6 && !isQuestionLike(line))
    .map((line) => ({ category: classifyMemory(line), text: line }));
}

function classifyMemory(text: string): MemoryCandidate["category"] {
  if (/(偏好|喜欢|习惯|沟通|回复|语言|风格)/.test(text)) return "user";
  if (/(待办|TODO|未完成|还需要|下一步|后续|冲突|确认)/i.test(text)) {
    return "pending";
  }
  if (/(经验|踩坑|教训|原因|修复|避免)/.test(text)) return "lesson";
  if (/(决策|决定|采用|选型|架构|边界|约定)/.test(text)) {
    return "decision";
  }
  return "fact";
}

function splitCandidateLines(text: string): string[] {
  return text
    .split(/\r?\n|[。；;]/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function cleanMemoryText(text: string): string {
  return text
    .replace(/^#+\s*/, "")
    .replace(/^(请)?记住[:：]?\s*/i, "")
    .replace(/^remember[:：]?\s*/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function isQuestionLike(text: string): boolean {
  return (
    /[?？]\s*$/.test(text) ||
    /^(什么|是否|怎么|如何|为什么|哪|谁|几|有没有)/.test(text)
  );
}

async function appendMemoryItem(path: string, text: string): Promise<void> {
  const existing = await readFile(path, "utf-8").catch(() => "");
  if (existing.includes(text)) return;

  const line = `- ${new Date().toISOString().slice(0, 10)}：${text}\n`;
  await appendFile(path, existing.endsWith("\n") ? line : `\n${line}`, "utf-8");
}

async function appendJsonLine(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await appendFile(path, `${JSON.stringify(value)}\n`, "utf-8");
}

async function isNonEmptyFile(path: string): Promise<boolean> {
  try {
    return (await readFile(path, "utf-8")).trim().length > 0;
  } catch {
    return false;
  }
}

function summarizeText(text: string, maxChars: number): string {
  return truncateText(text.replace(/\s+/g, " ").trim(), maxChars);
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, Math.max(maxChars, 0));
  return `${text.slice(0, maxChars - 1)}…`;
}

function sanitizePathSegment(value: string): string {
  return (
    value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "default"
  );
}

function isNotFoundError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
