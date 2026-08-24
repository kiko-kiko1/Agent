import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";

export interface ContextOffloadConfig {
  enabled?: boolean;
  thresholdChars?: number;
  previewChars?: number;
  offloadDir?: string;
}

export interface ContextOffloadInput {
  content: string;
  toolName?: string;
}

export const DEFAULT_CONTEXT_OFFLOAD_CONFIG = {
  enabled: true,
  thresholdChars: 20_000,
  previewChars: 2_000,
  offloadDir: ".agent/offloads",
} satisfies Required<ContextOffloadConfig>;

export async function maybeOffloadContext(
  input: ContextOffloadInput,
  config: ContextOffloadConfig = {},
): Promise<string> {
  const resolvedConfig = {
    ...DEFAULT_CONTEXT_OFFLOAD_CONFIG,
    ...config,
  };

  if (
    !resolvedConfig.enabled ||
    input.content.length <= resolvedConfig.thresholdChars
  ) {
    return input.content;
  }

  const toolName = sanitizeFilePart(input.toolName ?? "tool");
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-");
  const fileName = `${timestamp}-${toolName}-${randomUUID().slice(0, 8)}.txt`;
  const filePath = resolve(process.cwd(), resolvedConfig.offloadDir, fileName);

  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, input.content, "utf-8");

  const preview = input.content.slice(0, resolvedConfig.previewChars);
  const relativePath = relative(process.cwd(), filePath);
  const bytes = Buffer.byteLength(input.content, "utf-8");

  return [
    "[Tool result offloaded]",
    `tool: ${input.toolName ?? "unknown"}`,
    `chars: ${input.content.length}`,
    `bytes: ${bytes}`,
    `path: ${filePath}`,
    `relative_path: ${relativePath}`,
    `preview_chars: ${preview.length}`,
    "",
    "preview:",
    "```text",
    preview,
    "```",
    "",
    "The full tool result was saved to local disk. Use targeted file reads if more detail is needed.",
  ].join("\n");
}

function sanitizeFilePart(value: string): string {
  const sanitized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");

  return sanitized || "tool";
}
