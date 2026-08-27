import { exec } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { Agent } from "../agent.ts";
import type {
  PiHarnessCheck,
  PiHarnessCheckResult,
} from "./types.ts";

const execAsync = promisify(exec);

export async function runPiHarnessChecks(input: {
  checks: PiHarnessCheck[];
  output: string;
  workspaceRoot: string;
  model?: string;
}): Promise<PiHarnessCheckResult[]> {
  const results: PiHarnessCheckResult[] = [];

  for (const check of input.checks) {
    results.push(
      await runPiHarnessCheck({
        check,
        output: input.output,
        workspaceRoot: input.workspaceRoot,
        model: input.model,
      }),
    );
  }

  return results;
}

async function runPiHarnessCheck(input: {
  check: PiHarnessCheck;
  output: string;
  workspaceRoot: string;
  model?: string;
}): Promise<PiHarnessCheckResult> {
  const { check, workspaceRoot } = input;

  if (check.type === "file_exists") {
    const absPath = resolve(workspaceRoot, check.path);
    return {
      check,
      passed: existsSync(absPath),
      detail: absPath,
    };
  }

  if (check.type === "contains") {
    const absPath = resolve(workspaceRoot, check.path);
    const content = await readFile(absPath, "utf-8").catch(() => "");
    return {
      check,
      passed: content.includes(check.text),
      detail: check.path,
    };
  }

  if (check.type === "command") {
    const expectedExitCode = check.expectedExitCode ?? 0;
    try {
      const result = await execAsync(check.command, {
        cwd: workspaceRoot,
        timeout: check.timeoutMs,
      });
      return {
        check,
        passed: expectedExitCode === 0,
        detail: trimCommandOutput(result.stdout, result.stderr),
      };
    } catch (error) {
      const err = error as Error & {
        code?: number;
        stdout?: string;
        stderr?: string;
      };
      return {
        check,
        passed: err.code === expectedExitCode,
        detail: trimCommandOutput(err.stdout, err.stderr, err.message),
      };
    }
  }

  return runLlmJudgeCheck({
    check,
    output: input.output,
    workspaceRoot: input.workspaceRoot,
    model: input.model,
  });
}

async function runLlmJudgeCheck(input: {
  check: Extract<PiHarnessCheck, { type: "llm_judge" }>;
  output: string;
  workspaceRoot: string;
  model?: string;
}): Promise<PiHarnessCheckResult> {
  const judge = new Agent({
    model: input.model ?? "qwen2.5:latest",
    enableMcpTools: false,
    tools: [],
    maxSteps: 1,
    tracing: {
      enabled: true,
      dir: ".agent/pi-harness/judge-runs",
    },
    diagnostics: {
      enabled: true,
      dir: ".agent/pi-harness/judge-errors",
    },
  });
  judge.setSystemPrompt("你是严格的评测器，只返回 JSON，不输出 Markdown。");

  const raw = await judge.run(
    [
      `评分标准：${input.check.rubric}`,
      `最低通过分：${input.check.minScore}`,
      "",
      "被评测输出：",
      input.output,
      "",
      '返回格式：{"score":0-10,"reason":"..."}',
    ].join("\n"),
  );
  const jsonText = raw.match(/\{[\s\S]*\}/)?.[0] ?? raw;
  const parsed = JSON.parse(jsonText) as { score?: unknown; reason?: unknown };
  const score = typeof parsed.score === "number" ? parsed.score : 0;
  const reason = typeof parsed.reason === "string" ? parsed.reason : "";

  return {
    check: input.check,
    passed: score >= input.check.minScore,
    detail: `score=${score}; ${reason}`,
  };
}

function trimCommandOutput(
  stdout = "",
  stderr = "",
  fallback = "",
  maxChars = 6000,
): string {
  const text = [stdout, stderr, fallback].filter(Boolean).join("\n");
  if (text.length <= maxChars) return text || "命令无输出。";
  return `${text.slice(0, maxChars)}\n...[truncated ${text.length - maxChars} chars]`;
}
