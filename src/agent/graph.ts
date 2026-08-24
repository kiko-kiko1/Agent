import { randomUUID } from "node:crypto";

export const START = "__start__";
export const END = "__end__";

export type GraphNodeName = string;
export type MaybePromise<T> = T | Promise<T>;
export type StateUpdate<State extends object> =
  | Partial<State>
  | void;

export type StateReducers<State extends object> = Partial<{
  [Key in keyof State]: (previous: State[Key], next: State[Key]) => State[Key];
}>;

export interface GraphNodeContext {
  nodeName: GraphNodeName;
  step: number;
  threadId?: string;
  configurable?: Record<string, unknown>;
}

export type GraphNode<State extends object> = (
  state: Readonly<State>,
  context: GraphNodeContext,
) => MaybePromise<StateUpdate<State>>;

export type ConditionalRoute = GraphNodeName | typeof END;

export type ConditionalRouter<State extends object> = (
  state: Readonly<State>,
  context: GraphNodeContext,
) => MaybePromise<ConditionalRoute>;

export interface InvokeOptions {
  threadId?: string;
  maxSteps?: number;
  configurable?: Record<string, unknown>;
}

export interface GraphCheckpoint<State extends object> {
  checkpointId: string;
  threadId: string;
  step: number;
  nodeName: GraphNodeName;
  state: State;
  createdAt: string;
}

export interface GraphCheckpointer<State extends object> {
  save(checkpoint: GraphCheckpoint<State>): MaybePromise<void>;
  loadLatest(threadId: string): MaybePromise<GraphCheckpoint<State> | undefined>;
}

export type GraphEvent<State extends object> =
  | {
      type: "node_start";
      step: number;
      nodeName: GraphNodeName;
      state: State;
    }
  | {
      type: "node_end";
      step: number;
      nodeName: GraphNodeName;
      update: Partial<State>;
      state: State;
    }
  | {
      type: "checkpoint";
      checkpoint: GraphCheckpoint<State>;
    }
  | {
      type: "end";
      step: number;
      state: State;
    };

interface ConditionalEdge<State extends object> {
  router: ConditionalRouter<State>;
  pathMap?: Record<string, GraphNodeName | typeof END>;
}

interface GraphSpec<State extends object> {
  nodes: Map<GraphNodeName, GraphNode<State>>;
  edges: Map<GraphNodeName, GraphNodeName[]>;
  conditionalEdges: Map<GraphNodeName, ConditionalEdge<State>>;
  reducers: StateReducers<State>;
  checkpointer?: GraphCheckpointer<State>;
}

export class MemoryGraphCheckpointer<State extends object>
  implements GraphCheckpointer<State>
{
  private checkpoints = new Map<string, GraphCheckpoint<State>[]>();

  async save(checkpoint: GraphCheckpoint<State>): Promise<void> {
    const existing = this.checkpoints.get(checkpoint.threadId) ?? [];
    existing.push(cloneCheckpoint(checkpoint));
    this.checkpoints.set(checkpoint.threadId, existing);
  }

  async loadLatest(
    threadId: string,
  ): Promise<GraphCheckpoint<State> | undefined> {
    const checkpoints = this.checkpoints.get(threadId);
    const latest = checkpoints?.[checkpoints.length - 1];
    return latest ? cloneCheckpoint(latest) : undefined;
  }

  list(threadId: string): GraphCheckpoint<State>[] {
    return (this.checkpoints.get(threadId) ?? []).map(cloneCheckpoint);
  }
}

export class StateGraph<State extends object> {
  private nodes = new Map<GraphNodeName, GraphNode<State>>();
  private edges = new Map<GraphNodeName, GraphNodeName[]>();
  private conditionalEdges = new Map<GraphNodeName, ConditionalEdge<State>>();
  private reducers: StateReducers<State>;
  private checkpointer?: GraphCheckpointer<State>;

  constructor(options: {
    reducers?: StateReducers<State>;
    checkpointer?: GraphCheckpointer<State>;
  } = {}) {
    this.reducers = options.reducers ?? {};
    this.checkpointer = options.checkpointer;
  }

  addNode(name: GraphNodeName, node: GraphNode<State>): this {
    if (name === START || name === END) {
      throw new Error(`${name} 是保留节点名，不能注册为普通节点。`);
    }

    if (this.nodes.has(name)) {
      throw new Error(`节点已存在：${name}`);
    }

    this.nodes.set(name, node);
    return this;
  }

  addEdge(from: GraphNodeName | typeof START, to: GraphNodeName | typeof END): this {
    this.assertKnownEndpoint(from, "from");
    this.assertKnownEndpoint(to, "to");

    const nextNodes = this.edges.get(from) ?? [];
    nextNodes.push(to);
    this.edges.set(from, nextNodes);
    return this;
  }

  addConditionalEdges(
    from: GraphNodeName,
    router: ConditionalRouter<State>,
    pathMap?: Record<string, GraphNodeName | typeof END>,
  ): this {
    this.assertKnownEndpoint(from, "from");
    if (this.conditionalEdges.has(from)) {
      throw new Error(`节点已存在条件边：${from}`);
    }

    if (pathMap) {
      for (const target of Object.values(pathMap)) {
        this.assertKnownEndpoint(target, "to");
      }
    }

    this.conditionalEdges.set(from, { router, pathMap });
    return this;
  }

  setEntryPoint(name: GraphNodeName): this {
    return this.addEdge(START, name);
  }

  setFinishPoint(name: GraphNodeName): this {
    return this.addEdge(name, END);
  }

  compile(): CompiledStateGraph<State> {
    const entryPoints = this.edges.get(START) ?? [];
    if (entryPoints.length !== 1) {
      throw new Error("图必须且只能有一个入口：请调用 setEntryPoint 或 addEdge(START, node)。");
    }

    return new CompiledStateGraph<State>({
      nodes: new Map(this.nodes),
      edges: cloneEdges(this.edges),
      conditionalEdges: new Map(this.conditionalEdges),
      reducers: { ...this.reducers },
      checkpointer: this.checkpointer,
    });
  }

  private assertKnownEndpoint(
    name: GraphNodeName | typeof START | typeof END,
    position: "from" | "to",
  ): void {
    if (name === START || name === END) return;
    if (!this.nodes.has(name)) {
      throw new Error(`未知${position === "from" ? "起点" : "终点"}节点：${name}`);
    }
  }
}

export class CompiledStateGraph<State extends object> {
  private spec: GraphSpec<State>;

  constructor(spec: GraphSpec<State>) {
    this.spec = spec;
  }

  async invoke(input: State, options: InvokeOptions = {}): Promise<State> {
    let finalState = input;

    for await (const event of this.stream(input, options)) {
      if (event.type === "end") {
        finalState = event.state;
      }
    }

    return finalState;
  }

  async *stream(
    input: State,
    options: InvokeOptions = {},
  ): AsyncGenerator<GraphEvent<State>, State> {
    const maxSteps = options.maxSteps ?? 50;
    const threadId = options.threadId;
    let state = cloneState(input);
    let currentNode = this.readEntryPoint();
    let step = 0;

    while (currentNode !== END) {
      if (step >= maxSteps) {
        throw new Error(`图执行超过最大步数：${maxSteps}`);
      }

      const node = this.spec.nodes.get(currentNode);
      if (!node) {
        throw new Error(`节点不存在：${currentNode}`);
      }

      const context: GraphNodeContext = {
        nodeName: currentNode,
        step,
        threadId,
        configurable: options.configurable,
      };

      yield {
        type: "node_start",
        step,
        nodeName: currentNode,
        state: cloneState(state),
      };

      const update = normalizeUpdate(await node(cloneState(state), context));
      state = mergeState(state, update, this.spec.reducers);

      yield {
        type: "node_end",
        step,
        nodeName: currentNode,
        update: cloneState(update),
        state: cloneState(state),
      };

      if (threadId && this.spec.checkpointer) {
        const checkpoint: GraphCheckpoint<State> = {
          checkpointId: randomUUID(),
          threadId,
          step,
          nodeName: currentNode,
          state: cloneState(state),
          createdAt: new Date().toISOString(),
        };
        await this.spec.checkpointer.save(checkpoint);
        yield { type: "checkpoint", checkpoint: cloneCheckpoint(checkpoint) };
      }

      currentNode = await this.resolveNextNode(currentNode, state, {
        nodeName: currentNode,
        step,
        threadId,
        configurable: options.configurable,
      });
      step++;
    }

    const output = cloneState(state);
    yield { type: "end", step, state: output };
    return output;
  }

  async loadLatestCheckpoint(
    threadId: string,
  ): Promise<GraphCheckpoint<State> | undefined> {
    return this.spec.checkpointer?.loadLatest(threadId);
  }

  private readEntryPoint(): GraphNodeName {
    const entryPoints = this.spec.edges.get(START) ?? [];
    const entryPoint = entryPoints[0];
    if (!entryPoint || entryPoint === END) {
      throw new Error("图入口无效。");
    }
    return entryPoint;
  }

  private async resolveNextNode(
    currentNode: GraphNodeName,
    state: State,
    context: GraphNodeContext,
  ): Promise<GraphNodeName | typeof END> {
    const conditionalEdge = this.spec.conditionalEdges.get(currentNode);
    if (conditionalEdge) {
      const route = await conditionalEdge.router(cloneState(state), context);
      const mappedRoute = conditionalEdge.pathMap?.[route] ?? route;
      this.assertKnownRuntimeTarget(mappedRoute);
      return mappedRoute;
    }

    const nextNodes = this.spec.edges.get(currentNode) ?? [];
    if (nextNodes.length === 0) return END;
    if (nextNodes.length > 1) {
      throw new Error(
        `节点 ${currentNode} 存在多个普通边。请使用 addConditionalEdges 明确路由。`,
      );
    }

    const nextNode = nextNodes[0];
    this.assertKnownRuntimeTarget(nextNode);
    return nextNode;
  }

  private assertKnownRuntimeTarget(name: GraphNodeName | typeof END): void {
    if (name === END) return;
    if (!this.spec.nodes.has(name)) {
      throw new Error(`路由到了未知节点：${name}`);
    }
  }
}

function mergeState<State extends object>(
  previous: State,
  update: Partial<State>,
  reducers: StateReducers<State>,
): State {
  const nextState = { ...previous };

  for (const [key, value] of Object.entries(update) as Array<
    [keyof State, State[keyof State]]
  >) {
    const reducer = reducers[key];
    if (reducer) {
      nextState[key] = reducer(previous[key], value);
    } else {
      nextState[key] = value;
    }
  }

  return nextState;
}

function normalizeUpdate<State extends object>(
  update: StateUpdate<State>,
): Partial<State> {
  return update ?? {};
}

function cloneState<State extends object>(state: State): State {
  return structuredClone(state);
}

function cloneCheckpoint<State extends object>(
  checkpoint: GraphCheckpoint<State>,
): GraphCheckpoint<State> {
  return structuredClone(checkpoint);
}

function cloneEdges(
  edges: Map<GraphNodeName, GraphNodeName[]>,
): Map<GraphNodeName, GraphNodeName[]> {
  return new Map([...edges.entries()].map(([key, value]) => [key, [...value]]));
}
