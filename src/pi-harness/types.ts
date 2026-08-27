import type { MemoryConfig } from "../agent/memory.ts";

export interface PiHarnessTask {
  id: string;
  title?: string;
  input: string;
  workspaceRoot?: string;
  systemPrompt?: string;
  model?: string;
  maxSteps?: number;
  timeoutMs?: number;
  useSkills?: boolean;
  enableMcpTools?: boolean;
  allowedTools?: string[];
  memory?: MemoryConfig;
  checks?: PiHarnessCheck[];
}

export type PiHarnessCheck =
  | {
      type: "command";
      command: string;
      expectedExitCode?: number;
      timeoutMs?: number;
    }
  | {
      type: "file_exists";
      path: string;
    }
  | {
      type: "contains";
      path: string;
      text: string;
    }
  | {
      type: "llm_judge";
      rubric: string;
      minScore: number;
    };

export interface PiHarnessCheckResult {
  check: PiHarnessCheck;
  passed: boolean;
  detail: string;
}

export type PiHarnessRunStatus = "passed" | "failed" | "error";

export interface PiHarnessRunResult {
  runId: string;
  taskId: string;
  title?: string;
  status: PiHarnessRunStatus;
  startedAt: string;
  endedAt: string;
  durationMs: number;
  workspaceRoot: string;
  artifactDir: string;
  resultPath: string;
  output: string;
  checks: PiHarnessCheckResult[];
  memory?: {
    loadedFiles: string[];
    savedFiles: string[];
    warnings: string[];
  };
  error?: {
    name: string;
    message: string;
    stack?: string;
  };
}

export interface PiHarnessRunOptions {
  onChunk?: (chunk: string) => void;
}

export interface PiAgentAdapterInput {
  taskId?: string;
  input: string;
  workspaceRoot: string;
  artifactDir: string;
  systemPrompt?: string;
  model?: string;
  maxSteps?: number;
  useSkills?: boolean;
  enableMcpTools?: boolean;
  allowedTools?: string[];
  memory?: MemoryConfig;
  onChunk?: (chunk: string) => void;
}

export interface PiAgentAdapterOutput {
  output: string;
  messages: unknown[];
  contextUsage: unknown;
  memory?: {
    loadedFiles: string[];
    savedFiles: string[];
    warnings: string[];
  };
}
