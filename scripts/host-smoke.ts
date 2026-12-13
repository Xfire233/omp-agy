// bun scripts/host-smoke.ts [omp executable or node_modules/@oh-my-pi/pi-coding-agent/dist/cli.js]
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { removeSmokeRoot } from "./smoke-cleanup.ts";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Host } from "./acceptance.ts";

const provider = "host-smoke";
const model = "local-commands-only";
const names = ["agy-status", "agy-doctor"] as const;
function assert(value: unknown, message: string): asserts value { if (!value) throw new Error(message); }

function environment(root: string): Record<string, string> {
  const home = join(root, "home");
  const temp = join(root, "tmp");
  const env: Record<string, string> = {
    HOME: home, USERPROFILE: home, APPDATA: join(home, "AppData", "Roaming"), LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_CACHE_HOME: join(home, ".cache"), XDG_STATE_HOME: join(home, ".local", "state"),
    TMPDIR: temp, TMP: temp, TEMP: temp, PI_CODING_AGENT_DIR: join(home, ".omp", "agent"),
    PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"), NO_COLOR: "1", CI: "1",
    OMP_DAEMON_DIR: join(root, "daemon"), OMP_DAEMON_IDLE_GRACE_MS: "100",
    OMP_AGY_DISCOVERY: "ondemand", OMP_AGY_WSL_PATH: join(root, "no-wsl.exe"),
  };
  for (const key of ["PATH", "SystemRoot", "WINDIR", "ComSpec", "PATHEXT"]) {
    const value = process.env[key]; if (value) env[key] = value;
  }
  return env;
}

async function localCommand(host: Host, name: typeof names[number]): Promise<string> {
  // Unknown slash commands can become model input. Require BOTH extension registrations
  // before the first submission and check again before the second. Never use a fallback.
  const state = await host.request({ type: "get_state" });
  assert(state.model?.provider === provider && state.model.id === model, "Host did not select the isolated catalog entry");
  await host.requireExtensionCommands(names);
  const offset = host.ui.length;
  const response = await host.prompt(`/${name}`);
  const local = response.type === "prompt_result" ? response.status === "completed" && response.agentInvoked === false : response.data?.agentInvoked === false;
  assert(local, `/${name} was not handled locally (${response.type}, ${response.status})`);
  const notices = host.ui.slice(offset).filter(frame => frame.method === "notify");
  assert(notices.length === 1 && notices[0].notifyType === "info" && typeof notices[0].message === "string", `Expected one /${name} info notice`);
  return notices[0].message;
}

export async function check(root: string, executable: string): Promise<void> {
  const env = environment(root);
  assert(resolve(homedir()) === env.HOME && process.env.PI_CODING_AGENT_DIR === env.PI_CODING_AGENT_DIR,
    "Could not isolate home and agent directory; refusing to launch OMP");
  // Test the module loading boundary: a static import reads pi-utils dotenv
  // files before the isolated home and project have been established.
  const { Host } = await import("./acceptance.ts");
  const host = new Host(join(root, "trace.jsonl"), [root], 60_000);
  // Leave cleanup commands disabled: EOF only, including on load failure; no /agy-stop.
  let interrupted = false;
  const interrupt = () => { interrupted = true; void host.close().catch(() => {}); };
  process.once("SIGINT", interrupt); process.once("SIGTERM", interrupt);
  try {
    await host.start(executable, process.cwd(), env, ["--mode", "rpc-ui", "--no-session", "--no-title", "--no-prewalk",
      "--no-extensions", "--no-skills", "--no-context-files", "-e", process.env.OMP_AGY_SMOKE_ENTRY ?? resolve(import.meta.dir, "../index.ts"),
      "--config", join(root, "config.yml"), "--model", `${provider}/${model}`]);
    await host.requireExtensionCommands(["agy", "agy-update"]);
    const status = JSON.parse(await localCommand(host, "agy-status"));
    assert(status.type === "omp-agy-status" && status.phase === "stopped" && status.busy === false &&
      status.providerInvocations === 0 && Array.isArray(status.advertisedModels) && status.advertisedModels.length === 0,
      "Expected idle, undiscovered /agy-status JSON");
    const doctor = await localCommand(host, "agy-doctor");
    assert(doctor.startsWith("AGY doctor (local only)") && doctor.includes("Authentication and quota: not checked."), "Expected local-only /agy-doctor report");
    assert(/OMP: (?:unknown|\d+\.\d+\.\d+); lookup: (?:find|getAll);/.test(doctor), "Unexpected OMP capability report");
    assert(!host.events.length && host.promptResults.every(frame => frame.agentInvoked === false) && !host.textDeltaCount, "Unexpected generation or tool activity");
  } catch (error) {
    throw new Error(`OMP ${host.ompVersion ?? "version probe"}: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    await host.close();
    process.removeListener("SIGINT", interrupt); process.removeListener("SIGTERM", interrupt);
  }
  assert(!interrupted && !host.cleanupIssue && host.exitCode === 0, "OMP interrupted or failed to shut down cleanly");
  console.log(JSON.stringify({ ompVersion: host.ompVersion, extension: "loaded", status: "stopped", doctor: "local", agentInvoked: false }));
}

async function main(argv: string[]): Promise<void> {
  assert(argv.length <= 1, "Usage: bun scripts/host-smoke.ts [omp executable or cli.js]");
  const executable = argv[0] ? resolve(argv[0]) : Bun.which("omp") ?? Bun.which("omp.exe");
  assert(executable, "OMP unavailable on PATH; supply the executable or dist/cli.js");
  const root = await mkdtemp(join(resolve(tmpdir()), "omp-agy-host-"));
  try {
    const env = environment(root);
    if (process.env.OMP_AGY_SMOKE_ENTRY) env.OMP_AGY_SMOKE_ENTRY = resolve(process.env.OMP_AGY_SMOKE_ENTRY);
    const project = join(root, "project");
    await Promise.all([project, env.TEMP, env.PI_CODING_AGENT_DIR, env.PI_CODING_AGENT_SESSION_DIR].map(path => mkdir(path, { recursive: true })));
    // RPC requires a selected model even for local commands. No usable endpoint or credential.
    await writeFile(join(env.PI_CODING_AGENT_DIR, "models.yml"), Bun.YAML.stringify({ providers: {
      [provider]: { baseUrl: "https://host-smoke.invalid/v1", api: "openai-responses", apiKey: "not-a-credential", models: [{ id: model }] },
    } }), { flag: "wx" });
    await writeFile(join(root, "config.yml"), 'providers:\n  cacheWarming: "off"\nretry:\n  enabled: false\ncompaction:\n  enabled: false\n', { flag: "wx" });
    // Start a fresh Bun runtime: changing HOME in-process does not guarantee
    // that cached home/config paths change. Only this parent removes its own mkdtemp.
    const entry = `import { check } from ${JSON.stringify(import.meta.url)}; await check(${JSON.stringify(root)}, ${JSON.stringify(executable)});`;
    const worker = Bun.spawn([process.execPath, "--no-env-file", "-e", entry], {
      env, cwd: project, stdin: "ignore", stdout: "inherit", stderr: "inherit",
    });
    const interrupt = () => worker.kill("SIGTERM");
    process.once("SIGINT", interrupt); process.once("SIGTERM", interrupt);
    try { if (await worker.exited !== 0) process.exitCode = 1; }
    finally { process.removeListener("SIGINT", interrupt); process.removeListener("SIGTERM", interrupt); }
  } finally {
    await removeSmokeRoot(root);
  }
}

if (import.meta.main) main(process.argv.slice(2)).catch(error => {
  console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1;
});
