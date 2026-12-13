import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join } from "node:path";

const remote = "https://github.com/Xfire233/omp-agy.git";
const stable = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const oid = /^[0-9a-f]{40}$/;
type Release = { tag: string; oid: string } | "rollback";
type Options = { root: string; stateDir: string; host: string; bun: string; canApply: () => boolean };
type Run = (file: string, args: string[], cwd: string, env: Record<string, string>, timeout: number) => Promise<string>;
type Git = (...args: string[]) => Promise<string>;

export class Refusal extends Error {}
function requireSafe(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Refusal(reason);
}

export function trustedGit(): string {
  const paths = process.platform === "win32"
    ? ["C:\\Program Files\\Git\\cmd\\git.exe", join(homedir(), "AppData/Local/Programs/Git/cmd/git.exe")]
    : ["/usr/bin/git", "/usr/local/bin/git", "/opt/homebrew/bin/git"];
  const git = paths.find(path => existsSync(path));
  requireSafe(git, "Git unavailable in trusted locations.");
  return git;
}

const execute: Run = (file, args, cwd, env, timeout) => {
  const { promise, resolve: accept, reject } = Promise.withResolvers<string>();
  const child = execFile(file, args, { cwd, env, timeout, killSignal: "SIGKILL", windowsHide: true, encoding: "utf8" },
    (error, stdout) => error ? reject(error) : accept(stdout.replace(/\r?\n$/, "")));
  child.stdin?.end();
  return promise;
};

function environment(home: string, git: string, bun: string): Record<string, string> {
  const env: Record<string, string> = {
    HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, "empty.gitconfig"), GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0",
    PATH: [dirname(git), dirname(bun), ...(process.platform === "win32" ? ["C:\\Windows\\System32", "C:\\Windows"] : ["/usr/bin", "/bin"])].join(delimiter),
  };
  for (const key of ["SystemRoot", "WINDIR", "ComSpec", "PATHEXT"]) {
    const value = process.env[key]; if (value) env[key] = value;
  }
  return env;
}

async function inspect(root: string, git: Git) {
  const dir = join(root, ".git");
  requireSafe((await lstat(dir)).isDirectory(), "Expected a standalone Git installation.");
  const config = (await git("config", "--local", "--no-includes", "--name-only", "--list")).split("\n");
  requireSafe(!config.some(key => /^(include|includeif|url|filter|http|credential|submodule|protocol|extensions|fsck)\.|^core\.(worktree|gitproxy|sshcommand|sparsecheckout|ignorestat)$|^remote\..*\.(promisor|vcs|uploadpack)$|^branch\.main\.mergeoptions$/i.test(key)),
    "Unsupported local Git configuration; install manually.");
  requireSafe(await git("config", "--get-all", "remote.origin.url") === remote &&
    await git("remote", "get-url", "--all", "origin") === remote &&
    await realpath(await git("rev-parse", "--show-toplevel")) === root, "Unexpected Git installation source.");
  const conflicts = ["index.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_START", "rebase-apply", "rebase-merge", "sequencer", "info/grafts", "shallow", "worktrees"];
  requireSafe(!conflicts.some(path => existsSync(join(dir, path))), "Git operation or worktree conflict.");
  const head = await git("rev-parse", "--verify", "HEAD");
  const main = await git("rev-parse", "--verify", "refs/heads/main");
  const branch = await git("rev-parse", "--symbolic-full-name", "HEAD");
  requireSafe(oid.test(head) && oid.test(main) && (branch === "HEAD" || (branch === "refs/heads/main" && head === main)), "Expected the main branch.");
  requireSafe(!(await git("status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none")) &&
    !(await git("ls-files", "-v", "-z")).split("\0").some(file => file && !file.startsWith("H ")), "Git working tree must be clean.");
  return { head, main, detached: branch === "HEAD" };
}

async function manifest(git: Git, commit: string) {
  const { version, ...fields }: Record<string, unknown> = JSON.parse(await git("show", `${commit}:package.json`));
  requireSafe(fields.name === "omp-agy" && typeof version === "string" && version.length <= 63 && stable.test(`v${version}`),
    "Invalid omp-agy package version.");
  return { version, fields: JSON.stringify(fields) };
}

async function compatible(git: Git, from: string, to: string, tag?: string) {
  const before = await manifest(git, from);
  const after = await manifest(git, to);
  requireSafe(!tag || after.version === tag.slice(1), "Release tag and package version mismatch.");
  const current = before.version.split(".").map(BigInt);
  const next = after.version.split(".").map(BigInt);
  const change = next.findIndex((part, index) => part !== current[index]);
  requireSafe(change !== -1 && (tag ? next[change] > current[change] : next[change] < current[change]),
    tag ? "Release version must be newer." : "Rollback version must be older.");
  const changes = await git("diff", "--no-renames", "--name-only", "-z", from, to, "--");
  requireSafe(before.fields === after.fields && !changes.split("\0").some(path => path !== "package.json" &&
    /(^|\/)(package\.json|bun\.lockb?|bunfig\.toml|\.npmrc|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|patches|node_modules)(\/|$)/i.test(path)),
    "Dependency inputs changed; install manually.");
}

/** Only called by the manual command or an explicitly enabled auto policy. */
export async function installRelease(release: Release, options: Options): Promise<string> {
  return installWithRunner(release, options, execute);
}

/** Process boundary for offline transaction tests; the production entry always uses execFile. */
export async function installWithRunner(release: Release, options: Options, run: Run): Promise<string> {
  let failure = "Cannot prepare plugin update.";
  try {
    const { host, bun } = options;
    requireSafe(options.canApply() === true, "Update not authorized or plugin busy.");
    requireSafe(release === "rollback" || (typeof release.tag === "string" && release.tag.length <= 64 && stable.test(release.tag) &&
      typeof release.oid === "string" && oid.test(release.oid)), "Invalid stable release.");
    const root = await realpath(options.root);
    const state = await realpath(options.stateDir);
    const executable = trustedGit();
    const lock = join(state, "install.lock");
    failure = "Update locked or state unavailable.";
    await mkdir(lock, { mode: 0o700 });
    try {
      const temp = await mkdtemp(join(lock, "stage-"));
      const env = environment(temp, executable, bun);
      const inRepo = (cwd: string): Git => (...args) => run(executable, ["-c", `core.hooksPath=${join(temp, "no-hooks")}`,
        "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false", "-c", "gc.auto=0", "-c", "http.followRedirects=false",
        ...(process.platform === "win32" ? ["-c", "http.sslBackend=schannel", "-c", "core.longpaths=true"] : []),
        "-c", "fetch.fsckObjects=true", ...args], cwd, env, args.includes("fetch") ? 60_000 : 15_000);
      const git = inRepo(root);
      failure = "Cannot verify Git installation.";
      const initial = await inspect(root, git);
      const { head, main, detached } = initial;
      const receipt = (tip: string) => join(state, `previous-${tip}`);
      const rollback = join(state, "detached");
      const save = async (path: string, value: string) => {
        const pending = join(lock, "pending");
        await writeFile(pending, value, { flag: "wx", mode: 0o600 });
        await rename(pending, path);
      };
      // Explicitly check ignored files and symlink parents too, independently of Git checkout.
      const guardPaths = async (to: string) => {
        const added = await git("diff", "--no-renames", "--name-only", "--diff-filter=A", "-z", head, to, "--");
        for (const path of added.split("\0")) {
          if (!path) continue;
          const destination = join(root, path);
          let absolute = root;
          for (const part of path.split("/")) {
            absolute = join(absolute, part);
            try {
              requireSafe((await lstat(absolute)).isDirectory() && absolute !== destination, "Local worktree conflict.");
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === "ENOENT") break;
              throw error;
            }
          }
        }
      };
      const apply = async (...args: string[]) => {
        const now = await inspect(root, git);
        requireSafe(now.head === head && now.main === main && now.detached === detached, "Installation changed during update.");
        requireSafe(options.canApply() === true, "Update no longer authorized or plugin busy.");
        failure = "Git could not apply the update; inspect the working tree.";
        await git(...args);
      };
      if (release === "rollback") {
        failure = "No verified previous installation.";
        requireSafe(!detached, "Expected the main branch.");
        const previous = await readFile(receipt(main), "utf8");
        requireSafe(oid.test(previous) && previous !== main, failure);
        await git("merge-base", "--is-ancestor", previous, main);
        await compatible(git, main, previous);
        await guardPaths(previous);
        await save(rollback, `${main}:${previous}`);
        await apply("checkout", "--no-overwrite-ignore", "--detach", previous, "--");
        return `Rolled back to ${previous.slice(0, 12)} (detached). Restart OMP; use /agy-update to restore main.`;
      }
      const { tag, oid: target } = release;
      if (detached) {
        failure = "Unrecognized detached installation.";
        requireSafe(head !== main && await readFile(rollback, "utf8") === `${main}:${head}` && await readFile(receipt(main), "utf8") === head, failure);
        await git("merge-base", "--is-ancestor", head, main);
      }
      requireSafe(isAbsolute(host) && isAbsolute(bun), "Expected absolute OMP and Bun paths.");
      failure = "Cannot verify stable release from GitHub.";
      const candidate = join(temp, "candidate");
      await inRepo(temp)("init", "--quiet", candidate);
      const staged = inRepo(candidate);
      await staged("fetch", "--no-tags", "--no-recurse-submodules", remote, `refs/tags/${tag}`);
      requireSafe(await staged("rev-parse", "--verify", "FETCH_HEAD^{commit}") === target, "Release tag target mismatch.");
      // Check ancestry against the history obtained from the pinned source, not local tags.
      failure = "Release is not a fast-forward from main.";
      await staged("merge-base", "--is-ancestor", main, target);
      failure = "Cannot verify package manifest; install manually.";
      await compatible(staged, head, target, tag);
      failure = "Cannot stage plugin release.";
      await staged("checkout", "--detach", target, "--");
      const entry = join(candidate, "index.ts");
      const smoke = join(root, "scripts/host-smoke.ts");
      await git("ls-files", "--error-unmatch", "scripts/host-smoke.ts");
      requireSafe((await lstat(entry)).isFile() && (await lstat(smoke)).isFile(), failure);
      failure = "Isolated frozen dependency install failed.";
      await run(bun, ["install", "--frozen-lockfile", "--ignore-scripts", "--no-env-file"], candidate, env, 120_000);
      failure = "Candidate failed OMP smoke check.";
      await run(bun, ["--no-env-file", smoke, host], temp, { ...env, OMP_AGY_SMOKE_ENTRY: entry }, 150_000);
      // Import only verified objects; don't update local tags, tracking refs or FETCH_HEAD.
      failure = "Cannot import verified release.";
      await git("-c", "protocol.file.allow=always", "fetch", "--no-write-fetch-head", "--no-tags", "--no-recurse-submodules", candidate, target);
      await git("merge-base", "--is-ancestor", main, target);
      await guardPaths(target);
      // A receipt is usable only at its exact new tip. Failed installs retain the old tip's receipt.
      await save(receipt(target), head);
      if (detached) await apply("checkout", "--no-overwrite-ignore", "-B", "main", target, "--");
      else await apply("merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", target);
      return `Installed ${tag}. Restart OMP.`;
    } finally {
      await rm(lock, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
    }
  } catch (error) {
    throw error instanceof Refusal ? error : new Refusal(failure);
  }
}
