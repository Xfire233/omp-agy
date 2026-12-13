import type { ExtensionAPI, ExtensionContext, ProviderModelConfig, SourceInfo } from "@oh-my-pi/pi-coding-agent";
import { readConfig, type AgyConfig } from "./src/config.ts";
import { API_ID, PROVIDER_ID, ProviderRuntime, type DiscoveredContextWindows } from "./src/provider.ts";
import { ActivationCleanupError, SessionController, discoverModels } from "./src/controller.ts";
import { bindProviderSession, routeProviderStream, unbindProviderSession } from "./src/router.ts";
import { encodeHostToolResult } from "./src/provenance.ts";
import { canonical } from "./src/ledger.ts";
import { DEFAULT_RUNNER_CONFIG, isRunnerProfile, RUNNER_PROFILES } from "./src/runner.ts";
import { join, resolve } from "node:path";
import { createQuotaProvider } from "./src/quota.ts";
import { createStatusDisplay } from "./src/status.ts";
import { DebugTrace } from "./src/debug.ts";
import { ACCOUNT_LOGIN_EXIT, openAccountLogin, validateAccountLogin } from "./src/account-login.ts";
import { catalogDrift, compatibilityIssue, hostCapabilities, safeVersion, type CatalogProbe, type CompatibilityIssue } from "./src/compatibility.ts";
import { createUpdater } from "./src/update.ts";
import manifest from "./package.json";

// OMP clears source registrations while preparing children sharing its registry.
// Republish only immutable model rows from successfully cleaned live discoveries;
// never persist them or share a controller, endpoint, pending tool or credential.
const liveCatalogs = new Map<string, { rows: readonly ProviderModelConfig[]; windows?: DiscoveredContextWindows; probe?: CatalogProbe }>();
let catalogEpoch = 0;
let catalogLoginInProgress = false;
function catalogKey(config: AgyConfig): string {
  const { discovery: _discovery, debug: _debug, ...effective } = config;
  return canonical({ ...effective, runner: { ...DEFAULT_RUNNER_CONFIG, ...config.runner } });
}
function rememberCatalog(key: string, models: ProviderModelConfig[], source: ProviderRuntime): void {
  const rows = structuredClone(models);
  for (const row of rows) {
    Object.freeze(row.input); Object.freeze(row.cost);
    if (row.thinking) { Object.freeze(row.thinking.efforts); Object.freeze(row.thinking); }
    Object.freeze(row);
  }
  liveCatalogs.set(key, { rows: Object.freeze(rows), windows: source.discoveredContextWindows, probe: source.catalogProbe });
}
function publishedModels(key: string): ProviderModelConfig[] {
  const models = new Map<string, ProviderModelConfig>();
  for (const [source, { rows }] of liveCatalogs) for (const row of rows) {
    const previous = models.get(row.id);
    const name = source === key ? row.name : previous?.name ?? `${row.name} [configuration-specific availability]`;
    const efforts = row.reasoning && row.thinking
      ? row.thinking.efforts.filter(effort => !previous || (previous.reasoning && previous.thinking?.efforts.includes(effort))) : [];
    const preferredDefault = previous && previous.thinking?.defaultLevel !== row.thinking?.defaultLevel ? undefined : row.thinking?.defaultLevel;
    const thinking = efforts.length ? { mode: "effort" as const, efforts,
      ...(preferredDefault && efforts.includes(preferredDefault) ? { defaultLevel: preferredDefault } : {}) } : undefined;
    models.set(row.id, { ...row, name, cost: { ...row.cost },
      reasoning: !!thinking, thinking,
      input: previous ? previous.input.filter(type => row.input.includes(type)) : [...row.input],
      contextWindow: previous ? Math.min(previous.contextWindow, row.contextWindow) : row.contextWindow,
      maxTokens: previous ? Math.min(previous.maxTokens, row.maxTokens) : row.maxTokens });
  }
  return [...models.values()];
}

function cleanupAdvice(native: boolean): string {
  return native
    ? "Cleanup unconfirmed. Verify the native AGY process has stopped before restarting OMP."
    : "Cleanup unconfirmed. Stop the owning session first, then use /agy-reset for verified recovery.";
}

// Classify locally. Runner errors may include stderr, credentials or account paths.
function discoveryAdvice(error: unknown, native: boolean): string {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (/cleanup|unconfirmed shutdown/i.test(text)) return cleanupAdvice(native);
  if (/account login/i.test(text)) return "Finish or close the login terminal, then retry /agy-discover.";
  if (/idle provider|provider busy/i.test(text)) return "Wait for AGY to finish or explicitly use /agy-stop, then retry /agy-discover.";
  if (/timed?\s*out|deadline|ETIMEDOUT/i.test(text)) return "Discovery timed out. Check runner startup and network access, then retry /agy-discover. A timeout does not establish account or quota status.";
  if (/MCP bridge|MCP support|ACP protocol|unknown flag/i.test(text)) return "Check CLI compatibility (ACP and HTTP MCP) and runner connectivity before retrying /agy-discover.";
  if (/authenticat|unauthorized|sign[ -]?in|login required|\b401\b/i.test(text)) return native
    ? "Authentication required. Sign in with the native CLI for the configured account, then retry /agy-discover."
    : "Authentication required. Check WSL connectivity and sign-in. For default WSL, use /agy-login status then /agy-login in the local Windows TUI. Retry /agy-discover.";
  if (/no models|no permitted model/i.test(text)) return "No models available. Check account access and OMP_AGY_MODELS, then retry /agy-discover.";
  return `Check the ${native ? "native" : "WSL"} runner and CLI installation, then run /agy-doctor live when idle.`;
}

function doctorBlocker(ctx: ExtensionContext, runtime: ProviderRuntime): string | undefined {
  const { phase, busy } = runtime.snapshot();
  const blockers = runtime.loginBlockers();
  if (catalogLoginInProgress || blockers.some(b => b.kind === "account_login")) return "Finish or close the login terminal first.";
  if (phase === "cleanup_failed" || blockers.some(b => b.kind === "cleanup_failed")) return cleanupAdvice(runtime.config.runner?.mode === "native");
  if (!ctx.isIdle()) return "Wait for the OMP turn to finish before checking live access.";
  if (ctx.hasPendingMessages()) return "Review queued OMP input before checking live access.";
  // discover() replaces even an idle controller. Login blockers alone allow that case.
  if (phase === "idle") return "AGY session still bound. Use /agy-stop only if you want to end it first.";
  if (phase !== "stopped" || busy || blockers.length) return "AGY is busy. Wait for it to finish or explicitly use /agy-stop.";
}

/** OMP rebinds this factory for children; no controller or queue lives at module scope. */
export default async function extension(pi: ExtensionAPI): Promise<void> {
  const runtime = new ProviderRuntime(readConfig());
  runtime.getPublishedContextWindows = version => {
    const windows = liveCatalogs.get(catalogKey(runtime.config))?.windows;
    return windows?.version === version ? windows : undefined;
  };
  const debug = new DebugTrace();
  runtime.debug = debug;
  if (runtime.config.debug) await debug.enable(runtime.config.debug.directory, runtime.config.debug.mode);
  const quota = createQuotaProvider(runtime.config.runner ?? {});
  const display = createStatusDisplay(() => runtime.displayState(), quota);
  pi.on("context", event => { runtime.captureContextImages(event.messages); });
  const toolOrigins = new Map<string, { name: string; source: SourceInfo }>();
  pi.on("tool_call", event => {
    if (!event.toolCallId.startsWith("omp_agy_")) return;
    const tool = pi.getAllTools?.().find(tool => tool.name === event.toolName);
    if (!tool) return;
    if (toolOrigins.size >= 128) toolOrigins.delete(toolOrigins.keys().next().value!);
    toolOrigins.set(event.toolCallId, { name: event.toolName, source: { ...tool.sourceInfo } });
  });
  runtime.resultForTool = (name, result) => {
    const origin = toolOrigins.get(result.toolCallId);
    toolOrigins.delete(result.toolCallId);
    return encodeHostToolResult(result, origin?.name === name ? origin.source : undefined);
  };
  // OMP spreads the command context, taking a snapshot of its live model getter.
  // Keep the lifecycle context (which preserves the getter) for persistent UI.
  let sessionContext: ExtensionContext | undefined;
  let displaySuspended = false;
  const attachDisplay = () => { if (sessionContext && !displaySuspended) display.bind(sessionContext); };
  let discoveryError: string | undefined;
  let issue: CompatibilityIssue | undefined;
  const updater = createUpdater(import.meta.dir, manifest.version, () => !!sessionContext && !doctorBlocker(sessionContext, runtime));
  pi.registerCommand("agy-update", {
    description: "Update omp-agy when idle; check | auto | off | rollback",
    handler: updater.command,
  });
  const restoreQuarantine = (ctx: ExtensionContext) => {
    const records = ctx.sessionManager.getBranch().flatMap(entry =>
      entry.type === "custom" && entry.customType === "omp-agy-steering-uncertain" ? [entry.data] : []);
    // A valid UNKNOWN identity can survive in a restored queue or effective
    // history even when /tree omits its later marker. Only malformed off-branch
    // records are ignored; marker absence never authorizes replay.
    const historicalRecords = ctx.sessionManager.getEntries().flatMap(entry =>
      entry.type === "custom" && entry.customType === "omp-agy-steering-uncertain" ? [entry.data] : []);
    if (!runtime.syncSteeringQuarantine(records, ctx.sessionManager.getSessionId(), historicalRecords)) {
      ctx.ui.notify("An AGY steering quarantine record is invalid; review this session before resuming its pending input.", "warning");
    }
  };
  runtime.onUncertainSteering = record => {
    if (sessionContext && record.sessionId === sessionContext.sessionManager.getSessionId()) {
      pi.appendEntry("omp-agy-steering-uncertain", record);
      restoreQuarantine(sessionContext);
      sessionContext.ui.notify("AGY steering delivery is UNKNOWN, not successful. The sent input is quarantined; remove its pending OMP entry manually before submitting fresh input. It will not be automatically sent to AGY again.", "error");
    } else {
      sessionContext?.ui.notify("An earlier session has uncertain AGY steering. It remains quarantined in this runtime, but could not be persisted into that session after the session changed. Do not replay its pending input.", "error");
    }
  };
  let doctorRunning = false;
  runtime.onDiagnostic = message => {
    // Discovery diagnostics can include model IDs and CLI output; doctor reports counts only.
    if (!doctorRunning) sessionContext?.ui.notify(message, "warning");
  };
  if (typeof pi.registerProvider !== "function") {
    pi.registerCommand("agy-doctor", {
      description: "Explain why this OMP cannot load AGY",
      handler: async (_args, ctx) => ctx.ui.notify(`OMP ${hostCapabilities(pi, ctx).version}: registerProvider unavailable. Use a compatible OMP or /agy-update check. No AGY session started.`, "error"),
    });
    return;
  }
  const publish = () => pi.registerProvider(PROVIDER_ID, {
    api: API_ID, baseUrl: runtime.config.runner?.mode === "native" ? "acp://agy-native" : "acp://omp-agy-wsl", apiKey: "official-cli-session", authHeader: false,
    models: publishedModels(catalogKey(runtime.config)), streamSimple: routeProviderStream,
    usage: quota,
  });
  const register = async (ctx?: ExtensionContext, source = runtime, signal?: AbortSignal) => {
    try {
      if (catalogLoginInProgress) throw new Error("AGY account login in progress");
      const epoch = catalogEpoch;
      const key = catalogKey(runtime.config);
      ctx?.ui.notify("AGY: discovering live models and verifying cleanup (no generation)…", "info");
      const models = await source.discover(signal);
      signal?.throwIfAborted();
      if (epoch !== catalogEpoch || key !== catalogKey(runtime.config)) throw new Error("AGY account login invalidated discovery");
      const previous = liveCatalogs.get(key);
      rememberCatalog(key, models, source);
      try { publish(); }
      catch (error) {
        if (previous) liveCatalogs.set(key, previous); else liveCatalogs.delete(key);
        throw error;
      }
      issue = discoveryError = undefined;
      return models;
    } catch (error) {
      issue = compatibilityIssue(error);
      // Propagate cleanup failures to the owner; it must latch them even on cancellation.
      if (signal && (error instanceof ActivationCleanupError || signal.aborted)) throw error;
      throw new Error(`AGY live discovery failed. ${discoveryAdvice(error, runtime.config.runner?.mode === "native")}`);
    }
  };
  runtime.onCompatibilityError = error => { issue = compatibilityIssue(error); };
  runtime.onFreshActivation = async (controller, id, signal) => {
    const catalog = liveCatalogs.get(catalogKey(runtime.config));
    if (!catalog?.probe) return;
    const reason = catalogDrift(catalog.probe, catalog.rows, controller, id);
    if (!reason) return;
    // Never cycle through unrelated models on the user's tool-bearing controller.
    const probe = new ProviderRuntime(runtime.config);
    const models = await register(undefined, probe, signal);
    if (!probe.catalogProbe || catalogDrift(probe.catalogProbe, models, controller, id)) {
      throw new Error("AGY capabilities changed during discovery. Run /agy-doctor live when idle. No prompt submitted.");
    }
    sessionContext?.ui.notify(`AGY ${reason} changed. Live catalog refreshed without generation. Use /agy to review changes.`, "info");
  };
  // No fetchDynamicModels callback: OMP runs that on unrelated session startup
  // and persists its output in a provider-keyed SQLite cache with a 24-hour TTL.
  publish();
  pi.registerCommand("agy", {
    description: "Choose a live AGY model, or /agy orchestrator [planner]; no generation",
    handler: async (args, ctx) => {
      let id = args.trim();
      if (!id && !ctx.hasUI) { ctx.ui.notify("Usage: /agy <exact-model-id> or /agy orchestrator <planner>.", "info"); return; }
      try {
        const host = hostCapabilities(pi, ctx);
        if (!host.select || host.lookup === "unavailable") throw new Error("OMP model selection API unavailable. Use /agy-doctor report and /agy-update check.");
        const models = await register(ctx);
        const epoch = catalogEpoch;
        const key = catalogKey(runtime.config);
        const catalog = liveCatalogs.get(key);
        // CLI groups planner variants in the picker; ACP still selects their exact IDs.
        const planners = models.flatMap(row => {
          const planner = /^Orchestrator \(([^()]+)\) \(AGY ACP\)$/.exec(row.name)?.[1];
          return planner && /^gemini-pro-orchestrator(?:-|$)/.test(row.id) ? [{ planner, id: row.id }] : [];
        });
        if (!id) {
          const choices = models.filter(row => !planners.some(p => p.id === row.id)).map(row => row.id);
          if (planners.length) choices.unshift("Orchestrator");
          const selected = await ctx.ui.select("AGY model", choices);
          if (!selected) return;
          id = selected;
        }
        const family = /^orchestrator(?:\s+(.+))?$/i.exec(id);
        if (family) {
          if (!planners.length) throw new Error("Orchestrator is not advertised by this AGY configuration.");
          const names = planners.map(p => p.planner);
          let choice: string | undefined = family[1];
          if (!choice && names.length === 1) choice = names[0];
          if (!choice && ctx.hasUI) {
            choice = await ctx.ui.select("Orchestrator · Planner", names);
            if (!choice) return;
          }
          const matches = planners.filter(p => p.planner.toLowerCase() === choice?.toLowerCase());
          if (matches.length !== 1) throw new Error(`Choose an available Planner: /agy orchestrator <${names.join(" | ")}>. No model selected.`);
          id = matches[0]!.id;
        }
        if (catalogEpoch !== epoch || key !== catalogKey(runtime.config) || catalog !== liveCatalogs.get(key)) throw new Error("AGY catalog changed while selecting. Open /agy again.");
        if (!models.some(model => model.id === id)) throw new Error(`AGY model ${JSON.stringify(id)} was not advertised by this live configuration. Use /agy-discover and choose an exact ID; no fallback model was selected.`);
        const model = host.lookup === "find" ? ctx.modelRegistry.find(PROVIDER_ID, id)
          : ctx.modelRegistry.getAll().find(row => row.provider === PROVIDER_ID && row.id === id);
        if (!model) throw new Error("OMP did not register the selected live AGY model; no model was selected");
        if (!await pi.setModel(model)) throw new Error("OMP refused the selected live AGY model; check its provider availability");
        ctx.ui.notify(`Selected AGY model ${id} from a verified live discovery. Submit a new explicit input to start AGY.`, "info");
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    },
  });
  pi.registerCommand("agy-status", {
    description: "Show bounded redacted AGY activation, cleanup, model and context-usage state",
    handler: async (_args, ctx) => { ctx.ui.notify(JSON.stringify(runtime.snapshot()), "info"); },
  });
  pi.registerCommand("agy-doctor", {
    description: "Check local readiness, print a redacted report, or verify live discovery without generation",
    handler: async (args, ctx) => {
      const mode = args.trim();
      if (mode && mode !== "live" && mode !== "report") { ctx.ui.notify("Usage: /agy-doctor [live|report]", "info"); return; }
      const host = hostCapabilities(pi, ctx);
      if (mode === "report") {
        const catalog = liveCatalogs.get(catalogKey(runtime.config));
        ctx.ui.notify(JSON.stringify({ plugin: manifest.version, host, runner: runtime.config.runner?.mode ?? "wsl",
          lastDiscovery: catalog ? { cli: safeVersion(catalog.probe?.version) ?? "unknown", selector: catalog.probe?.selector,
            models: catalog.rows.length, thinking: catalog.rows.filter(row => row.reasoning).length,
            observedWindows: catalog.rows.filter(row => catalog.windows?.get(row.id) !== undefined).length } : null,
          issue: issue ?? null, next: doctorBlocker(ctx, runtime) ?? "/agy-doctor live" }), "info");
        return;
      }
      const blocked = doctorBlocker(ctx, runtime);
      if (!mode) {
        const { runner, profile, discovery } = runtime.config;
        const count = liveCatalogs.get(catalogKey(runtime.config))?.rows.length ?? 0;
        ctx.ui.notify(`AGY doctor (local only)\nOMP: ${host.version}; lookup: ${host.lookup}; refresh: ${host.refresh}.\nRunner: ${runner?.mode ?? "wsl"}; profile: ${profile}; discovery: ${discovery}.\nRemembered models for this configuration: ${count}. Authentication and quota: not checked.\n${blocked ?? "Ready for /agy-doctor live (no generation)."} For diagnostics: /agy-doctor report.`, "info");
        return;
      }
      if (blocked) { ctx.ui.notify(`AGY live check skipped. ${blocked}`, "warning"); return; }
      doctorRunning = true;
      try {
        const models = await register(ctx);
        ctx.ui.notify(`AGY live discovery passed. Models registered: ${models.length}. Cleanup verified. No generation or model change. Quota not checked. Use /agy to choose a model.`, "info");
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : "AGY live discovery failed. Check /agy-doctor.", "error"); }
      finally { doctorRunning = false; }
    },
  });
  pi.registerCommand("agy-discover", {
    description: "Refresh models from a real ACP session, without generation or cached model guesses",
    handler: async (_args, ctx) => {
      try {
        const models = await register(ctx);
        const observed = runtime.discoveredContextWindows;
        const rows = models.map(({ id, contextWindow }) => {
          const window = observed?.get(id);
          return `${id}: OMP ${contextWindow}${window === undefined ? "" : ` (AGY observed ${window})`}`;
        });
        ctx.ui.notify(`AGY live model catalog refreshed for this configuration${observed ? ` (CLI ${observed.version})` : ""}:\n${rows.join("\n")}\nUse /agy <exact-model-id> to select.`, "info");
      }
      catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    },
  });
  pi.registerCommand("agy-profile", {
    description: "Select the AGY prompt profile for this extension session only",
    handler: async (args, ctx) => {
      const profile = args.trim();
      if (!isRunnerProfile(profile)) {
        ctx.ui.notify(`Usage: /agy-profile ${RUNNER_PROFILES.join("|")}. No global settings are changed.`, "info"); return;
      }
      try {
        await runtime.setProfile(profile);
        if (profile === "omp-system") ctx.ui.notify("This opt-in sends the OMP system prompt, which can include project rules, memories and extension instructions, to AGY on the next model input.", "warning");
        await register();
        ctx.ui.notify(`AGY profile is ${profile}. Effective history will rebuild on the next explicit input.`, "info");
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    },
  });
  pi.registerCommand("agy-login", {
    description: "Switch the dedicated WSL account in a local terminal; /agy-login status checks this host without opening WSL",
    handler: async (args, ctx) => {
      if (args.trim() === "status") {
        let terminal: string;
        try { validateAccountLogin(ctx, runtime.config.runner); terminal = "available"; }
        catch (error) { terminal = error instanceof Error ? error.message : "unavailable"; }
        ctx.ui.notify(JSON.stringify({ hostIdle: ctx.isIdle(), queuedInput: ctx.hasPendingMessages(),
          loginOpenInProcess: catalogLoginInProgress, providerBlockers: runtime.loginBlockers(),
          terminal, wslRegistry: "not checked (local status only)" }), "info");
        return;
      }
      if (args.trim()) { ctx.ui.notify("Usage: /agy-login or /agy-login status. Never paste an authorization code into OMP chat.", "warning"); return; }
      const idle = () => {
        if (catalogLoginInProgress) throw new Error("A login terminal is already open in this OMP process. Finish or close that terminal first.");
        if (!ctx.isIdle()) throw new Error("OMP is running a turn. Let it finish, or stop it explicitly before switching accounts.");
        if (ctx.hasPendingMessages()) throw new Error("OMP has queued input. Review or clear that input before switching accounts; nothing was sent or discarded.");
        runtime.assertLoginIdle();
      };
      try {
        if (!hostCapabilities(pi, ctx).accountReset) throw new Error("OMP cannot clear account caches safely. Update OMP before /agy-login.");
        validateAccountLogin(ctx, runtime.config.runner);
        idle();
        if (!await ctx.ui.confirm("Replace the default AGY account?", "This affects all OMP sessions using omp-agy-wsl. In the official CLI, /logout removes the old login even if you cancel the new one. Continuing an existing chat can send its history to the new account. Open the login terminal?")) return;
        idle();
        const result = await runtime.withAccountLogin(async () => {
          if (catalogLoginInProgress) throw new Error("AGY account login is already in progress in this OMP process.");
          catalogLoginInProgress = displaySuspended = true;
          try {
            display.dispose();
            // Cancellation after native /logout is not evidence the old account survived.
            catalogEpoch++;
            liveCatalogs.clear();
            // OMP treats models: [] as an override with no new rows, not removal.
            pi.unregisterProvider(PROVIDER_ID);
            await quota.invalidate();
            await ctx.modelRegistry.authStorage.usage.invalidate(PROVIDER_ID);
            return await openAccountLogin(ctx, runtime.config.runner);
          } finally {
            catalogLoginInProgress = displaySuspended = false;
            publish(); // Restore the stream and usage registration, not old model rows.
            attachDisplay();
          }
        });
        if (result.exitCode === ACCOUNT_LOGIN_EXIT.registryLocked) ctx.ui.notify("The WSL registry lock is held. Finish any other login or allow startup/cleanup to finish, then retry /agy-login. No sign-in was started.", "warning");
        else if (result.exitCode === ACCOUNT_LOGIN_EXIT.activationPresent) ctx.ui.notify("WSL has an activation entry. Stop its owning session first; if it is already closed, run /agy-reset for verified recovery, then /agy-login. Do not delete the lock or entry. No sign-in was started.", "warning");
        else if (result.exitCode !== 0) ctx.ui.notify(`AGY login terminal exited (${result.exitCode}); login was not verified. Run /agy-discover to check access and refresh the model list.`, "warning");
        else ctx.ui.notify("AGY login terminal closed. Run /agy-discover to verify access and refresh the model list. No task was submitted.", "info");
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : "AGY login could not start", "error"); }
    },
  });
  pi.registerCommand("agy-stop", {
    description: "Revoke AGY capabilities and confirm Linux cleanup; never replay the stopped task",
    handler: async (_args, ctx) => {
      ctx.abort();
      try { await runtime.stop("Explicit /agy-stop"); ctx.ui.notify("This session’s AGY producer has stopped. Existing tool effects were not rolled back. To switch accounts, use /agy-login; to inspect local blockers, use /agy-login status.", "info"); }
      catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    },
  });
  pi.registerCommand("agy-reset", {
    description: "Recover stale AGY registry entries only after Linux identity checks confirm no owned process survives",
    handler: async (_args, ctx) => {
      try {
        if (runtime.config.runner?.mode === "native") throw new Error("/agy-reset manages the dedicated WSL registry only; no native processes were changed.");
        const report = await runtime.reset();
        ctx.ui.notify(`AGY recovery verified: ${JSON.stringify(report)}. Existing tool effects were not rolled back and tasks were not replayed. Use /agy-discover or submit a new explicit input to continue.`, "info");
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    },
  });
  pi.registerCommand("agy-debug", {
    description: "Enable bounded metadata/content tracing, disable it, or inspect trace status",
    handler: async (args, ctx) => {
      const match = /^(on|content|off|status)(?:\s+([\s\S]+))?$/.exec(args.trim() || "status");
      if (!match || ((match[1] === "off" || match[1] === "status") && match[2])) {
        ctx.ui.notify("Usage: /agy-debug on [directory] | content [directory] | off | status", "info"); return;
      }
      try {
        if (match[1] === "off") await debug.disable();
        else if (match[1] !== "status") {
          const mode = match[1] === "content" ? "content" : "metadata";
          if (mode === "content") ctx.ui.notify("Content tracing can retain sensitive task text despite redaction. Protect the local trace files; images and credentials are not recorded verbatim.", "warning");
          await debug.enable(resolve(ctx.cwd, match[2]?.trim() || join(".omp", "agy-debug")), mode);
        }
        ctx.ui.notify(JSON.stringify(debug.status()), "info");
      } catch (error) { ctx.ui.notify(error instanceof Error ? error.message : String(error), "error"); }
    },
  });
  pi.on("session_start", async (_event, ctx) => {
    sessionContext = ctx;
    bindProviderSession(ctx.sessionManager.getSessionId(), runtime);
    restoreQuarantine(ctx);
    attachDisplay();
    const trace = debug.status();
    if (trace.state === "failed") ctx.ui.notify(`AGY debug tracing failed: ${trace.error ?? "unknown error"}`, "warning");
    else if (trace.state === "enabled" && !trace.truncated && trace.mode === "content") ctx.ui.notify("AGY content tracing is enabled; local trace files can contain sensitive task text despite redaction.", "warning");
    if (discoveryError) ctx.ui.notify(discoveryError, "error");
    updater.startup(ctx);
  });
  const rebuildForHistory = async (ctx: ExtensionContext, reason: string) => {
    sessionContext = ctx; bindProviderSession(ctx.sessionManager.getSessionId(), runtime);
    await runtime.stop(`OMP ${reason}: rebuild from effective history`, false);
    if (sessionContext !== ctx) return; // A newer lifecycle attachment or shutdown owns the display.
    restoreQuarantine(ctx);
    // History navigation can clear host widgets even when cached rows are unchanged.
    attachDisplay();
  };
  pi.on("session_switch", async (_event, ctx) => { await rebuildForHistory(ctx, "session_switch"); });
  pi.on("session_branch", async (_event, ctx) => { await rebuildForHistory(ctx, "session_branch"); });
  pi.on("session_compact", async (_event, ctx) => { await rebuildForHistory(ctx, "session_compact"); });
  pi.on("session_tree", async (_event, ctx) => { await rebuildForHistory(ctx, "session_tree"); });
  pi.on("agent_end", async event => {
    if (!event.willContinue && runtime.snapshot().phase === "active") await runtime.stop("OMP agent ended with unfinished ACP/MCP work");
    if (!event.willContinue) toolOrigins.clear();
    void display.refresh();
  });
  pi.on("session_shutdown", async () => {
    updater.dispose();
    sessionContext = undefined;
    display.dispose(); toolOrigins.clear();
    unbindProviderSession(runtime);
    try { await runtime.stop("OMP extension session shutdown"); }
    finally { await debug.close(); }
  });
  if (runtime.config.discovery === "startup" && !liveCatalogs.has(catalogKey(runtime.config))) {
    try { await register(); }
    catch (error) { discoveryError = error instanceof Error ? error.message : String(error); }
  }
}

export { ProviderRuntime, SessionController, discoverModels, readConfig };
