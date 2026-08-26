import { resolve } from "node:path";

export type A2ATaskStatus = "submitted" | "working" | "completed" | "failed";

export interface A2AAgentCard {
  name: string;
  displayName: string;
  description: string;
  inputModes: string[];
  outputArtifacts: string[];
}

export interface A2ATextPart {
  type: "text";
  text: string;
}

export interface A2AMessage {
  role: "user" | "agent";
  parts: A2ATextPart[];
}

export interface A2ATask {
  id: string;
  targetAgent: string;
  status: A2ATaskStatus;
  message: A2AMessage;
  context?: A2AMessage[];
  workspaceRoot: string;
  artifactDir: string;
  createdAt: string;
  updatedAt: string;
}

export interface A2AArtifact {
  name: string;
  path: string;
  mediaType: string;
}

export interface A2ATaskResult {
  taskId: string;
  agent: string;
  status: A2ATaskStatus;
  artifactDir: string;
  resultPath: string;
  artifacts: A2AArtifact[];
  output: string;
  error?: string;
}

export interface A2ASendTaskInput {
  agent: string;
  task: string;
  context?: string;
  workspaceRoot?: string;
}

export interface A2AAgentEndpoint {
  card: A2AAgentCard;
  sendTask(task: A2ATask): Promise<A2ATaskResult>;
}

export class A2AClient {
  constructor(private readonly endpoints: Record<string, A2AAgentEndpoint>) {}

  listAgentCards(): A2AAgentCard[] {
    return Object.values(this.endpoints).map((endpoint) => endpoint.card);
  }

  async sendTask(input: A2ASendTaskInput): Promise<A2ATaskResult> {
    const endpoint = this.endpoints[input.agent];
    if (!endpoint) {
      throw new Error(`A2A agent 不存在：${input.agent}`);
    }

    const now = new Date().toISOString();
    const workspaceRoot = resolve(input.workspaceRoot ?? process.cwd());
    const taskId = `${input.agent}-${Date.now()}`;
    const artifactDir = resolve(workspaceRoot, ".agent/a2a/tasks", taskId);
    const task: A2ATask = {
      id: taskId,
      targetAgent: input.agent,
      status: "submitted",
      message: {
        role: "user",
        parts: [{ type: "text", text: input.task }],
      },
      context: input.context
        ? [{ role: "user", parts: [{ type: "text", text: input.context }] }]
        : undefined,
      workspaceRoot,
      artifactDir,
      createdAt: now,
      updatedAt: now,
    };

    return endpoint.sendTask(task);
  }
}
