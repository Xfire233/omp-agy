import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { createHash, randomUUID } from "node:crypto";
import { accessSync, chmodSync, constants, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { installRelease, Refusal, trustedGit } from "./update-install.ts";

const REMOTE = "https://github.com/Xfire233/omp-agy.git";
const DAY = 86_400_000;
const VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const BLOCKED = "Use the idle main OMP TUI in a local terminal. Stop active AGY sessions first.";
type Release = { tag: string; oid: string };

// Compare canonical decimal components without rounding large version numbers.
function newer(a: string, b: string): boolean {
  const left = a.split("."), right = b.split(".");
  for (let i = 0; i < 3; i++) {
    if (left[i].length !== right[i].length) return left[i].length > right[i].length;
    if (left[i] !== right[i]) return left[i] > right[i];
  }
  return false;
}

function latest(output: string): Release | undefined {
  let best: Release | undefined;
  const peeled = new Map<string, string>();
  for (const line of output.split(/\r?\n/)) {
    const match = /^([0-9a-f]{40})\trefs\/tags\/(v[\d.]+)(\^\{\})?$/.exec(line);
    if (!match) continue;
    const [, oid, tag, suffix] = match;
    if (!VERSION.test(tag.slice(1))) continue;
    if (suffix) peeled.set(tag, oid);
    else if (!best || newer(tag.slice(1), best.tag.slice(1))) best = { tag, oid };
  }
  if (best) best.oid = peeled.get(best.tag) ?? best.oid;
  return best;
}

async function listTags(cwd: string, signal: AbortSignal): Promise<string> {
  const git = trustedGit();
  // No inherited repository, URL rewrites, credential prompts or project PATH.
  const child = Bun.spawn([git, "-c", "http.followRedirects=false", "ls-remote", "--tags", REMOTE], {
    cwd, signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]), stdin: "ignore", stdout: "pipe", stderr: "ignore",
    env: {
      PATH: dirname(git), SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR,
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_CEILING_DIRECTORIES: dirname(cwd), GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "https",
      GIT_HTTP_LOW_SPEED_LIMIT: "1", GIT_HTTP_LOW_SPEED_TIME: "15",
    },
  });
  const [status, text] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (status !== 0) throw new Error("Tag lookup failed");
  return text;
}

function executables() {
  const host = realpathSync(process.execPath);
  if (!/^omp(?:[-.].*)?$/i.test(basename(host))) throw new Error("Compiled OMP required");
  const paths = process.platform === "win32" ? [join(homedir(), ".bun", "bin", "bun.exe")]
    : [join(homedir(), ".bun", "bin", "bun"), "/usr/local/bin/bun", "/opt/homebrew/bin/bun", "/usr/bin/bun"];
  for (const path of paths) {
    if (!isAbsolute(path) || !statSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    accessSync(path, constants.X_OK);
    return { host, bun: realpathSync(path) };
  }
  throw new Error("Bun not found");
}

function stateDirectory(home: string, root: string): string {
  if (!isAbsolute(home)) throw new Error("User home required");
  const key = createHash("sha256").update(process.platform === "win32" ? root.toLowerCase() : root).digest("hex");
  const parent = join(home, ".omp-agy-updates"), dir = join(parent, key);
  for (const path of [parent, dir]) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const info = lstatSync(path);
    if (!info.isDirectory() || (process.platform !== "win32" && process.getuid && info.uid !== process.getuid())) throw new Error("Unsafe state directory");
    if (process.platform !== "win32" && (info.mode & 0o077)) chmodSync(path, 0o700);
  }
  return dir;
}

function read(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function save(path: string, value: string) {
  const tmp = `${path}.${randomUUID()}`;
  writeFileSync(tmp, value, { flag: "wx", mode: 0o600 });
  try { renameSync(tmp, path); } finally { rmSync(tmp, { force: true }); }
}

// Claim before spawning Git, including when it fails. A competing OMP process
// may only claim the same previous timestamp once; never lock across network I/O.
function claim(dir: string, now: number): boolean {
  const path = join(dir, "last-check");
  const previous = Number(read(path) ?? 0);
  if (!Number.isSafeInteger(previous) || (previous && now - previous < DAY)) return false;
  const lock = `${path}.lock`;
  if (now - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? now) >= DAY) rmSync(lock, { force: true });
  try { writeFileSync(lock, "", { flag: "wx", mode: 0o600 }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  try {
    if (Number(read(path) ?? 0) !== previous) return false;
    save(path, String(now));
    return true;
  } finally { rmSync(lock, { force: true }); }
}

interface Runtime {
  home: string;
  now(): number;
  tty(): boolean;
  listTags: typeof listTags;
  executables: typeof executables;
  install: typeof installRelease;
}

export function updatePolicy(root: string, currentVersion: string, canApply: () => boolean, io: Runtime) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let started = false, applying = false;
  const interactive = (ctx: ExtensionContext) => ctx.mode === "tui" && ctx.hasUI && ctx.agent?.kind === "main" && io.tty();

  async function run(action: string, ctx: ExtensionContext, background: boolean) {
    const notify = (message: string, level: "info" | "warning" = "info") => {
      if (!signal.aborted) ctx.ui.notify(message, level);
    };
    const allowed = () => !signal.aborted && interactive(ctx) && canApply();
    let installing = false;
    try {
      if (!["", "check", "auto", "off", "rollback"].includes(action)) return notify("Usage: /agy-update [check|auto|off|rollback]", "warning");
      if (action !== "check" && (!allowed() || applying)) return notify(BLOCKED, "warning");
      const canonical = await realpath(root);
      if (signal.aborted || (background && !interactive(ctx))) return;
      const dir = stateDirectory(io.home, canonical);
      const modePath = join(dir, "mode");
      const mode = read(modePath) ?? "notify";
      if (action !== "check" && (!allowed() || applying)) return notify(BLOCKED, "warning");
      if (action === "auto" || action === "off") {
        save(modePath, action);
        return notify(action === "auto" ? "Automatic updates enabled for future startup checks." : "Background update checks and automatic updates disabled.");
      }
      if (background && ((mode !== "notify" && mode !== "auto") || !claim(dir, io.now()))) return;
      let release: Release | "rollback" = "rollback";
      if (action !== "rollback") {
        if (!VERSION.test(currentVersion)) throw new Error("Invalid installed version");
        const candidate = latest(await io.listTags(dir, signal));
        if (signal.aborted || (background && (!interactive(ctx) || read(modePath) === "off"))) return;
        if (!candidate || !newer(candidate.tag.slice(1), currentVersion)) {
          if (!background) notify(candidate ? `omp-agy ${currentVersion}: no newer stable release (latest ${candidate.tag}).` : "No stable vX.Y.Z tags found.");
          return;
        }
        if (action === "check" && (!background || mode !== "auto" || !allowed())) {
          return notify(`omp-agy ${currentVersion} → ${candidate.tag} available. Run /agy-update when idle.`);
        }
        release = candidate;
      }
      const stillAllowed = () => allowed() && (!background || read(modePath) === "auto");
      if (applying || !stillAllowed()) return notify(BLOCKED, "warning");
      applying = installing = true;
      const tools = io.executables();
      // Disable before rollback so even an interrupted restart cannot reapply the release.
      if (release === "rollback" && mode === "auto") save(modePath, "notify");
      notify(await io.install(release, { ...tools, root: canonical, stateDir: dir, canApply: stillAllowed }));
    } catch (error) {
      if (installing) notify(error instanceof Refusal ? `omp-agy: ${error.message}` : "omp-agy update or rollback failed. Check the installation, OMP and Bun before retrying.", "warning");
      else if (!background) notify("omp-agy update request failed. Check Git, connectivity and user state permissions.", "warning");
    } finally {
      if (installing) applying = false;
    }
  }

  return {
    async startup(ctx: ExtensionContext) {
      if (started || signal.aborted || !interactive(ctx)) return;
      started = true;
      await run("check", ctx, true);
    },
    command: (args: string, ctx: ExtensionContext) => run(args.trim(), ctx, false),
    dispose: () => lifetime.abort(),
  };
}

export function createUpdater(root: string, currentVersion: string, canApply: () => boolean) {
  const updater = updatePolicy(root, currentVersion, canApply, {
    home: homedir(), now: Date.now, tty: () => !!(process.stdin.isTTY && process.stdout.isTTY && process.stderr.isTTY),
    listTags, executables, install: installRelease,
  });
  return { ...updater, startup(ctx: ExtensionContext) { void updater.startup(ctx); } };
}
