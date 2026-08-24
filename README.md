# Agent

## LangGraph 风格状态图

项目提供轻量的 `StateGraph` 运行时，用于把 Agent、工具或普通函数编排成显式状态图。

核心能力：

- `START` / `END` 保留节点
- `addNode` 注册节点
- `addEdge` 注册普通边
- `addConditionalEdges` 注册条件路由
- `reducers` 合并节点返回的状态增量
- `compile().invoke(...)` 一次性执行
- `compile().stream(...)` 流式观察节点开始、结束、checkpoint 和结束事件
- `MemoryGraphCheckpointer` 内存 checkpoint

示例：

```ts
import { END, START, StateGraph } from "./src/agent.ts";

interface State {
  input: string;
  messages: string[];
  approved?: boolean;
}

const graph = new StateGraph<State>({
  reducers: {
    messages: (previous, next) => [...previous, ...next],
  },
})
  .addNode("draft", async (state) => ({
    messages: [`draft: ${state.input}`],
  }))
  .addNode("review", async () => ({
    approved: true,
    messages: ["review: approved"],
  }))
  .addEdge(START, "draft")
  .addEdge("draft", "review")
  .addConditionalEdges("review", (state) => (state.approved ? END : "draft"))
  .compile();

const result = await graph.invoke({ input: "hello", messages: [] });
```
