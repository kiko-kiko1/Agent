import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { listAgentCards } from "../multi-agent.ts";
import { ORCHESTRATOR_SYSTEM_PROMPT } from "../orchestrator-prompt.ts";
import { validatePiHarnessTask } from "./load-task.ts";
import { runPiHarnessTask } from "./runner.ts";
import type { PiHarnessTask } from "./types.ts";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 8787;
const MAX_BODY_BYTES = 1024 * 1024;
const RUN_ID_PATTERN = /^[a-zA-Z0-9._-]+$/;

const host = process.env.HOST ?? DEFAULT_HOST;
const port = Number.parseInt(process.env.PORT ?? String(DEFAULT_PORT), 10);

const server = createServer(async (request, response) => {
  try {
    await routeRequest(request, response);
  } catch (error) {
    if (error instanceof HttpError) {
      sendJson(response, error.statusCode, {
        error: error.code,
        message: error.message,
      });
      return;
    }

    sendJson(response, 500, {
      error: "internal_error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
});

server.listen(port, host, () => {
  console.log(`PI harness API listening on http://${host}:${port}`);
});

async function routeRequest(
  request: IncomingMessage,
  response: ServerResponse,
): Promise<void> {
  const url = new URL(request.url ?? "/", `http://${request.headers.host}`);
  const path = trimTrailingSlash(url.pathname);

  if (request.method === "GET" && path === "/health") {
    sendJson(response, 200, { status: "ok" });
    return;
  }

  if (request.method === "GET" && path === "/agents") {
    sendJson(response, 200, { agents: listAgentCards() });
    return;
  }

  if (request.method === "POST" && path === "/tasks") {
    const body = await readJsonBody(request);
    const task = normalizeHttpTask(body, "POST /tasks");
    const result = await runPiHarnessTask(task);
    sendJson(response, 200, result);
    return;
  }

  if (request.method === "GET" && path === "/runs/latest") {
    const workspaceRoot = readWorkspaceRoot(url);
    const resultPath = resolve(
      workspaceRoot,
      ".agent/pi-harness/latest-run.json",
    );
    const result = await readJsonFile(resultPath);
    sendJson(response, 200, result);
    return;
  }

  const resultMatch = path.match(/^\/runs\/([^/]+)$/);
  if (request.method === "GET" && resultMatch) {
    const workspaceRoot = readWorkspaceRoot(url);
    const runId = validateRunId(decodeURIComponent(resultMatch[1]));
    const resultPath = resolve(
      workspaceRoot,
      ".agent/pi-harness/runs",
      runId,
      "result.json",
    );
    const result = await readJsonFile(resultPath);
    sendJson(response, 200, result);
    return;
  }

  const markdownMatch = path.match(/^\/runs\/([^/]+)\/result$/);
  if (request.method === "GET" && markdownMatch) {
    const workspaceRoot = readWorkspaceRoot(url);
    const runId = validateRunId(decodeURIComponent(markdownMatch[1]));
    const resultPath = resolve(
      workspaceRoot,
      ".agent/pi-harness/runs",
      runId,
      "result.md",
    );
    const result = await readFile(resultPath, "utf-8");
    sendText(response, 200, result, "text/markdown; charset=utf-8");
    return;
  }

  if (
    path === "/tasks" ||
    path === "/agents" ||
    path === "/health" ||
    path === "/runs/latest" ||
    /^\/runs\/[^/]+(?:\/result)?$/.test(path)
  ) {
    sendJson(response, 405, {
      error: "method_not_allowed",
      message: `Unsupported method ${request.method ?? "UNKNOWN"} for ${path}`,
    });
    return;
  }

  sendJson(response, 404, {
    error: "not_found",
    message: `No route for ${request.method ?? "UNKNOWN"} ${path}`,
  });
}

function normalizeHttpTask(value: unknown, source: string): PiHarnessTask {
  if (!isRecord(value)) {
    throw new HttpError(400, "invalid_request", "Request body must be a JSON object.");
  }

  const id = typeof value.id === "string" && value.id.trim()
    ? value.id
    : `api-${Date.now()}`;
  const taskInput = {
    ...value,
    id,
    workspaceRoot:
      typeof value.workspaceRoot === "string" && value.workspaceRoot.trim()
        ? value.workspaceRoot
        : process.cwd(),
    systemPrompt:
      typeof value.systemPrompt === "string" && value.systemPrompt.trim()
        ? value.systemPrompt
        : ORCHESTRATOR_SYSTEM_PROMPT,
    useSkills:
      typeof value.useSkills === "boolean" ? value.useSkills : true,
    enableMcpTools:
      typeof value.enableMcpTools === "boolean" ? value.enableMcpTools : true,
    memory: normalizeHttpMemory(value.memory),
  };

  try {
    return validatePiHarnessTask(taskInput, source);
  } catch (error) {
    throw new HttpError(
      400,
      "invalid_task",
      error instanceof Error ? error.message : String(error),
    );
  }
}

function normalizeHttpMemory(value: unknown): Record<string, unknown> {
  if (value === undefined) {
    return {
      enabled: true,
      entrypoint: "api",
      sessionId: "api",
    };
  }

  if (!isRecord(value)) {
    throw new HttpError(
      400,
      "invalid_memory",
      'Request field "memory" must be an object.',
    );
  }

  return {
    ...value,
    entrypoint:
      typeof value.entrypoint === "string" ? value.entrypoint : "api",
    sessionId:
      typeof value.sessionId === "string" && value.sessionId.trim()
        ? value.sessionId
        : "api",
  };
}

async function readJsonBody(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buffer.byteLength;
    if (totalBytes > MAX_BODY_BYTES) {
      throw new HttpError(
        413,
        "payload_too_large",
        `Request body exceeds ${MAX_BODY_BYTES} bytes.`,
      );
    }
    chunks.push(buffer);
  }

  const raw = Buffer.concat(chunks).toString("utf-8").trim();
  if (!raw) {
    throw new HttpError(400, "invalid_json", "Request body is required.");
  }

  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new HttpError(
      400,
      "invalid_json",
      error instanceof Error ? error.message : String(error),
    );
  }
}

function readWorkspaceRoot(url: URL): string {
  return resolve(url.searchParams.get("workspaceRoot") ?? process.cwd());
}

function validateRunId(runId: string): string {
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new HttpError(400, "invalid_run_id", `Invalid runId: ${runId}`);
  }
  return runId;
}

async function readJsonFile(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf-8"));
  } catch (error) {
    const code = isNodeError(error) ? error.code : undefined;
    if (code === "ENOENT") {
      throw new HttpError(404, "not_found", `File not found: ${path}`);
    }
    throw error;
  }
}

function sendJson(
  response: ServerResponse,
  statusCode: number,
  value: unknown,
): void {
  sendText(
    response,
    statusCode,
    JSON.stringify(value, null, 2),
    "application/json; charset=utf-8",
  );
}

function sendText(
  response: ServerResponse,
  statusCode: number,
  value: string,
  contentType: string,
): void {
  response.writeHead(statusCode, {
    "content-type": contentType,
    "cache-control": "no-store",
  });
  response.end(value);
}

function trimTrailingSlash(path: string): string {
  return path.length > 1 ? path.replace(/\/+$/g, "") : path;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "HttpError";
  }
}
