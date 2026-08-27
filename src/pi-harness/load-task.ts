import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { MemoryConfig } from "../agent/memory.ts";
import type { PiHarnessCheck, PiHarnessTask } from "./types.ts";

export async function loadPiHarnessTask(path: string): Promise<PiHarnessTask> {
  const absPath = resolve(path);
  const raw = await readFile(absPath, "utf-8");
  const value = JSON.parse(raw) as unknown;
  return validatePiHarnessTask(value, absPath);
}

export function validatePiHarnessTask(
  value: unknown,
  source: string,
): PiHarnessTask {
  if (!isRecord(value)) {
    throw new Error(`PI task must be a JSON object: ${source}`);
  }

  const id = readString(value, "id");
  const input = readString(value, "input");
  if (!id) throw new Error(`PI task missing required field "id": ${source}`);
  if (!input) throw new Error(`PI task missing required field "input": ${source}`);

  const checksValue = value.checks;
  const checks = checksValue === undefined
    ? undefined
    : validateChecks(checksValue, source);
  const memory = value.memory === undefined
    ? undefined
    : validateMemoryConfig(value.memory, source);

  return {
    id,
    input,
    title: readString(value, "title"),
    workspaceRoot: readString(value, "workspaceRoot"),
    systemPrompt: readString(value, "systemPrompt"),
    model: readString(value, "model"),
    maxSteps: readNumber(value, "maxSteps"),
    timeoutMs: readNumber(value, "timeoutMs"),
    useSkills: readBoolean(value, "useSkills"),
    enableMcpTools: readBoolean(value, "enableMcpTools"),
    allowedTools: readStringArray(value, "allowedTools"),
    memory,
    checks,
  };
}

function validateMemoryConfig(value: unknown, source: string): MemoryConfig {
  if (!isRecord(value)) {
    throw new Error(`PI task field "memory" must be an object: ${source}`);
  }

  const entrypoint = readString(value, "entrypoint");
  if (
    entrypoint !== undefined &&
    entrypoint !== "repl" &&
    entrypoint !== "api"
  ) {
    throw new Error(
      `PI task field "memory.entrypoint" must be "repl" or "api": ${source}`,
    );
  }

  return {
    enabled: readBoolean(value, "enabled"),
    rootDir: readString(value, "rootDir"),
    sessionId: readString(value, "sessionId"),
    entrypoint,
    includeAgentInstructions: readBoolean(value, "includeAgentInstructions"),
    includeUserMemory: readBoolean(value, "includeUserMemory"),
    includeAutoMemory: readBoolean(value, "includeAutoMemory"),
    autoSave: readBoolean(value, "autoSave"),
    maxInjectedChars: readNumber(value, "maxInjectedChars"),
    instructionFilenames: readStringArray(value, "instructionFilenames"),
    fallbackInstructionFilenames: readStringArray(
      value,
      "fallbackInstructionFilenames",
    ),
  };
}

function validateChecks(value: unknown, source: string): PiHarnessCheck[] {
  if (!Array.isArray(value)) {
    throw new Error(`PI task field "checks" must be an array: ${source}`);
  }

  return value.map((check, index) => {
    if (!isRecord(check)) {
      throw new Error(`PI task check at index ${index} must be an object: ${source}`);
    }

    const type = readString(check, "type");
    if (type === "command") {
      const command = readString(check, "command");
      if (!command) {
        throw new Error(`command check missing "command" at index ${index}: ${source}`);
      }
      return {
        type,
        command,
        expectedExitCode: readNumber(check, "expectedExitCode"),
        timeoutMs: readNumber(check, "timeoutMs"),
      };
    }

    if (type === "file_exists") {
      const path = readString(check, "path");
      if (!path) {
        throw new Error(`file_exists check missing "path" at index ${index}: ${source}`);
      }
      return { type, path };
    }

    if (type === "contains") {
      const path = readString(check, "path");
      const text = readString(check, "text");
      if (!path || text === undefined) {
        throw new Error(`contains check missing "path" or "text" at index ${index}: ${source}`);
      }
      return { type, path, text };
    }

    if (type === "llm_judge") {
      const rubric = readString(check, "rubric");
      const minScore = readNumber(check, "minScore");
      if (!rubric || minScore === undefined) {
        throw new Error(`llm_judge check missing "rubric" or "minScore" at index ${index}: ${source}`);
      }
      return { type, rubric, minScore };
    }

    throw new Error(`Unsupported PI task check type "${type}" at index ${index}: ${source}`);
  });
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(
  value: Record<string, unknown>,
  key: string,
): string | undefined {
  const field = value[key];
  return typeof field === "string" ? field : undefined;
}

function readNumber(
  value: Record<string, unknown>,
  key: string,
): number | undefined {
  const field = value[key];
  return typeof field === "number" ? field : undefined;
}

function readBoolean(
  value: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const field = value[key];
  return typeof field === "boolean" ? field : undefined;
}

function readStringArray(
  value: Record<string, unknown>,
  key: string,
): string[] | undefined {
  const field = value[key];
  if (field === undefined) return undefined;
  if (!Array.isArray(field) || field.some((item) => typeof item !== "string")) {
    throw new Error(`PI task field "${key}" must be a string array.`);
  }
  return field;
}
