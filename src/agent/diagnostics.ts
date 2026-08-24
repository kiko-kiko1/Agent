import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

export interface DiagnosticsConfig {
  enabled?: boolean;
  dir?: string;
}

export interface DiagnosticRecord {
  kind: "agent_run_error" | "model_call_error" | "tool_call_error";
  title: string;
  error?: SerializedError;
  data?: unknown;
  repairPrompt?: string;
}

export interface SerializedError {
  name: string;
  message: string;
  stack?: string;
}

export interface DiagnosticWriteResult {
  jsonPath: string;
  markdownPath: string;
}

const DEFAULT_DIAGNOSTICS_CONFIG = {
  enabled: true,
  dir: ".agent/errors",
} satisfies Required<DiagnosticsConfig>;

export async function writeDiagnostic(
  record: DiagnosticRecord,
  config: DiagnosticsConfig = {},
): Promise<DiagnosticWriteResult | undefined> {
  const resolvedConfig = {
    ...DEFAULT_DIAGNOSTICS_CONFIG,
    ...config,
  };

  if (!resolvedConfig.enabled) {
    return undefined;
  }

  const dir = resolve(process.cwd(), resolvedConfig.dir);
  await mkdir(dir, { recursive: true });

  const timestamp = new Date().toISOString();
  const fileSafeTimestamp = timestamp.replace(/[:.]/g, "-");
  const id = randomUUID().slice(0, 8);
  const baseName = `${fileSafeTimestamp}-${record.kind}-${id}`;
  const jsonPath = resolve(dir, `${baseName}.json`);
  const markdownPath = resolve(dir, `${baseName}.md`);

  const fullRecord = {
    id,
    timestamp,
    ...record,
    repairPrompt:
      record.repairPrompt ?? buildDefaultRepairPrompt(record.kind, jsonPath),
  };

  await writeFile(jsonPath, JSON.stringify(fullRecord, null, 2), "utf-8");
  await writeFile(markdownPath, formatDiagnosticMarkdown(fullRecord), "utf-8");
  await writeFile(resolve(dir, "latest.json"), JSON.stringify(fullRecord, null, 2), "utf-8");
  await writeFile(resolve(dir, "latest.md"), formatDiagnosticMarkdown(fullRecord), "utf-8");

  return {
    jsonPath,
    markdownPath,
  };
}

export function serializeError(error: unknown): SerializedError {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      stack: error.stack,
    };
  }

  return {
    name: "UnknownError",
    message: stringifyDiagnosticValue(error),
  };
}

export function isToolResultError(result: string): boolean {
  const lowerResult = result.toLowerCase();
  if (
    lowerResult.includes("mcp error") ||
    lowerResult.includes("input validation error") ||
    lowerResult.includes("iserror")
  ) {
    try {
      const parsed = JSON.parse(result) as { isError?: unknown };
      if (parsed.isError === true) return true;
    } catch {
      return true;
    }
  }

  try {
    const parsed = JSON.parse(result) as { isError?: unknown };
    return parsed.isError === true;
  } catch {
    return false;
  }
}

export function truncateForDiagnostic(value: unknown, maxChars = 4000): unknown {
  if (typeof value === "string") {
    return value.length > maxChars
      ? `${value.slice(0, maxChars)}\n...[truncated ${value.length - maxChars} chars]`
      : value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => truncateForDiagnostic(item, maxChars));
  }

  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        key,
        truncateForDiagnostic(item, maxChars),
      ]),
    );
  }

  return value;
}

function buildDefaultRepairPrompt(kind: DiagnosticRecord["kind"], path: string) {
  return [
    "你是当前 Agent 项目的自动修复助手。",
    `请读取错误报告：${path}`,
    "先判断失败属于模型调用、工具调用、参数 schema、权限、上下文还是业务逻辑问题。",
    "然后给出最小修复方案；如果可以直接修复代码，请只修改必要文件，并运行类型检查验证。",
    `错误类型：${kind}`,
  ].join("\n");
}

function formatDiagnosticMarkdown(
  record: DiagnosticRecord & { id: string; timestamp: string },
): string {
  return [
    `# Agent Diagnostic: ${record.title}`,
    "",
    `- id: \`${record.id}\``,
    `- kind: \`${record.kind}\``,
    `- timestamp: \`${record.timestamp}\``,
    "",
    "## Error",
    "",
    "```json",
    JSON.stringify(record.error ?? null, null, 2),
    "```",
    "",
    "## Data",
    "",
    "```json",
    stringifyDiagnosticValue(record.data ?? null),
    "```",
    "",
    "## Repair Prompt",
    "",
    "```text",
    record.repairPrompt ?? "",
    "```",
    "",
  ].join("\n");
}

function stringifyDiagnosticValue(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }

  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
