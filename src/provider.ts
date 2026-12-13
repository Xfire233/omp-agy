import { createHash } from "node:crypto";
import {
  createAssistantMessageEventStream,
  type Api, type AssistantMessage, type AssistantMessageEventStream, type Context, type LiveSteerClaim,
  type DeveloperMessage, type Model, type SimpleStreamOptions, type ToolCall, type ToolResultMessage, type UserMessage,
} from "@oh-my-pi/pi-ai";
import type { ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import Ajv from "ajv";
import { assertJsonValue, type ToolDefinition } from "./catalog.ts";
import { ActivationCleanupError, SessionController, type ModelDiscovery, type ControllerEvent } from "./controller.ts";
import { ContextLedger, canonical, encodeMessages, messageKey, steeringText, validateMessages, type HostContextImageMessage } from "./ledger.ts";
import type { AgyConfig } from "./config.ts";
import type { TrustedResult } from "./results.ts";
import { normalizeOmpSystemPrompt, resetRunner, type RunnerResetReport } from "./runner.ts";
import { encodeHostToolResult } from "./provenance.ts";
import type { CatalogProbe } from "./compatibility.ts";
import { ContextLimitError, resolveContextWindow } from "./context-limits.ts";
import { thinkingMetadata } from "./thinking.ts";
import { discoveryConfig, ThinkingSelectionError } from "./protocol.ts";
import { debugEvent, type DebugObserver } from "./debug.ts";

export const PROVIDER_ID = "omp-agy";
export const API_ID = "omp-agy-acp";
export const SYSTEM_PROMPT_BOUNDARY = "D04: standalone context.systemPrompt is not sent. Child role, spawn and title instructions present only there are NOT supported. Compaction retains user-message instructions but loses its separate system semantics. Mounted MCP xd:// route catalogs and server instructions are also omitted when only present in that system prompt. Configure auxiliary/role providers in OMP explicitly; omp-agy never modifies them.";

// omp-agy has no built-in catalog policy. Mirror the custom-provider default
// without importing a second copy of the host's native renderer. A different
// projection must fail strict history comparison, never excuse arbitrary loss.
const DEFAULT_IMAGE_COUNT = 5;

interface InputAttempt {
  sessionId: string | undefined;
  currentInput: string[];
  inputs: Set<string>;
}

export interface SteeringQuarantineRecord {
  version: 1;
  sessionId?: string;
  messages: readonly (UserMessage | DeveloperMessage)[];
  reason: string;
  recordedAt: number;
}

/** Persisted history is untrusted data, not a cast back to provider messages. */
export const isSteeringQuarantineRecord = new Ajv().compile<SteeringQuarantineRecord>({
  type: "object", required: ["version", "messages", "reason", "recordedAt"],
  properties: {
    version: { const: 1 }, sessionId: { type: "string" }, reason: { type: "string" }, recordedAt: { type: "number" },
    messages: { type: "array", minItems: 1, items: {
      type: "object", required: ["role", "content", "timestamp"],
      properties: {
        role: { enum: ["user", "developer"] }, timestamp: { type: "number" },
        content: { anyOf: [{ type: "string" }, { type: "array", items: { anyOf: [
          { type: "object", required: ["type", "text"], properties: { type: { const: "text" }, text: { type: "string" } } },
          { type: "object", required: ["type", "data", "mimeType"], properties: { type: { const: "image" }, data: { type: "string" }, mimeType: { type: "string" } } },
        ] } }] },
      },
    } },
  },
});
const steeringIdentity = (message: UserMessage | DeveloperMessage): string => canonical({ timestamp: message.timestamp, message: messageKey(message) });

export interface DiscoveredContextWindows {
  readonly version: string;
  readonly get: (modelId: string) => number | undefined;
}

function contextCatalogIdentity({ runner, profile, instructions, allowedModels }: AgyConfig): string {
  // The requested budget is deliberately excluded: clamp raw capacity again at admission.
  return canonical({ runner, profile, instructions, allowedModels });
}

function trustedContextWindow(windows: ReadonlyMap<string, number> | undefined, modelId: string): number | undefined {
  const window = windows?.get(modelId);
  return window !== undefined && Number.isSafeInteger(window) && window > 0 ? window : undefined;
}

function contextBudget(version: string, modelId: string, requested: number | undefined, capacity: number | undefined): number {
  if (capacity === undefined) return resolveContextWindow(version, modelId, requested);
  if (requested === undefined) return capacity;
  if (!Number.isSafeInteger(requested) || requested <= 0) {
    throw new ContextLimitError("AGY contextWindow / OMP_AGY_CONTEXT_WINDOW must be a positive safe integer; no prompt was submitted.");
  }
  return Math.min(requested, capacity);
}

/** Live status ownership only; discovery evidence and stopped activations are absent. */
export interface ProviderDisplayState {
  generation: number;
  sessionId?: string;
  modelId?: string;
  phase: "idle" | "active";
  contextUsage?: Readonly<{ used: number; size: number }>;
}

type ProviderOperation = "stream" | "discovery" | "profile" | "reset";

/** Current admission state only: no session, tool, input or error details. */
export type ProviderLoginBlocker =
  | { kind: "account_login" | "cleanup_failed" | "cleanup_in_progress" | "pending_tool" }
  | { kind: "provider_operation"; operation: ProviderOperation }
  | { kind: "auxiliary_activations" | "deferred_input"; count: number }
  | { kind: "controller_phase"; phase: "starting" | "active" };

const LOGIN_CLEANUP_FAILED = "AGY cleanup was not confirmed. Use /agy-reset for verified recovery before retrying; no login was started.";

const PROVIDER_OPERATION_LABEL: Record<ProviderOperation, string> = {
  stream: "A provider request is still running",
  discovery: "Model discovery is still running",
  profile: "A profile change is still running",
  reset: "Verified recovery is still running",
};

/** All mutable state is factory-local. Prepared child factories construct a new instance. */
export class ProviderRuntime {
  private controller?: SessionController;
  private ledger = new ContextLedger();
  private binding?: string;
  private ompSystemPromptDigest?: string;
  private ompSystemPromptDeferred = false;
  private accountLogin = false;
  // Missing identity is a stable, runtime-local direct-call bucket. The production
  // router still requires a real host session ID before reaching this runtime.
  private dirtyInputs = new Map<string | undefined, Set<string>>();
  private steeringQuarantine = new Map<string | undefined, Set<string>>();
  private invalidSteeringQuarantine = new Set<string | undefined>();
  private inputOwner?: InputAttempt;
  private cleanupBlocked?: ActivationCleanupError;
  private systemDiagnosticShown = false;
  private invocations = 0;
  private rebuilds = 0;
  private lastDiscovery?: ModelDiscovery & { contextWindows?: DiscoveredContextWindows; identity: string };
  private diagnostics: string[] = [];
  private expectedTool?: { id: string; name: string; arguments: Record<string, unknown> };
  private deferredInput: (UserMessage | DeveloperMessage)[] = [];
  private auxiliaries = new Set<ProviderRuntime>();
  private auxiliaryOwner?: ProviderRuntime;
  private operation?: { abort: AbortController; done: Promise<void>; kind: ProviderOperation };
  private stopBarrier?: Promise<void>;
  private epoch = 0;
  onDiagnostic?: (message: string) => void;
  getPublishedContextWindows?: (version: string) => DiscoveredContextWindows | undefined;
  onFreshActivation?: (controller: SessionController, id: string, signal: AbortSignal) => Promise<void>;
  onCompatibilityError?: (error: unknown) => void;
  catalogProbe?: CatalogProbe;
  onUncertainSteering?: (record: SteeringQuarantineRecord) => void;
  resultForTool?: (toolName: string, result: ToolResultMessage) => TrustedResult;
  debug?: DebugObserver;

  constructor(public config: AgyConfig) {}
  private get busy(): boolean { return !!this.operation || this.accountLogin; }

  private clearActivation(): void {
    this.controller = undefined;
    this.expectedTool = undefined; this.deferredInput = []; this.inputOwner = undefined;
    this.binding = undefined; this.ompSystemPromptDigest = undefined; this.ompSystemPromptDeferred = false;
    this.ledger.clear();
  }

  private async stopController(controller: SessionController | undefined, reason: unknown): Promise<void> {
    if (!controller) return;
    try {
      await controller.stop(reason instanceof Error ? reason : new Error(String(reason)));
      if (controller.phase !== "stopped" || controller.cleanup?.status === "cleanup_failed") {
        throw controller.failure ?? new Error(`Stop settled without verified cleanup (${controller.phase})`);
      }
    } catch (error) {
      const failure = error instanceof ActivationCleanupError ? error :
        new ActivationCleanupError(controller.cleanup, error instanceof Error ? error.message : String(error));
      this.cleanupBlocked ??= failure;
      throw failure;
    }
  }
  /** Only invalid active-branch records block all admission. Exact UNKNOWN inputs
   * remain fenced across tree navigation, pending-queue restoration and reloads. */
  syncSteeringQuarantine(records: readonly unknown[], currentSessionId?: string, historicalRecords: readonly unknown[] = []): boolean {
    const owner = this.auxiliaryOwner ?? this;
    let valid = true;
    for (const record of records) {
      if (!isSteeringQuarantineRecord(record)) { valid = false; continue; }
      owner.rememberSteeringQuarantine(record, currentSessionId);
    }
    for (const record of historicalRecords) {
      if (isSteeringQuarantineRecord(record)) owner.rememberSteeringQuarantine(record, currentSessionId);
    }
    if (valid) owner.invalidSteeringQuarantine.delete(currentSessionId);
    else owner.invalidSteeringQuarantine.add(currentSessionId);
    return valid;
  }
  private rememberSteeringQuarantine(record: SteeringQuarantineRecord, sessionId: string | undefined): void {
    let identities = this.steeringQuarantine.get(sessionId);
    if (!identities) this.steeringQuarantine.set(sessionId, identities = new Set());
    for (const message of record.messages) identities.add(steeringIdentity(message));
  }
  private isQuarantined(sessionId: string | undefined, message: UserMessage | DeveloperMessage): boolean {
    return (this.auxiliaryOwner ?? this).steeringQuarantine.get(sessionId)?.has(steeringIdentity(message)) ?? false;
  }
  private quarantineSteering(sessionId: string | undefined, messages: readonly (UserMessage | DeveloperMessage)[], error: Error): void {
    const owner = this.auxiliaryOwner ?? this;
    const record: SteeringQuarantineRecord = { version: 1, sessionId, messages: structuredClone(messages), reason: error.message, recordedAt: Date.now() };
    // Fence synchronously before notifying the host. Missing/failed persistence,
    // navigation and settled operations never authorize replay of this identity.
    owner.rememberSteeringQuarantine(record, sessionId);
    owner.onUncertainSteering?.(record);
    owner.diagnostic("Native steering receipt is unknown, not delivered. The exact sent input is quarantined from AGY. OMP may restore its pending entry; clear that entry manually, then submit fresh explicit input. Historical unknown input remains excluded from AGY rebuilds.");
  }
  private diagnostic(message: string): void {
    this.diagnostics.push(message);
    if (this.diagnostics.length > 12) this.diagnostics.shift();
    this.onDiagnostic?.(message);
  }
  private markDirty(attempt: InputAttempt | undefined): void {
    if (!attempt) return;
    let inputs = this.dirtyInputs.get(attempt.sessionId);
    if (!inputs) this.dirtyInputs.set(attempt.sessionId, inputs = new Set());
    for (const input of attempt.inputs) inputs.add(input);
  }
  get discoveredContextWindows(): DiscoveredContextWindows | undefined {
    return this.lastDiscovery?.contextWindows && this.lastDiscovery.identity === contextCatalogIdentity(this.config)
      ? this.lastDiscovery.contextWindows : undefined;
  }
  async discover(parentSignal?: AbortSignal): Promise<ProviderModelConfig[]> {
    parentSignal?.throwIfAborted();
    while (this.stopBarrier) await this.stopBarrier;
    if (this.busy || this.auxiliaries.size || this.controller?.phase === "active") throw new Error("Model discovery requires an idle provider boundary; no active task is cancelled implicitly");
    if (this.cleanupBlocked) throw this.cleanupBlocked;
    if (this.controller?.phase === "cleanup_failed") throw this.controller.failure;
    const config = this.config;
    const identity = contextCatalogIdentity(config);
    const done = Promise.withResolvers<void>();
    const operation = { abort: new AbortController(), done: done.promise, kind: "discovery" as const };
    this.operation = operation; this.epoch++;
    const signal = parentSignal ? AbortSignal.any([operation.abort.signal, parentSignal]) : operation.abort.signal;
    let controller: SessionController | undefined;
    try {
      if (this.controller) await this.stopController(this.controller, "Explicit live model rediscovery");
      this.clearActivation();
      signal.throwIfAborted();
      controller = await SessionController.open(discoveryConfig(config), [], { debug: this.debug, observeModelWindows: true }, signal);
      this.controller = controller;
      signal.throwIfAborted();
      const discovery: ModelDiscovery = { models: await controller.discoverModelOptions(), images: !!controller.capabilities.image, evidence: {} };
      signal.throwIfAborted();
      const version = controller.runner.evidence.version;
      // Snapshot before teardown; only exact IDs in this discovery can be published or remembered.
      // An unprobed producer cannot supply portable evidence for a later activation.
      const liveWindows = controller.modelContextWindows;
      const windows = liveWindows?.size && version && version !== "not probed" ? new Map<string, number>() : undefined;
      if (windows) {
        for (const { id } of discovery.models) {
          const capacity = trustedContextWindow(liveWindows, id);
          if (capacity !== undefined) windows.set(id, capacity);
        }
      }
      await this.stopController(controller, "Live model discovery complete");
      this.clearActivation();
      signal.throwIfAborted();
      discovery.evidence = controller.snapshot();
      const requested = config.contextWindow;
      const models: ProviderModelConfig[] = [];
      let adjustments = 0;
      for (const model of discovery.models) {
        const contextWindow = contextBudget(version, model.id, requested, windows?.get(model.id));
        if (requested !== undefined && contextWindow < requested && ++adjustments <= 8) {
          this.diagnostic(`AGY context budget for ${JSON.stringify(model.id.slice(0, 128))} (CLI ${JSON.stringify(version.slice(0, 128))}): requested ${requested} clamped to known ceiling ${contextWindow}.`);
        }
        models.push({ id: model.id, name: `${model.name} (AGY ACP)`,
          ...thinkingMetadata(model.thinking), input: discovery.images ? ["text", "image"] : ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow, maxTokens: config.maxTokens });
      }
      if (adjustments > 8) this.diagnostic(`AGY context budgets: ${adjustments - 8} additional clamped live models; only the first 8 details are shown.`);
      if (!models.length) throw new Error("No models were advertised by this live AGY configuration. No fallback model was registered.");
      const contextWindows = windows?.size ? Object.freeze({ version, get: (modelId: string) => windows.get(modelId) }) : undefined;
      this.lastDiscovery = { ...discovery, contextWindows, identity };
      this.catalogProbe = { version, selector: controller.selectorMode, images: discovery.images };
      return models;
    } catch (error) {
      if (error instanceof ActivationCleanupError) this.cleanupBlocked ??= error;
      if (controller && this.controller === controller) {
        await this.stopController(controller, error);
        this.clearActivation();
      }
      throw error;
    } finally {
      if (this.operation === operation) this.operation = undefined; done.resolve();
    }
  }
  /** Attest host-owned image history before OMP applies per-request image caps. */
  captureContextImages(messages: readonly HostContextImageMessage[]): void {
    this.ledger.captureContextImages(messages);
  }
  displayState(): ProviderDisplayState | undefined {
    const controller = this.controller;
    if (!this.binding || !controller || (controller.phase !== "idle" && controller.phase !== "active")) return undefined;
    return { generation: this.epoch, sessionId: this.inputOwner?.sessionId, modelId: controller.selectedModel,
      phase: controller.phase, contextUsage: controller.contextUsage };
  }
  snapshot(): Record<string, unknown> {
    return { type: "omp-agy-status", providerInvocations: this.invocations, rebuilds: this.rebuilds,
      busy: this.busy, auxiliaryActivations: this.auxiliaries.size, requiresNewInput: this.dirtyInputs.size > 0,
      ...this.lastDiscovery?.evidence, ...this.controller?.snapshot(), advertisedModels: this.controller?.models ?? this.lastDiscovery?.models ?? [],
      diagnostics: [...this.diagnostics], profile: this.config.profile, loginBlockers: this.loginBlockers(),
      phase: this.cleanupBlocked ? "cleanup_failed" : this.stopBarrier ? "stopping" : this.controller?.phase ?? "stopped",
      ...(this.cleanupBlocked ? { failure: this.cleanupBlocked.message } : {}) };
  }
  stop(reason: string, dirty = true): Promise<void> {
    if (dirty && (this.controller?.phase === "active" || this.operation?.kind === "stream" || this.expectedTool || this.deferredInput.length)) {
      this.markDirty(this.inputOwner);
    }
    if (this.stopBarrier) return this.stopBarrier;
    // Publish the barrier before abort listeners run; they can synchronously
    // request another stream or stop. No auxiliary can join this epoch afterward.
    this.epoch++;
    const operation = this.operation;
    const controller = this.controller;
    const auxiliaries = [...this.auxiliaries];
    const auxiliaryStops: Promise<void>[] = [];
    const barrier = Promise.resolve().then(async () => {
      const results = await Promise.allSettled([
        ...auxiliaryStops,
        (async () => {
          try { await this.stopController(controller, reason); }
          finally { await operation?.done; }
          // A successful consumer teardown may have retired a controller that
          // cold-opened after the stop started. Failures stay latched instead.
          if (!this.controller || this.controller === controller) this.clearActivation();
        })(),
      ]);
      const rejected = results.find(result => result.status === "rejected");
      if (rejected) {
        const reason: unknown = rejected.reason;
        this.cleanupBlocked ??= reason instanceof ActivationCleanupError ? reason :
          new ActivationCleanupError(undefined, reason instanceof Error ? reason.message : String(reason));
      }
      if (this.cleanupBlocked) throw this.cleanupBlocked;
    }).finally(() => { if (this.stopBarrier === barrier) this.stopBarrier = undefined; });
    this.stopBarrier = barrier;
    operation?.abort.abort(new DOMException(reason, "AbortError"));
    for (const auxiliary of auxiliaries) auxiliaryStops.push(auxiliary.stop(reason, dirty));
    return barrier;
  }
  async reset(): Promise<RunnerResetReport> {
    const phase = this.controller?.phase;
    if (this.stopBarrier || this.busy || this.auxiliaries.size || phase === "active" || phase === "starting" ||
      (phase === "stopping" && !this.cleanupBlocked)) throw new Error("AGY reset requires host idle; stop outstanding work first");
    const done = Promise.withResolvers<void>();
    const operation = { abort: new AbortController(), done: done.promise, kind: "reset" as const };
    this.operation = operation; this.epoch++;
    try {
      if (phase === "idle" || phase === "stopping") {
        // Runner recovery may verify an unconfirmed controller stop. Only the
        // successful reset below releases its recorded cleanup failure.
        await this.stopController(this.controller, "Explicit verified AGY recovery").catch(() => {});
      }
      operation.abort.signal.throwIfAborted();
      const report = await resetRunner(this.config.runner);
      operation.abort.signal.throwIfAborted();
      // Runner recovery has verified ownership and absence of live workers. It
      // alone can release the cleanup fence; dirty input identities remain fenced.
      this.cleanupBlocked = undefined; this.clearActivation();
      return report;
    } finally {
      if (this.operation === operation) this.operation = undefined; done.resolve();
    }
  }
  loginBlockers(): ProviderLoginBlocker[] {
    const blockers: ProviderLoginBlocker[] = [];
    const phase = this.controller?.phase;
    if (this.accountLogin) blockers.push({ kind: "account_login" });
    if (this.cleanupBlocked || phase === "cleanup_failed" || this.controller?.cleanup?.status === "cleanup_failed") blockers.push({ kind: "cleanup_failed" });
    if (this.stopBarrier || (phase === "stopping" && !this.cleanupBlocked)) blockers.push({ kind: "cleanup_in_progress" });
    // An autonomous controller failure can finish between provider consumers.
    // Its revoked MCP handoff is no longer pending once cleanup is verified.
    if (phase !== "stopped") {
      if (this.expectedTool || ((phase === "active" || phase === "idle") && this.controller?.bridge?.pendingCount)) blockers.push({ kind: "pending_tool" });
      if (this.deferredInput.length) blockers.push({ kind: "deferred_input", count: this.deferredInput.length });
    }
    if (this.operation) blockers.push({ kind: "provider_operation", operation: this.operation.kind });
    if (this.auxiliaries.size) blockers.push({ kind: "auxiliary_activations", count: this.auxiliaries.size });
    if (phase === "starting" || phase === "active") blockers.push({ kind: "controller_phase", phase });
    return blockers;
  }

  assertLoginIdle(): void {
    const [blocker] = this.loginBlockers();
    if (!blocker) return;
    switch (blocker.kind) {
      case "account_login": throw new Error("An AGY account login is already in progress. Close that terminal before retrying.");
      case "cleanup_failed": throw new Error(LOGIN_CLEANUP_FAILED);
      case "cleanup_in_progress": throw new Error("AGY cleanup is in progress. Wait for it to finish before retrying account login.");
      case "pending_tool": throw new Error("AGY has a pending MCP tool result. Let the task finish or use /agy-stop before retrying account login.");
      case "deferred_input": throw new Error("AGY has deferred input. Let it finish or use /agy-stop before retrying account login.");
      case "provider_operation": throw new Error(`${PROVIDER_OPERATION_LABEL[blocker.operation]}. Wait for it to finish before retrying account login.`);
      case "auxiliary_activations": throw new Error("AGY compaction work or its cleanup is still running. Wait for it to finish or use /agy-stop before retrying account login.");
      case "controller_phase": throw new Error(`An AGY activation is still ${blocker.phase === "starting" ? "starting" : "running"}. Wait for it to finish or use /agy-stop before retrying account login.`);
    }
  }

  async withAccountLogin<T>(open: () => Promise<T>): Promise<T> {
    while (this.stopBarrier && !this.accountLogin && !this.cleanupBlocked) {
      // An already-requested stop is safe to join, but it grants no admission:
      // the runtime must still be idle and cleanup confirmed afterward.
      await this.stopBarrier.catch(() => {});
    }
    this.assertLoginIdle();
    this.accountLogin = true; this.epoch++;
    try {
      if (this.controller?.phase === "stopped" && (this.expectedTool || this.deferredInput.length)) this.markDirty(this.inputOwner);
      await this.stopController(this.controller, "Closing idle AGY session before explicit account switch").catch(() => {
        throw new Error(LOGIN_CLEANUP_FAILED);
      });
      this.clearActivation(); this.lastDiscovery = undefined;
      this.catalogProbe = undefined;
      // Quarantine and already-attempted input identities survive account changes.
      return await open();
    } finally { this.accountLogin = false; }
  }

  async setProfile(profile: AgyConfig["profile"]): Promise<void> {
    if (this.stopBarrier || this.busy || this.auxiliaries.size || this.controller?.phase === "active" || this.controller?.phase === "stopping") throw new Error("Profile changes require host idle; use /agy-stop to cancel outstanding work first");
    if (this.cleanupBlocked) throw this.cleanupBlocked;
    const done = Promise.withResolvers<void>();
    const operation = { abort: new AbortController(), done: done.promise, kind: "profile" as const };
    this.operation = operation; this.epoch++;
    try {
      // Own cleanup directly: runtime.stop would capture this operation and wait
      // for its done promise, creating a self-wait. External stop may still abort
      // this reservation and await it before releasing its own barrier.
      await this.stopController(this.controller, "Explicit AGY profile change");
      this.clearActivation();
      operation.abort.signal.throwIfAborted();
      this.config = { ...this.config, profile };
    } finally {
      if (this.operation === operation) this.operation = undefined; done.resolve();
    }
  }

  stream(model: Model<Api>, context: Context, options: SimpleStreamOptions = {}): AssistantMessageEventStream {
    // OMP 18.13.1 supplies this canonical operation classification to both
    // parallel portable summary calls, including for non-Codex providers.
    // Never infer an auxiliary from prompt text or an empty tool catalog.
    let refusal: Error | undefined;
    if (!this.auxiliaryOwner && options.codexCompaction?.implementation === "responses") {
      if (this.cleanupBlocked || this.controller?.phase === "cleanup_failed") {
        refusal = new Error("cleanup_failed: AGY cleanup was not confirmed; use /agy-reset before retrying compaction.");
      } else if (this.stopBarrier || this.controller?.phase === "stopping") {
        refusal = new Error("AGY cleanup is in progress; no compaction request was started.");
      } else if (this.accountLogin || (this.operation && this.operation.kind !== "stream")) {
        refusal = new Error("AGY cannot start compaction during account login, discovery, profile changes or recovery.");
      } else {
        const auxiliary = new ProviderRuntime({ ...this.config });
        auxiliary.auxiliaryOwner = this;
        auxiliary.onDiagnostic = message => this.diagnostic(message);
        auxiliary.resultForTool = this.resultForTool;
        auxiliary.debug = this.debug;
        this.auxiliaries.add(auxiliary);
        return auxiliary.stream(model, context, options);
      }
    }
    const stream = createAssistantMessageEventStream();
    const message: AssistantMessage = { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id,
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: "stop", timestamp: Date.now() };
    stream.push({ type: "start", partial: message });
    const work = refusal ? Promise.reject(refusal) : this.run(model, context, options, stream, message);
    void work.catch(error => {
      message.stopReason = options.signal?.aborted || message.stopReason === "aborted" ? "aborted" : "error";
      message.errorMessage = error instanceof Error ? error.message : String(error);
      debugEvent(this.debug, "omp.provider.output", message, { ompSessionId: options.sessionId, activationGeneration: this.controller?.runner?.evidence.generation, acpSessionId: this.controller?.sessionId });
      stream.push({ type: "error", reason: message.stopReason, error: message }); stream.end();
    });
    return stream;
  }

  private async run(model: Model<Api>, context: Context, options: SimpleStreamOptions, stream: AssistantMessageEventStream, message: AssistantMessage): Promise<void> {
    // Ordinary callers may queue behind explicit stop. An auxiliary is admitted
    // synchronously by its owner and never waits for the owner that must drain it.
    while (this.stopBarrier) await this.stopBarrier;
    if (this.busy) throw new Error("Concurrent provider consumers for the same extension session are not allowed");
    const done = Promise.withResolvers<void>();
    const operation = { abort: new AbortController(), done: done.promise, kind: "stream" as const };
    this.operation = operation; this.invocations++;
    const hostSignal = options.signal;
    const signal = hostSignal ? AbortSignal.any([hostSignal, operation.abort.signal]) : operation.abort.signal;
    options = { ...options, signal };
    let invocation = new AbortController();
    let steeringLoop: Promise<void> | undefined;
    let submitted = false;
    let controller: SessionController | undefined;
    let attempt: InputAttempt | undefined;
    const abort = () => {
      invocation.abort(signal.reason);
      if (controller && hostSignal?.aborted) void controller.fail(new Error("Active OMP provider signal aborted; activation stopped conservatively, effects may already exist"));
      else controller?.wake();
    };
    signal.addEventListener("abort", abort, { once: true });
    try {
      if (signal.aborted) throw new Error("OMP provider invocation was already aborted; no input submitted");
      if (this.cleanupBlocked) throw this.cleanupBlocked;
      if (this.controller?.phase === "cleanup_failed") {
        throw this.controller.failure ?? new ActivationCleanupError(this.controller.cleanup, "Unconfirmed activation cleanup");
      }
      if ((this.auxiliaryOwner ?? this).invalidSteeringQuarantine.has(options.sessionId)) throw new Error("Saved unknown-receipt steering quarantine is invalid. AGY admission is blocked for this session; review the saved quarantine record before continuing.");
      validateMessages(context.messages);
      const explicit = context.messages.filter((entry): entry is UserMessage | DeveloperMessage => (entry.role === "user" || entry.role === "developer") && !entry.synthetic);
      const latest = explicit.at(-1);
      if (latest && this.isQuarantined(options.sessionId, latest)) throw new Error("Unknown-receipt steering input is quarantined, not confirmed delivered. No AGY request was sent. Clear its pending OMP entry manually and submit fresh explicit input; do not resubmit the quarantined original.");
      // Preserve OMP history, but never rebuild AGY with an input whose effects
      // are unknown. A later fresh input does not release this quarantine.
      context = { ...context, messages: context.messages.filter(entry => (entry.role !== "user" && entry.role !== "developer") || !this.isQuarantined(options.sessionId, entry)) };
      this.ledger.setImageBudget(model.input.includes("image") ? model.imageCountBudget ?? DEFAULT_IMAGE_COUNT : Number.POSITIVE_INFINITY);
      debugEvent(this.debug, "omp.provider.input", () => ({ model: model.id, reasoning: options.reasoning, disableReasoning: options.disableReasoning, messages: context.messages, tools: context.tools }),
        { ompSessionId: options.sessionId, activationGeneration: this.controller?.runner?.evidence.generation, acpSessionId: this.controller?.sessionId });
      const diagnosticOwner = this.auxiliaryOwner ?? this;
      const useOmpSystemPrompt = this.config.profile === "omp-system";
      const ompSystemPrompt = useOmpSystemPrompt && context.systemPrompt
        ? normalizeOmpSystemPrompt(context.systemPrompt.join("\n\n")) : undefined;
      const nextPromptDigest = ompSystemPrompt?.trim() ? createHash("sha256").update(ompSystemPrompt).digest("hex") : undefined;
      if (!useOmpSystemPrompt && context.systemPrompt?.length && !diagnosticOwner.systemDiagnosticShown) {
        diagnosticOwner.systemDiagnosticShown = true; diagnosticOwner.diagnostic(SYSTEM_PROMPT_BOUNDARY);
      }
      if (this.controller?.failure) this.markDirty(this.inputOwner);
      const currentInput = this.ledger.explicitInputKeys(context.messages);
      const input = canonical(currentInput);
      const dirtyInputs = this.dirtyInputs.get(options.sessionId);
      if (dirtyInputs) {
        if (dirtyInputs.has(input)) throw new Error("Previous AGY attempt stopped dirty or with unknown effects. Automatic replay is blocked; submit a new explicit input. Already executed tools are not rolled back.");
      }
      attempt = { sessionId: options.sessionId, currentInput, inputs: new Set([input]) };
      const tools: ToolDefinition[] = (context.tools ?? []).map(tool => ({ name: tool.name, description: tool.description, parameters: tool.parameters }));
      assertJsonValue(tools);
      signal.throwIfAborted();
      // Contract §4.3 requires model changes to rebuild; selectModel still applies
      // the requested model when session/new initially selects a different default.
      const cwd = options.cwd ?? process.cwd();
      const { profile, instructions, allowedModels, runner } = this.config;
      const binding = canonical({ sessionId: options.sessionId ?? null, cwd, model: model.id,
        profile, instructions, allowedModels, runner, tools });
      const comparison = this.ledger.compare(context.messages);
      const previous = this.controller;
      const ompSystemPromptChanged = useOmpSystemPrompt && nextPromptDigest !== this.ompSystemPromptDigest;
      // A prompt-only change must neither abandon an original MCP request nor replay a completed turn.
      const promptRebuild = ompSystemPromptChanged && previous?.phase === "idle" && !this.expectedTool &&
        (this.deferredInput.length > 0 || comparison.appended.some(entry => entry.role === "user" || entry.role === "developer"));
      const rebuild = !previous || previous.phase === "stopped" || previous.phase === "stopping" ||
        previous.failure || binding !== this.binding || !comparison.continuous || promptRebuild;
      const promptDeferred = !rebuild && ompSystemPromptChanged && (previous?.phase === "active" || !!this.expectedTool);
      if (promptDeferred && !this.ompSystemPromptDeferred) {
        this.ompSystemPromptDeferred = true;
        this.diagnostic("OMP system prompt changed during an active AGY turn; the current MCP continuation retains its instructions. Changes apply at the next safe input boundary.");
      }
      debugEvent(this.debug, "omp.provider.rebuild", () => {
        const before = this.binding ? JSON.parse(this.binding) as Record<string, unknown> : undefined;
        const after = JSON.parse(binding) as Record<string, unknown>;
        return { rebuild: !!rebuild, controllerMissing: !previous, phase: previous?.phase, controllerFailed: !!previous?.failure,
          bindingChanged: binding !== this.binding, changedBindingKeys: before ? Object.keys(after).filter(key => canonical(before[key]) !== canonical(after[key])) : [],
          historyContinuous: comparison.continuous, ...(useOmpSystemPrompt ? { ompSystemPromptChanged, ompSystemPromptDeferred: promptDeferred } : {}), ledger: this.ledger.explain(context.messages) };
      }, { ompSessionId: options.sessionId, activationGeneration: previous?.runner?.evidence.generation, acpSessionId: previous?.sessionId });
      if (rebuild) {
        if (useOmpSystemPrompt && !nextPromptDigest) throw new Error("omp-system requires a nonempty OMP system prompt for this call; no AGY prompt was submitted.");
        const epoch = ++this.epoch;
        if (previous) {
          await this.stopController(previous, promptRebuild ? "OMP system prompt changed; rebuilding for new input" : "Effective history, model, profile, session identity or tool catalog changed; rebuilding from OMP history");
          this.clearActivation();
          signal.throwIfAborted();
          this.rebuilds++;
          this.diagnostic("AGY rebuilt from current effective OMP history; original AGY hidden state is not restored. Historical tool calls are records, not replay requests.");
        }
        if (!previous) this.ledger.clear();
        this.inputOwner = attempt;
        controller = await SessionController.open(this.config, tools, {
          debug: this.debug, debugContext: () => ({ ompSessionId: options.sessionId }),
          diagnostic: text => { if (epoch === this.epoch) this.diagnostic(text); },
          failed: () => { if (epoch === this.epoch) this.markDirty(this.inputOwner); },
        }, signal, ompSystemPrompt);
        this.controller = controller; this.binding = binding;
        this.ompSystemPromptDigest = nextPromptDigest; this.ompSystemPromptDeferred = false;
        signal.throwIfAborted();
        const initialModel = controller.selectedModel;
        if (this.onFreshActivation) {
          await this.onFreshActivation(controller, model.id, signal);
          signal.throwIfAborted();
        }
        this.validateContextWindow(controller, model);
        await controller.selectModel(model.id);
        signal.throwIfAborted();
        // A non-default model's effort menu is only known after confirmation.
        if (this.onFreshActivation && initialModel !== model.id) {
          await this.onFreshActivation(controller, model.id, signal);
          signal.throwIfAborted();
          this.validateContextWindow(controller, model);
        }
        await controller.selectThinking(options);
        signal.throwIfAborted();
        const prompt = encodeMessages(context.messages, controller.capabilities, true);
        this.ledger.checkpoint(context.messages);
        if (dirtyInputs) this.dirtyInputs.delete(options.sessionId);
        controller.begin(prompt); submitted = true;
      } else {
        if (!previous) throw new Error("Provider activation missing");
        this.validateContextWindow(previous, model);
        controller = previous;
        const requestedThinking = options.disableReasoning ? "off" : options.reasoning;
        if (controller.phase === "active" && requestedThinking !== undefined) {
          let changed = true;
          try { changed = requestedThinking !== controller.thinking?.currentValue; }
          catch (error) {
            if (!(error instanceof ThinkingSelectionError)) throw error;
            this.diagnostic(`AGY active thinking metadata is unavailable: ${error.message}. The original MCP continuation is preserved; validation remains required before the next idle prompt.`);
          }
          if (changed) this.diagnostic(`AGY thinking request ${JSON.stringify(requestedThinking)} is deferred: the active ACP turn and its original MCP continuation retain their current setting. The request is not applied or confirmed; it will be validated before the next idle prompt if still requested.`);
        }
        this.inputOwner = attempt;
        const boundaryInput = comparison.appended.filter(entry => entry.role === "user" || entry.role === "developer");
        const results = comparison.appended.filter(entry => entry.role === "toolResult");
        if (this.expectedTool) {
          const pending = this.expectedTool;
          const matching = results.filter(result => result.toolCallId === pending.id);
          if (matching.length !== 1 || matching[0]!.toolName !== pending.name) throw new Error("Missing, conflicting, or duplicate final OMP tool result; original MCP pending was not consumed");
          const historicalCall = context.messages.flatMap(entry => entry.role === "assistant" ? entry.content.filter(block => block.type === "toolCall" && block.id === pending.id) : []);
          if (historicalCall.length !== 1 || historicalCall[0]!.type !== "toolCall" || canonical(historicalCall[0]!.arguments) !== canonical(pending.arguments)) throw new Error("OMP tool identity/arguments changed before MCP completion; pending was not consumed");
          if (results.some(result => result.toolCallId !== pending.id)) throw new Error("Unknown tool result does not consume the dispatched MCP request");
          // Resume the original MCP request before any next-turn prompt.
          const result = matching[0]!;
          await controller.bridge.complete(pending.id, this.resultForTool?.(pending.name, result) ?? encodeHostToolResult(result, undefined));
          signal.throwIfAborted();
          this.expectedTool = undefined;
        } else if (results.length) throw new Error("Unexpected tool result without a live MCP request; no tool was replayed");
        if (controller.phase === "active") {
          // Committed history is not a live claim. Checkpoint now to retain the
          // mixed-role suffix once across any subsequent MCP handoffs.
          this.deferredInput.push(...boundaryInput);
          this.ledger.checkpoint(context.messages);
        } else if (controller.phase === "idle") {
          const nextInput = [...this.deferredInput, ...boundaryInput];
          if (!nextInput.length) {
            if (!comparison.acceptedObserved) throw new Error("No new effective input; completed AGY task is not automatically resubmitted");
            const text = "[omp-agy: confirmed steering already delivered; no new ACP prompt sent.]";
            message.content.push({ type: "text", text });
            stream.push({ type: "text_start", contentIndex: 0, partial: message });
            stream.push({ type: "text_delta", contentIndex: 0, delta: text, partial: message });
            stream.push({ type: "text_end", contentIndex: 0, content: text, partial: message });
            controller.counters.providerInvocations++;
            this.ledger.checkpoint(context.messages);
            this.ledger.commitOutput(message);
            stream.push({ type: "done", reason: "stop", message }); stream.end(); return;
          }
          const prompt = encodeMessages(nextInput, controller.capabilities, false);
          await controller.selectThinking(options);
          signal.throwIfAborted();
          this.ledger.checkpoint(context.messages);
          if (dirtyInputs) this.dirtyInputs.delete(options.sessionId);
          controller.begin(prompt); submitted = true; this.deferredInput = [];
        }
      }
      controller.counters.providerInvocations++;
      // The activation binding fixes the exact catalog passed to SessionController.open.
      // A quiet bridge is not enough: a tool could queue after the claim is sent,
      // then need a host result before ACP can acknowledge the replacement.
      // Leave tool-capable activations' queue entirely under OMP's control.
      const liveSteeringEligible = !!options.liveSteering && tools.length === 0;
      if (liveSteeringEligible && !this.deferredInput.length) {
        steeringLoop = this.consumeSteering(controller, attempt, options, invocation.signal);
      }
      let openIndex: number | undefined;
      const closeBlock = () => {
        if (openIndex === undefined) return;
        const block = message.content[openIndex]!;
        if (block.type === "text") stream.push({ type: "text_end", contentIndex: openIndex, content: block.text, partial: message });
        else if (block.type === "thinking") stream.push({ type: "thinking_end", contentIndex: openIndex, content: block.thinking, partial: message });
        openIndex = undefined;
      };
      const emit = (event: ControllerEvent) => {
        if (event.type === "image") {
          closeBlock(); const contentIndex = message.content.length;
          const content = { type: "image" as const, data: event.data, mimeType: event.mimeType };
          message.content.push(content); stream.push({ type: "image_end", contentIndex, content, partial: message }); return;
        }
        const block = openIndex === undefined ? undefined : message.content[openIndex];
        if (block?.type !== event.type) {
          closeBlock(); openIndex = message.content.length;
          message.content.push(event.type === "text" ? { type: "text", text: "" } : { type: "thinking", thinking: "" });
          stream.push(event.type === "text" ? { type: "text_start", contentIndex: openIndex, partial: message } : { type: "thinking_start", contentIndex: openIndex, partial: message });
        }
        const current = message.content[openIndex!]!;
        if (current.type === "text") { current.text += event.text; stream.push({ type: "text_delta", contentIndex: openIndex!, delta: event.text, partial: message }); }
        else if (current.type === "thinking") { current.thinking += event.text; stream.push({ type: "thinking_delta", contentIndex: openIndex!, delta: event.text, partial: message }); }
      };
      while (true) {
        const version = controller.version;
        signal.throwIfAborted();
        if (controller.failure) throw controller.failure;
        let event: ControllerEvent | undefined;
        while ((event = controller.shiftEvent())) emit(event);
        if (controller.bridge.pendingCount > 0) {
          // Do not return a host tool call while its invocation still owns an
          // unresolved sent claim. Keep reading ACP until proof or the frozen deadline.
          if (controller.hasCandidate) {
            controller.freezeReceiptForToolHandoff();
            await controller.wait(version, signal);
            continue;
          }
          invocation.abort();
          if (steeringLoop) await steeringLoop;
          signal.throwIfAborted();
          if (controller.failure) throw controller.failure;
          const pending = controller.takeNext();
          if (pending) {
            closeBlock();
            const toolCall: ToolCall = { type: "toolCall", id: pending.id, name: pending.name, arguments: pending.arguments };
            const contentIndex = message.content.length; message.content.push(toolCall);
            stream.push({ type: "toolcall_start", contentIndex, partial: message });
            stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(toolCall.arguments), partial: message });
            stream.push({ type: "toolcall_end", contentIndex, toolCall, partial: message });
            this.expectedTool = pending; message.stopReason = "toolUse"; break;
          }
        }
        if (!controller.activeFlights && !controller.hasCandidate && !controller.bridge.pendingCount) {
          invocation.abort();
          if (steeringLoop) await steeringLoop;
          signal.throwIfAborted();
          if (controller.failure) throw controller.failure;
          if (controller.events.length) continue;
          closeBlock(); controller.finishTurn();
          if (this.deferredInput.length) {
            const prompt = encodeMessages(this.deferredInput, controller.capabilities, false);
            await controller.selectThinking(options);
            signal.throwIfAborted();
            if (dirtyInputs) this.dirtyInputs.delete(options.sessionId);
            controller.begin(prompt); submitted = true; this.deferredInput = [];
            if (liveSteeringEligible) {
              invocation = new AbortController();
              steeringLoop = this.consumeSteering(controller, attempt, options, invocation.signal);
            }
            continue;
          }
          message.stopReason = controller.stopReason === "max_tokens" ? "length" : "stop"; break;
        }
        await controller.wait(version, signal);
      }
      signal.throwIfAborted();
      if (controller.contextUsage) message.usage.contextTokens = controller.contextUsage.used;
      this.ledger.commitOutput(message);
      if (this.auxiliaryOwner) {
        await this.stopController(controller, "Auxiliary compaction request completed");
        this.clearActivation();
        signal.throwIfAborted();
      }
      debugEvent(this.debug, "omp.provider.output", message, { ompSessionId: options.sessionId, activationGeneration: controller.runner?.evidence.generation, acpSessionId: controller.sessionId });
      stream.push({ type: "done", reason: message.stopReason as "stop" | "length" | "toolUse", message }); stream.end();
    } catch (error) {
      if (error instanceof ActivationCleanupError) this.cleanupBlocked ??= error;
      if (!submitted && !signal.aborted && !this.expectedTool) this.onCompatibilityError?.(error);
      invocation.abort();
      if (signal.aborted) message.stopReason = "aborted";
      if (steeringLoop) await steeringLoop.catch(() => {});
      if (!(error instanceof ContextLimitError) && (submitted || this.expectedTool || controller?.phase === "active" || controller?.failure)) this.markDirty(attempt);
      if (controller && this.controller === controller) {
        await this.stopController(controller, error);
        this.clearActivation();
      }
      throw error;
    } finally {
      this.ledger.discardCapturedSummaries();
      invocation.abort(); signal.removeEventListener("abort", abort);
      if (this.operation === operation) this.operation = undefined;
      if (this.auxiliaryOwner) {
        if (this.cleanupBlocked) this.auxiliaryOwner.cleanupBlocked ??= this.cleanupBlocked;
        this.auxiliaryOwner.auxiliaries.delete(this);
      }
      done.resolve();
    }
  }

  private rememberedContextWindow(version: string, modelId: string): number | undefined {
    if (!version || version === "not probed") return undefined;
    const owner = this.auxiliaryOwner ?? this;
    // When the host owns the published catalog, a missing snapshot also invalidates local evidence.
    const remembered = owner.getPublishedContextWindows ? owner.getPublishedContextWindows(version) : owner.discoveredContextWindows;
    return remembered?.version === version ? remembered.get(modelId) : undefined;
  }

  private validateContextWindow(controller: SessionController, model: Model<Api>): void {
    const version = controller.runner.evidence.version;
    const capacity = trustedContextWindow(controller.modelContextWindows, model.id) ?? this.rememberedContextWindow(version, model.id);
    const budget = contextBudget(version, model.id, this.config.contextWindow, capacity);
    if (typeof model.contextWindow !== "number") throw new ContextLimitError("Selected AGY model has no numeric contextWindow. Refresh /agy-discover for this configuration; no prompt was submitted.");
    const selected = model.contextWindow;
    if (!Number.isSafeInteger(selected) || selected <= 0) throw new ContextLimitError("Selected AGY model contextWindow must be a positive safe integer; no prompt was submitted.");
    if (selected > budget) throw new ContextLimitError(`Selected AGY model contextWindow ${selected} exceeds this runtime's context budget ${budget}. Refresh /agy-discover for this configuration; no prompt was submitted.`);
    if (!controller.models.some(row => row.id === model.id)) throw new ContextLimitError("Selected AGY model is not advertised by this live ACP configuration. Refresh /agy-discover and choose a live model; no prompt was submitted.");
  }

  private async consumeSteering(controller: SessionController, attempt: InputAttempt, options: SimpleStreamOptions, signal: AbortSignal): Promise<void> {
    const channel = options.liveSteering;
    if (!channel) return;
    const epoch = this.epoch;
    while (!signal.aborted && controller.phase === "active" && controller.activeFlights) {
      // Tool/ask-stage input belongs to the host's next boundary, not a native
      // prompt whose receipt may depend on the parked original MCP response.
      if (this.expectedTool || controller.bridge.pendingCount) { controller.counters.steeringDeferred++; return; }
      let claim: LiveSteerClaim | undefined;
      let handedOff = false;
      try {
        await channel.wait(signal);
        if (signal.aborted || controller.failure) return;
        if (this.expectedTool || controller.bridge.pendingCount) { controller.counters.steeringDeferred++; return; }
        claim = await channel.claim(signal);
        if (!claim) { controller.counters.steeringDeferred++; return; }
        if (claim.messages.some(message => this.isQuarantined(options.sessionId, message))) {
          // Leave unknown originals unresolved: reject would request a retry and
          // accept would falsely acknowledge delivery. Host cleanup is explicit.
          handedOff = true;
          this.diagnostic("Blocked a restored unknown-receipt steering claim before AGY send. Clear its pending OMP entry manually; delivery remains unknown.");
          return;
        }
        if (signal.aborted || !controller.activeFlights || this.expectedTool || controller.bridge.pendingCount) {
          claim.reject(); controller.counters.steeringDeferred++; return;
        }
        const submittedClaim = claim;
        const { messages } = submittedClaim;
        let text: string;
        try { text = steeringText(messages); }
        catch (error) {
          claim.reject(); controller.counters.steeringDeferred++;
          this.diagnostic(error instanceof Error ? error.message : String(error)); return;
        }
        handedOff = true;
        await controller.steer([{ type: "text", text }], {
          onReceived: () => {
            // This receipt belongs to the attempt that sent it, including
            // during teardown; it cannot extend a later attempt's fence.
            const ownsInput = this.controller === controller && this.inputOwner === attempt;
            const current = ownsInput && epoch === this.epoch;
            if (current || (ownsInput && this.stopBarrier)) {
              attempt.currentInput.push(...this.ledger.explicitInputKeys(messages));
              attempt.inputs.add(canonical(attempt.currentInput));
              if (!current || controller.phase === "stopping" || controller.failure) this.markDirty(attempt);
            }
            submittedClaim.accept();
            if (current) this.ledger.acceptSteering(messages);
          },
          onUnsent: () => submittedClaim.reject(),
          onUncertain: error => this.quarantineSteering(attempt.sessionId, messages, error),
        });
      } catch (error) {
        if (claim && !handedOff) claim.reject();
        if (controller.failure) return;
        if (!signal.aborted) { await controller.fail(error instanceof Error ? error : new Error(String(error))); return; }
      }
    }
  }
}
