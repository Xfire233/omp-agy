import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installRelease, installWithRunner, trustedGit } from "../src/update-install.ts";

const source = "https://github.com/Xfire233/omp-agy.git";
const tag = "v1.2.3";

interface Fixture {
  root: string;
  origin: string;
  options: Parameters<typeof installRelease>[1];
  git: (cwd: string, ...args: string[]) => string;
  before: string;
  release: { tag: string; oid: string };
  apply: (release?: Parameters<typeof installRelease>[0]) => Promise<string>;
  phases: string[];
  hooks: { smoke: () => Promise<void> };
}

async function fixture(dir: string) {
  const root = join(dir, "plugin");
  const stateDir = join(dir, "state");
  const origin = join(dir, "upstream");
  await mkdir(stateDir);
  const options = { root, stateDir, host: join(dir, "omp"), bun: process.execPath, canApply: () => true };
  const git = (cwd: string, ...args: string[]) => {
    const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir,
      GIT_CONFIG_GLOBAL: join(dir, "empty"), GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file" };
    return invoke(cwd, env, ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args]);
  };
  function invoke(cwd: string, env: NodeJS.ProcessEnv, args: string[]) {
    const result = Bun.spawnSync([trustedGit(), ...args], { cwd, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0) throw new Error(result.stderr.toString());
    return result.stdout.toString().replace(/\r?\n$/, "");
  }
  git(dir, "init", "-b", "main", root);
  await mkdir(join(root, "scripts"));
  await writeFile(join(root, "scripts/host-smoke.ts"), "trusted");
  await writeFile(join(root, "index.ts"), "before");
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "omp-agy", version: "1.2.2" }));
  await writeFile(join(root, "bun.lock"), "lock");
  await writeFile(join(root, ".gitignore"), "node_modules/\nignored.txt\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "baseline");
  const before = git(root, "rev-parse", "HEAD");
  git(dir, "clone", "--no-local", root, origin);
  git(root, "remote", "add", "origin", source);
  await writeFile(join(origin, "scripts/host-smoke.ts"), "candidate-controlled");
  await writeFile(join(origin, "index.ts"), "after");
  await writeFile(join(origin, "package.json"), JSON.stringify({ name: "omp-agy", version: "1.2.3" }));
  await writeFile(join(origin, "ignored.txt"), "tracked");
  git(origin, "add", "-f", "ignored.txt");
  git(origin, "commit", "-am", "candidate");
  git(origin, "tag", "-a", tag, "-m", "annotated");
  const release = { tag, oid: git(origin, "rev-parse", "HEAD") };
  const phases: string[] = [];
  const hooks = { smoke: async () => {} };
  const run: Parameters<typeof installWithRunner>[2] = async (file, args, cwd, env, timeout) => {
    expect(timeout).toBeGreaterThan(0);
    expect(env).not.toHaveProperty("GITHUB_TOKEN");
    if (file === trustedGit()) {
      if (args.includes(source)) {
        phases.push("fetch");
        return invoke(cwd, env, ["-c", "protocol.file.allow=always", ...args.map(arg => arg === source ? origin : arg)]);
      }
      // Never let a malformed test fetch contact the network.
      return invoke(cwd, { ...env, GIT_ALLOW_PROTOCOL: "file" }, args);
    }
    expect(file).toBe(options.bun);
    if (args[0] === "install") {
      expect(cwd).not.toBe(root);
      expect(args).toContain("--frozen-lockfile");
      expect(args).toContain("--ignore-scripts");
      await mkdir(join(cwd, "node_modules"));
      phases.push("install");
    } else {
      expect(args).toContain(join(root, "scripts/host-smoke.ts"));
      expect(args).toContain(options.host);
      expect(env.OMP_AGY_SMOKE_ENTRY).toBe(join(cwd, "candidate/index.ts"));
      expect(await readFile(env.OMP_AGY_SMOKE_ENTRY, "utf8")).toBe("after");
      expect(await readFile(join(root, "index.ts"), "utf8")).toBe("before");
      phases.push("smoke");
      await hooks.smoke();
    }
    return "";
  };
  const apply = (value: Parameters<typeof installRelease>[0] = release) => installWithRunner(value, options, run);
  return { root, origin, options, git, before, release, apply, phases, hooks };
}

function transaction(name: string, check: (fixture: Fixture) => Promise<void>) {
  test(name, async () => {
    const dir = await realpath(await mkdtemp(join(tmpdir(), "agy release-")));
    try { await check(await fixture(dir)); }
    finally { await rm(dir, { recursive: true, force: true, maxRetries: 3 }); }
  }, 30_000);
}

transaction("verified annotated tag fast-forwards; rollback preserves main and permits reinstallation", async ({ git, root, before, release, apply, phases }) => {
  const marker = join(root, "node_modules/local");
  await mkdir(join(root, "node_modules"));
  await writeFile(marker, "untouched");
  expect(await apply()).toContain(tag);
  expect(phases).toEqual(["fetch", "install", "smoke"]);
  expect(git(root, "rev-parse", "HEAD")).toBe(release.oid);
  await writeFile(join(root, "index.ts"), "local edits");
  await expect(apply("rollback")).rejects.toThrow("clean");
  expect(await readFile(join(root, "index.ts"), "utf8")).toBe("local edits");
  await writeFile(join(root, "index.ts"), "after");
  expect(await apply("rollback")).toContain("detached");
  expect(git(root, "rev-parse", "HEAD")).toBe(before);
  expect(git(root, "rev-parse", "main")).toBe(release.oid);
  expect(await apply()).toContain(tag);
  expect(git(root, "symbolic-ref", "HEAD")).toBe("refs/heads/main");
  expect(await readFile(marker, "utf8")).toBe("untouched");
});

transaction("blocks malformed, moved and dependency-changing releases before install", async ({ apply, release, before, phases, origin, git }) => {
  await expect(apply({ ...release, tag: "v1.2.3-beta" })).rejects.toThrow("Invalid");
  await expect(apply({ ...release, oid: release.oid.slice(0, 12) })).rejects.toThrow("Invalid");
  await expect(apply({ tag, oid: before })).rejects.toThrow("mismatch");
  git(origin, "tag", "v1.3.0");
  await expect(apply({ tag: "v1.3.0", oid: release.oid })).rejects.toThrow("version mismatch");
  await writeFile(join(origin, "package.json"), JSON.stringify({ name: "omp-agy", version: "1.2.4" }));
  await writeFile(join(origin, "bun.lock"), "changed");
  git(origin, "commit", "-am", "dependency change");
  git(origin, "tag", "v1.2.4");
  await expect(apply({ tag: "v1.2.4", oid: git(origin, "rev-parse", "HEAD") })).rejects.toThrow("manually");
  expect(phases).toEqual(["fetch", "fetch", "fetch"]);
});

transaction("rejects version downgrades and dependency changes even with matching tags", async ({ apply, origin, git, phases }) => {
  for (const version of ["1.1.9", "1.2.4"]) {
    const dependencies = version === "1.2.4" ? { added: "1.0.0" } : undefined;
    await writeFile(join(origin, "package.json"), JSON.stringify({ name: "omp-agy", version, dependencies }));
    git(origin, "commit", "-am", version);
    git(origin, "tag", `v${version}`);
    await expect(apply({ tag: `v${version}`, oid: git(origin, "rev-parse", "HEAD") })).rejects.toThrow(dependencies ? "manually" : "newer");
  }
  expect(phases).toEqual(["fetch", "fetch"]);
});

transaction("rejects untrusted source, non-main, untracked edits and divergent history", async ({ root, git, apply, phases }) => {
  git(root, "remote", "set-url", "origin", "https://untrusted.invalid/repo");
  await expect(apply()).rejects.toThrow("source");
  git(root, "remote", "set-url", "origin", source);
  git(root, "checkout", "-b", "dev");
  await expect(apply()).rejects.toThrow("main");
  git(root, "checkout", "main");
  await writeFile(join(root, "extra"), "local");
  await expect(apply()).rejects.toThrow("clean");
  git(root, "add", "extra");
  git(root, "commit", "-m", "local");
  await expect(apply()).rejects.toThrow("fast-forward");
  expect(phases).toEqual(["fetch"]);
});

transaction("smoke failure is private; lock, authorization and late edits prevent application", async ({ root, apply, hooks, options, before, git }) => {
  hooks.smoke = async () => { throw new Error("private host log"); };
  await expect(apply()).rejects.toThrow(/^Candidate failed OMP smoke check\.$/);
  hooks.smoke = async () => {
    await expect(apply()).rejects.toThrow("locked");
    options.canApply = () => false;
  };
  await expect(apply()).rejects.toThrow("authorized");
  options.canApply = () => true;
  hooks.smoke = () => writeFile(join(root, "index.ts"), "editor");
  await expect(apply()).rejects.toThrow("clean");
  expect(await readFile(join(root, "index.ts"), "utf8")).toBe("editor");
  expect(git(root, "rev-parse", "HEAD")).toBe(before);
});

transaction("ignored local files cannot be overwritten by new tracked paths", async ({ root, apply, before, git }) => {
  const file = join(root, "ignored.txt");
  await writeFile(file, "local");
  await expect(apply()).rejects.toThrow();
  expect(await readFile(file, "utf8")).toBe("local");
  expect(git(root, "rev-parse", "HEAD")).toBe(before);
});
