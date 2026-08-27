import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { serializeError } from "../agent/diagnostics.ts";
import { runPiAgentTask } from "./adapter.ts";
import { runPiHarnessChecks } from "./evaluators.ts";
import type {
  PiHarnessCheckResult,
  PiHarnessRunResult,
  PiHarnessRunOptions,
  PiHarnessTask,
} from "./types.ts";

export async function runPiHarnessTask(
  task: PiHarnessTask,
  options: PiHarnessRunOptions = {},
): Promise<PiHarnessRunResult> {
  const startedAtMs = Date.now();
  const startedAt = new Date(startedAtMs).toISOString();
  const workspaceRoot = resolve(task.workspaceRoot ?? process.cwd());
  const runId = `${sanitizePathSegment(task.id)}-${startedAt
    .replace(/[:.]/g, "-")
    .replace("T", "_")
    .replace("Z", "")}`;
  const artifactDir = resolve(workspaceRoot, ".agent/pi-harness/runs", runId);
  const resultPath = `${artifactDir}/result.md`;

  await mkdir(artifactDir, { recursive: true });
  await writeJson(`${artifactDir}/task.json`, task);

  let output = "";
  let checks: PiHarnessCheckResult[] = [];
  let error: PiHarnessRunResult["error"] | undefined;
  let memory: PiHarnessRunResult["memory"] | undefined;
  let status: PiHarnessRunResult["status"] = "passed";

  const previousCwd = process.cwd();
  try {
    process.chdir(workspaceRoot);
    const adapterOutput = await withTimeout(
      runPiAgentTask({
        taskId: task.id,
        input: task.input,
        workspaceRoot,
        artifactDir,
        systemPrompt: task.systemPrompt,
        model: task.model,
        maxSteps: task.maxSteps,
        useSkills: task.useSkills,
        enableMcpTools: task.enableMcpTools,
        allowedTools: task.allowedTools,
        memory: task.memory,
        onChunk: options.onChunk,
      }),
      task.timeoutMs,
      `PI harness task timed out after ${task.timeoutMs}ms`,
    );

    output = adapterOutput.output;
    memory = adapterOutput.memory;
    await writeFile(`${artifactDir}/output.md`, output, "utf-8");
    await writeFile(resultPath, output, "utf-8");
    await writeJson(`${artifactDir}/messages.json`, adapterOutput.messages);
    await writeJson(
      `${artifactDir}/context-usage.json`,
      adapterOutput.contextUsage,
    );
    if (adapterOutput.memory) {
      await writeJson(`${artifactDir}/memory.json`, adapterOutput.memory);
    }

    checks = await runPiHarnessChecks({
      checks: task.checks ?? [],
      output,
      workspaceRoot,
      model: task.model,
    });
    if (checks.some((check) => !check.passed)) {
      status = "failed";
    }
  } catch (caught) {
    status = "error";
    error = serializeError(caught);
    output = error.message;
    await writeFile(`${artifactDir}/output.md`, output, "utf-8");
    await writeFile(resultPath, output, "utf-8");
  } finally {
    process.chdir(previousCwd);
  }

  const endedAtMs = Date.now();
  const result: PiHarnessRunResult = {
    runId,
    taskId: task.id,
    title: task.title,
    status,
    startedAt,
    endedAt: new Date(endedAtMs).toISOString(),
    durationMs: endedAtMs - startedAtMs,
    workspaceRoot,
    artifactDir,
    resultPath,
    output,
    checks,
    memory,
    error,
  };

  await writeJson(`${artifactDir}/result.json`, result);
  await writeJson(
    resolve(workspaceRoot, ".agent/pi-harness/latest-run.json"),
    result,
  );

  return result;
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number | undefined,
  message: string,
): Promise<T> {
  if (!timeoutMs) return promise;

  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  await writeFile(path, JSON.stringify(value, null, 2), "utf-8");
}

function sanitizePathSegment(value: string): string {
  return (
    value.replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "task"
  );
}
