import {
  END,
  MemoryGraphCheckpointer,
  START,
  StateGraph,
} from "./agent.ts";

interface WorkflowState {
  input: string;
  draft?: string;
  approved?: boolean;
  messages: string[];
}

const checkpointer = new MemoryGraphCheckpointer<WorkflowState>();

const graph = new StateGraph<WorkflowState>({
  checkpointer,
  reducers: {
    messages: (previous, next) => [...previous, ...next],
  },
})
  .addNode("draft", async (state) => {
    return {
      draft: `处理：${state.input}`,
      messages: ["draft 完成"],
    };
  })
  .addNode("review", async (state) => {
    return {
      approved: state.draft?.includes("处理") ?? false,
      messages: ["review 完成"],
    };
  })
  .addNode("revise", async () => {
    return {
      messages: ["revise 完成"],
    };
  })
  .addEdge(START, "draft")
  .addEdge("draft", "review")
  .addConditionalEdges(
    "review",
    (state) => (state.approved ? "done" : "needs_revision"),
    {
      done: END,
      needs_revision: "revise",
    },
  )
  .addEdge("revise", "review")
  .compile();

const events: string[] = [];

for await (const event of graph.stream(
  { input: "LangGraph 风格状态图", messages: [] },
  { threadId: "graph-smoke", maxSteps: 10 },
)) {
  events.push(event.type);
}

const checkpoint = await graph.loadLatestCheckpoint("graph-smoke");

console.log(
  JSON.stringify(
    {
      events,
      latestCheckpoint: checkpoint
        ? {
            nodeName: checkpoint.nodeName,
            step: checkpoint.step,
            state: checkpoint.state,
          }
        : undefined,
    },
    null,
    2,
  ),
);
