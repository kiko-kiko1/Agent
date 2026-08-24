import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { truncateForDiagnostic } from "./diagnostics.ts";

export type AgentTraceStatus = "running" | "success" | "failed";

export type AgentTraceStepType =
  | "run_start"
  | "skill_match"
  | "rag_injected"
  | "model_call"
  | "model_response"
  | "tool_call"
  | "permission_check"
  | "tool_result"
  | "tool_blocked"
  | "diagnostic_written"
  | "final_response"
  | "run_failed";

export interface TracingConfig {
  enabled?: boolean;
  dir?: string;
  maxDataChars?: number;
}

export interface AgentTraceStep {
  stepId: string;
  type: AgentTraceStepType;
  timestamp: string;
  durationMs?: number;
  data?: unknown;
}

export interface AgentRunTrace {
  runId: string;
  input: string;
  startedAt: string;
  endedAt?: string;
  status: AgentTraceStatus;
  steps: AgentTraceStep[];
}

export interface TraceWriteResult {
  jsonPath: string;
}

const DEFAULT_TRACING_CONFIG = {
  enabled: true,
  dir: ".agent/runs",
  maxDataChars: 8000,
} satisfies Required<TracingConfig>;

export class AgentTracer {
  readonly runId = randomUUID();
  readonly trace: AgentRunTrace;
  private config: Required<TracingConfig>;

  constructor(input: string, config: TracingConfig = {}) {
    this.config = {
      ...DEFAULT_TRACING_CONFIG,
      ...config,
    };
    this.trace = {
      runId: this.runId,
      input,
      startedAt: new Date().toISOString(),
      status: "running",
      steps: [],
    };
    this.addStep("run_start", { input });
  }

  get enabled(): boolean {
    return this.config.enabled;
  }

  addStep(
    type: AgentTraceStepType,
    data?: unknown,
    durationMs?: number,
  ): AgentTraceStep | undefined {
    if (!this.enabled) return undefined;

    const step: AgentTraceStep = {
      stepId: randomUUID(),
      type,
      timestamp: new Date().toISOString(),
      durationMs,
      data: truncateForDiagnostic(data, this.config.maxDataChars),
    };
    this.trace.steps.push(step);
    return step;
  }

  markSuccess(finalResponse?: string): void {
    this.trace.status = "success";
    this.trace.endedAt = new Date().toISOString();
    this.addStep("final_response", { finalResponse });
  }

  markFailed(error: unknown): void {
    this.trace.status = "failed";
    this.trace.endedAt = new Date().toISOString();
    this.addStep("run_failed", { error });
  }

  async flush(): Promise<TraceWriteResult | undefined> {
    if (!this.enabled) return undefined;

    const dir = resolve(process.cwd(), this.config.dir);
    await mkdir(dir, { recursive: true });

    const jsonPath = resolve(dir, `${this.runId}.json`);
    const content = JSON.stringify(this.trace, null, 2);

    await writeFile(jsonPath, content, "utf-8");
    await writeFile(resolve(dir, "latest.json"), content, "utf-8");

    return { jsonPath };
  }
}

export function nowMs(): number {
  return Date.now();
}

export function elapsedMs(startMs: number): number {
  return Date.now() - startMs;
}
