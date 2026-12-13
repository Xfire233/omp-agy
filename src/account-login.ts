import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { win32 } from "node:path";
import { deadline, operationWithDeadline } from "./runner-io.ts";
import { DEFAULT_RUNNER_CONFIG, type RunnerConfig } from "./runner.ts";

export type AccountLoginContext = Pick<ExtensionContext, "mode" | "hasUI" | "agent" | "ui">;

/** Linux wrapper refusals before native AGY launches; keep in sync with account-login.sh. */
export const ACCOUNT_LOGIN_EXIT = { registryLocked: 75, activationPresent: 76 } as const;

export interface AccountLoginResult {
  /** Wrapper exit status. ACCOUNT_LOGIN_EXIT codes precede AGY launch; even zero does not verify login. */
  exitCode: number;
}
interface LegacyTerminalUI {
  stop(): void;
  start(): void;
  requestRender(force: boolean): void;
}

interface SuspendingUI {
  suspend<R>(run: () => Promise<R>): Promise<R>;
}

function supportsSuspend(ui: object): ui is SuspendingUI {
  return "suspend" in ui && typeof ui.suspend === "function";
}

function supportsLegacyTerminal(ui: object): ui is LegacyTerminalUI {
  return "stop" in ui && typeof ui.stop === "function" && "start" in ui && typeof ui.start === "function"
    && "requestRender" in ui && typeof ui.requestRender === "function";
}

const LOGIN_SCRIPT = new URL("../scripts/account-login.sh", import.meta.url);
const LOGIN_READY = new TextEncoder().encode("OMP_AGY_LOGIN_READY\n"); // scripts/account-login.sh
const LOGIN_STARTUP_MS = 30_000;
const LAUNCHER_EXIT_GRACE_MS = 250;
const STARTUP_TIMEOUT = "AGY account login startup timed out: WSL did not report readiness within 30 seconds.";
const STARTUP_CHANNEL_FAILED = "Could not read the WSL account login readiness marker.";
const LAUNCH_FAILED = "Could not run the foreground AGY account login process.";
const LOCAL_TUI_REQUIRED = "Run /agy-login in the main OMP TUI in a local Windows terminal, with stdin, stdout, and stderr attached to that terminal (no pipes or redirection).";
const { wslPath, distribution, user, home } = DEFAULT_RUNNER_CONFIG;
const windowsCwd = win32.dirname(wslPath);

/** Check before offering confirmation; does not start WSL or change terminal state. */
export function validateAccountLogin(ctx: AccountLoginContext, runner: RunnerConfig = {}): void {
  if (runner.mode === "native") throw new Error("For native AGY, manage sign-in directly with your installed CLI. /agy-login only changes the dedicated WSL account.");
  if (ctx.mode !== "tui" || !ctx.hasUI || ctx.agent?.kind !== "main" || typeof ctx.ui?.custom !== "function"
      || !process.stdin.isTTY || !process.stdout.isTTY || !process.stderr.isTTY) {
    throw new Error(LOCAL_TUI_REQUIRED);
  }
  if (process.platform !== "win32") throw new Error("AGY account login requires the dedicated Windows WSL runner.");
  for (const [key, value] of Object.entries(runner)) {
    if (key === "mode" && value === "wsl") continue;
    if (!Object.hasOwn(DEFAULT_RUNNER_CONFIG, key) ||
        (value !== undefined && value !== DEFAULT_RUNNER_CONFIG[key as keyof typeof DEFAULT_RUNNER_CONFIG])) {
      throw new Error("AGY account login only supports the default WSL runner; remove runner overrides first.");
    }
  }
}

/** Read only the fixed startup marker, never buffer or surface arbitrary child output. */
async function readLoginReady(stream: ReadableStream<Uint8Array>, signal: AbortSignal): Promise<boolean> {
  const reader = stream.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    let offset = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done && offset === 0) return false;
      if (done || value.length > LOGIN_READY.length - offset) throw new Error(STARTUP_CHANNEL_FAILED);
      for (const byte of value) if (byte !== LOGIN_READY[offset++]) throw new Error(STARTUP_CHANNEL_FAILED);
      // wsl.exe can keep the Windows pipe open even after Linux closes its end.
      if (offset === LOGIN_READY.length) return true;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

async function launchLogin(command: string[]): Promise<AccountLoginResult> {
  const startupDeadline = performance.now() + LOGIN_STARTUP_MS;
  let child: Bun.Subprocess<"inherit", "inherit", "pipe">;
  try {
    child = Bun.spawn(command, {
      stdin: "inherit", stdout: "inherit", stderr: "pipe",
      cwd: windowsCwd, env: { SystemRoot: win32.dirname(windowsCwd) },
    });
  } catch {
    // Raw spawn errors can include the command line.
    throw new Error(LAUNCH_FAILED);
  }
  const exited = child.exited.catch(() => null);
  try {
    await operationWithDeadline(Math.max(0, Math.ceil(startupDeadline - performance.now())), STARTUP_TIMEOUT, async signal => {
      let ready: boolean;
      try { ready = await readLoginReady(child.stderr, signal); }
      catch { throw new Error(STARTUP_CHANNEL_FAILED); }
      signal.throwIfAborted();
      if (performance.now() >= startupDeadline) throw new Error(STARTUP_TIMEOUT);
      if (ready) return;
      // Drain startup bytes before interpreting exit: a fast wrapper refusal can
      // exit before Bun delivers the marker. EOF without READY is never success.
      const exitCode = await deadline(exited, LAUNCHER_EXIT_GRACE_MS, LAUNCH_FAILED).catch(() => null);
      throw new Error(exitCode === null
        ? "The WSL account login startup channel closed before reporting readiness."
        : `The WSL account login process exited (${exitCode}) without reporting readiness.`);
    });
  } catch (error) {
    // Target only this launch. Exiting wsl.exe is not proof of Linux cleanup.
    try { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }
    catch { /* Report below if launcher exit cannot be confirmed. */ }
    const exitCode = await deadline(exited, LAUNCHER_EXIT_GRACE_MS, LAUNCH_FAILED).catch(() => null);
    if (exitCode === null) {
      const message = error instanceof Error ? error.message : LAUNCH_FAILED;
      throw new Error(`${message} The Windows launcher exit could not be confirmed.`);
    }
    throw error;
  }
  // Once READY is observed, sign-in runs in the terminal without a deadline.
  const exitCode = await exited;
  if (exitCode === null) throw new Error(LAUNCH_FAILED);
  return { exitCode };
}

async function foregroundLogin(command: string[]): Promise<AccountLoginResult> {
  try { process.stderr.write("\nStarting AGY account login in WSL (up to 30 seconds for startup)...\n"); }
  catch { throw new Error("Could not display the AGY account login startup status."); }
  return launchLogin(command);
}

async function runInTerminal(tui: object, command: string[]): Promise<AccountLoginResult> {
  if (supportsSuspend(tui)) {
    // OMP 19.6 owns release and restoration. Keep login errors separate from
    // host exceptions, which may contain arbitrary terminal or process data.
    let login: Promise<AccountLoginResult> | undefined;
    try {
      await tui.suspend(async () => {
        login ??= foregroundLogin(command);
        await login.catch(() => {});
      });
    } catch {
      if (!login) throw new Error("Could not release the OMP terminal for AGY account login.");
      await login.catch(() => {});
      throw new Error("Could not restore the OMP terminal after AGY account login.");
    }
    if (!login) throw new Error(LOCAL_TUI_REQUIRED);
    return login;
  }

  // OMP 19.4.1 gives the factory the TUI itself.
  if (!supportsLegacyTerminal(tui)) throw new Error(LOCAL_TUI_REQUIRED);
  try {
    try { tui.stop(); }
    catch { throw new Error("Could not release the OMP terminal for AGY account login."); }
    return await foregroundLogin(command);
  } finally {
    try { tui.start(); tui.requestRender(true); }
    catch { throw new Error("Could not restore the OMP terminal after AGY account login."); }
  }
}

/** Give the official CLI the foreground terminal; no authentication text passes through OMP. */
export async function openAccountLogin(ctx: AccountLoginContext, runner: RunnerConfig = {}): Promise<AccountLoginResult> {
  validateAccountLogin(ctx, runner);
  let source: string;
  try {
    source = (await Bun.file(LOGIN_SCRIPT).text()).replace(/\r\n/g, "\n");
    if (!source.trim()) throw new Error();
  } catch {
    throw new Error("Could not load the bundled AGY account login script.");
  }
  // Pass only repository-owned source, not user input. Base64 keeps Windows argv
  // quoting independent of the script, and bash -c leaves fd 0 free for login.
  const encoded = Buffer.from(source).toString("base64");
  const command = [wslPath, "--distribution", distribution, "--user", user, "--cd", home,
    "--exec", "/usr/bin/bash", "-p", "-c", `source <(/usr/bin/base64 -d 2>/dev/null <<<'${encoded}') --omp-startup`];

  let handoff: Promise<AccountLoginResult> | undefined;
  try {
    await ctx.ui.custom<void>(async (tui, _theme, _keys, done) => {
      if (!handoff && tui) {
        handoff = runInTerminal(tui, command);
        await handoff.catch(() => {}); // The caller receives the sanitized error below.
      }
      done();
      return { render: () => [], invalidate: () => {} };
    });
  } catch {
    // If custom UI closes while the process owns the terminal, wait for the
    // child and TUI restoration before reporting any UI failure.
    if (handoff) await handoff;
    throw new Error("Could not open the OMP terminal for AGY account login.");
  }
  // A headless custom() stub may return without invoking its factory.
  if (!handoff) throw new Error(LOCAL_TUI_REQUIRED);
  return handoff;
}
