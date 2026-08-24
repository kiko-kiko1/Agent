import { loadPiHarnessTask } from "./load-task.ts";
import { runPiHarnessTask } from "./runner.ts";

const taskPaths = process.argv.slice(2);

if (taskPaths.length === 0) {
  console.error("Usage: tsx src/pi-harness/cli.ts <task.json> [...task.json]");
  process.exit(2);
}

const results = [];

for (const taskPath of taskPaths) {
  const task = await loadPiHarnessTask(taskPath);
  const result = await runPiHarnessTask(task);
  results.push(result);

  console.log(
    JSON.stringify(
      {
        taskId: result.taskId,
        status: result.status,
        durationMs: result.durationMs,
        artifactDir: result.artifactDir,
      },
      null,
      2,
    ),
  );
}

const hasFailure = results.some((result) => result.status !== "passed");
process.exit(hasFailure ? 1 : 0);
