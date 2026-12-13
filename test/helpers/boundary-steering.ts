import assert from "node:assert/strict";
import * as acp from "@agentclientprotocol/sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { AssistantMessage, Context, Model, SimpleStreamOptions, ToolResultMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { createBridge, type BridgeSnapshot, type PendingCall } from "../../src/bridge.ts";
import { readConfig } from "../../src/config.ts";
import { SessionController } from "../../src/controller.ts";
import { ProviderRuntime, type SteeringQuarantineRecord } from "../../src/provider.ts";

export const initial: UserMessage = { role: "user", content: "controlled boundary owner", timestamp: 0 };
export const boundary = { role: "user", content: "steering while the original read is parked", steering: true, timestamp: 1 } satisfies UserMessage;
const tools = [{ name: "read", description: "Controlled OMP read", parameters: {
  type: "object", properties: { index: { type: "integer" } }, required: ["index"], additionalProperties: false,
} }];
const model: Model = { id: "controlled-boundary-model", name: "Controlled no-generation boundary", identity: { class: "unknown" }, compat: undefined,
  api: "omp-agy-acp", provider: "omp-agy", baseUrl: "acp://fixture", reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 400000, maxTokens: 8192 };
export const sessionId = "boundary-steering-host";
const confirmationMs = 60_000;

interface Flight {
  promise: Promise<acp.PromptResponse>;
  resolve(response: acp.PromptResponse): void;
  reject(reason?: unknown): void;
  prompt: acp.ContentBlock[];
}
interface BootstrapSeam {
  connection: acp.ClientConnection;
  update(notification: acp.SessionNotification): void;
}

/** A watchdog, not a success delay: real HTTP and ACP activity advances each test. */
export async function bounded<T>(work: Promise<T>, label: string): Promise<T> {
  const expired = Promise.withResolvers<never>();
  const timer = setTimeout(() => expired.reject(new Error(`${label} did not finish before the fixture watchdog`)), 2_000);
  try { return await Promise.race([work, expired.promise]); }
  finally { clearTimeout(timer); }
}

/** Only bootstrap/process ownership is substituted. ACP framing, controller/provider and authenticated HTTP MCP are real. */
export function createBoundaryFixture(catalogTools: Context["tools"] = tools) {
  const runtime = new ProviderRuntime({ ...readConfig({}), steeringConfirmationMs: confirmationMs });
  const records: SteeringQuarantineRecord[] = [];
  runtime.onUncertainSteering = record => { records.push(record); };
  const opened = Promise.withResolvers<SessionController>();
  const received = new Map<number, { promise: Promise<Flight>; resolve(flight: Flight): void }>();
  const flights: Flight[] = [];
  const rpcResults: Promise<unknown>[] = [];
  const completedIds: string[] = [];
  const dispatched: PendingCall[] = [];
  const begins: { phase: SessionController["phase"]; activeFlights: number; bridge: BridgeSnapshot }[] = [];
  const steeringAttempts: { phase: SessionController["phase"]; pendingCount: number }[] = [];
  let openings = 0;
  let controller: SessionController | undefined;
  let peer: acp.AgentConnection | undefined;
  let client: Client | undefined;
  const originalOpen = SessionController.open;
  SessionController.open = async (settings, catalog, callbacks = {}) => {
    openings++;
    // Keep observations scoped to fixture controllers, not production classes.
    controller = Reflect.construct(SessionController, [settings, callbacks]) as SessionController;
    const live = controller;
    const seam = live as unknown as BootstrapSeam;
    live.sessionId = "controlled-boundary-acp";
    live.bridge = await createBridge({
      hostname: "127.0.0.1", sourceAddress: "127.0.0.1", tools: catalog,
      onActivity() { live.wake(); },
      onFatal(error) { void live.fail(error); },
    });
    // Observe actual methods, forwarding unchanged arguments and their real results.
    const begin = live.begin.bind(live);
    live.begin = prompt => {
      begins.push({ phase: live.phase, activeFlights: live.activeFlights, bridge: live.bridge.snapshot() });
      begin(prompt);
    };
    const steer = live.steer.bind(live);
    live.steer = (prompt, receipt) => {
      steeringAttempts.push({ phase: live.phase, pendingCount: live.bridge.pendingCount });
      return steer(prompt, receipt);
    };
    const complete = live.bridge.complete.bind(live.bridge);
    live.bridge.complete = async (id, result) => { completedIds.push(id); await complete(id, result); };
    const takeNext = live.bridge.takeNext.bind(live.bridge);
    live.bridge.takeNext = () => { const call = takeNext(); if (call) dispatched.push(call); return call; };
    const toAgent = new TransformStream<Uint8Array, Uint8Array>();
    const toClient = new TransformStream<Uint8Array, Uint8Array>();
    peer = acp.agent({ name: "controlled-boundary-peer" })
      .onRequest(acp.methods.agent.session.prompt, ({ params }) => {
        const flight: Flight = { ...Promise.withResolvers<acp.PromptResponse>(), prompt: params.prompt };
        flights.push(flight);
        received.get(flights.length)?.resolve(flight);
        return flight.promise;
      })
      .onNotification(acp.methods.agent.session.cancel, () => {
        for (const flight of flights) flight.resolve({ stopReason: "cancelled" });
      })
      .connect(acp.ndJsonStream(toClient.writable, toAgent.readable));
    seam.connection = acp.client({ name: "controlled-boundary-host" })
      .onNotification(acp.methods.client.session.update, ({ params }) => seam.update(params))
      .connect(acp.ndJsonStream(toAgent.writable, toClient.readable));
    seam.update({ sessionId: live.sessionId, update: { sessionUpdate: "config_option_update", configOptions: [
      { id: "model", category: "model", name: "Model", type: "select", currentValue: model.id,
        options: [{ value: model.id, name: model.name }] },
    ] } });
    live.runner = { evidence: { version: "1.5.10", workers: [] }, async stop() {
      return { status: "stopped", generation: "no-generation", workers: [], errors: [] };
    } } as unknown as SessionController["runner"];
    client = new Client({ name: "boundary-mcp-peer", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(live.bridge.url), {
      requestInit: { headers: { Authorization: `Bearer ${live.bridge.token}` } },
      reconnectionOptions: { maxRetries: 0, initialReconnectionDelay: 1, maxReconnectionDelay: 1, reconnectionDelayGrowFactor: 1 },
    }));
    await client.listTools();
    live.phase = "idle";
    opened.resolve(live);
    return live;
  };
  async function waitFor(predicate: (live: SessionController) => boolean) {
    const deadline = new AbortController();
    try {
      await bounded((async () => {
        const live = await opened.promise;
        for (;;) {
          const version = live.version;
          if (predicate(live)) return;
          deadline.signal.throwIfAborted();
          await live.wait(version, deadline.signal);
        }
      })(), "Controller activity");
    } finally { deadline.abort(); }
  }
  function call(index: number) {
    const result = client!.callTool({ name: "read", arguments: { index } });
    // Observe revocation without converting the caller's real result into success.
    rpcResults.push(result.then(value => ({ value }), error => ({ error })));
    return result;
  }
  function toolResult(response: AssistantMessage, text: string): ToolResultMessage {
    const call = response.content.find(block => block.type === "toolCall");
    assert(call?.type === "toolCall", "Provider did not dispatch the expected real MCP call");
    return { role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text }], isError: false, timestamp: 2 };
  }
  function stream(messages: Context["messages"], signal?: AbortSignal, liveSteering?: SimpleStreamOptions["liveSteering"]) {
    return runtime.stream(model, { messages, tools: catalogTools }, { sessionId, signal, liveSteering }).result();
  }
  function waitForPrompt(number: number) {
    const flight = flights[number - 1];
    if (flight) return Promise.resolve(flight);
    const waiter = received.get(number) ?? Promise.withResolvers<Flight>();
    received.set(number, waiter);
    return bounded(waiter.promise, `ACP prompt ${number}`);
  }
  async function start(liveSteering?: SimpleStreamOptions["liveSteering"]) {
    const firstResponse = stream([initial], undefined, liveSteering);
    const owner = await waitForPrompt(1);
    const original = call(1);
    const first = await bounded(firstResponse, "Original MCP handoff");
    assert.equal(first.stopReason, "toolUse");
    assert.deepEqual(dispatched.map(call => call.arguments), [{ index: 1 }]);
    const result = toolResult(first, "original actual OMP result");
    return { owner, first, result, original };
  }
  return {
    runtime, records, flights, begins, steeringAttempts, completedIds, dispatched, start, stream, call, waitFor, toolResult, waitForPrompt,
    get openings() { return openings; },
    get controller() { return controller!; },
    get peer() { return peer!; },
    async close() {
      try {
        await runtime.stop("Boundary steering fixture cleanup");
        // Also dispose a partially initialized fixture if opening failed.
        await controller?.stop(new Error("Boundary steering bootstrap cleanup"));
        for (const flight of flights) flight.resolve({ stopReason: "cancelled" });
        peer?.close();
        await client?.close();
        await Promise.all(rpcResults);
      } finally { SessionController.open = originalOpen; }
    },
  };
}