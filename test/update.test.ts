import { expect, test } from "bun:test";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { updatePolicy } from "../src/update.ts";

const oid = "a".repeat(40), peeled = "b".repeat(40);
const DAY = 86_400_000;

async function isolated(check: (fixture: ReturnType<typeof fixtureFor>) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), "omp-agy-update-"));
  try { await check(fixtureFor(home)); } finally { rmSync(home, { recursive: true, force: true }); }
}

function fixtureFor(home: string) {
  const root = join(home, "one"), other = join(home, "two");
  mkdirSync(root); mkdirSync(other);
  const notices: string[] = [];
  const ctx = { mode: "tui", hasUI: true, agent: { kind: "main" }, ui: { notify(text: string) { notices.push(text); } } } as unknown as ExtensionContext;
  const state = { idle: true, tty: true, now: Date.now(), queries: 0, tags: `${oid}\trefs/tags/v1.10.0`, fail: false };
  const installs: (string | { tag: string; oid: string })[] = [];
  const io: Parameters<typeof updatePolicy>[3] = {
    home, now: () => state.now, tty: () => state.tty,
    async listTags() {
      state.queries++;
      if (state.fail) throw new Error("private repo path\x1b[2J");
      return state.tags;
    },
    executables: () => ({ host: join(home, "omp"), bun: join(home, "bun") }),
    async install(release, options) {
      if (!options.canApply() || !statSync(options.stateDir).isDirectory()) throw new Error("unsafe install");
      installs.push(release);
      return "Restart OMP.";
    },
  };
  const create = (path = root, version = "1.9.0") => updatePolicy(path, version, () => state.idle, io);
  return { ctx, notices, state, installs, io, create, other };
}

test("manual update selects the numeric stable maximum and uses its peeled commit in either order", () => isolated(async ({ state, ctx, create, installs }) => {
  const tags = [state.tags, `${peeled}\trefs/tags/v1.10.0^{}`, `${oid}\trefs/tags/v1.9.99`, `${oid}\trefs/tags/v2.0.0-rc.1`,
    `${oid}\trefs/tags/v02.0.0`, `${oid}\trefs/tags/v2.0.0+meta`, `${oid}\trefs/tags/v3.0.0^{}`, `bad\trefs/tags/v4.0.0`];
  for (const order of [tags.join("\r\n"), tags.reverse().join("\n")]) {
    state.tags = order;
    await create().command("", ctx);
  }
  expect(installs).toEqual(Array(2).fill({ tag: "v1.10.0", oid: peeled }));
}));

test("no stable tags, equal versions and older releases never install", () => isolated(async ({ state, ctx, create, installs, notices }) => {
  for (const version of ["1.10.0", "2.0.0"]) await create(undefined, version).command("", ctx);
  state.tags = `${oid}\trefs/tags/v9.0.0-beta`;
  await create().command("check", ctx);
  await create().command("", ctx);
  expect(notices.at(-1)).toContain("No stable");
  expect(installs).toEqual([]);
}));

test("only first local main startup checks; failures consume 24 hours across sessions but not installations", () => isolated(async ({ state, ctx, create, other, notices, installs }) => {
  const updater = create();
  state.fail = true;
  await updater.startup({ ...ctx, mode: "rpc" });
  await updater.startup({ ...ctx, hasUI: false });
  await updater.startup({ ...ctx, agent: { ...ctx.agent, kind: "sub" } } as ExtensionContext);
  state.tty = false;
  await updater.startup(ctx);
  expect(state.queries).toBe(0);
  state.tty = true;
  await Promise.all([updater.startup(ctx), create().startup(ctx)]);
  expect(state.queries).toBe(1);
  expect(notices).toEqual([]);
  state.fail = false;
  state.now += DAY - 1;
  await create().startup(ctx);
  expect(state.queries).toBe(1);
  await create(other).startup(ctx);
  expect(state.queries).toBe(2);
  state.now++;
  await updater.startup(ctx);
  expect(state.queries).toBe(2);
  await create().startup(ctx);
  expect(state.queries).toBe(3);
  expect(notices.at(-1)).toContain("v1.10.0");
  expect(installs).toEqual([]);
}));

test("off silences startup, manual check stays read-only, auto opts in and rollback prevents reapplication", () => isolated(async ({ state, ctx, create, installs }) => {
  await create().command("off", ctx);
  await create().startup(ctx);
  expect(state.queries).toBe(0);
  await create().command("check", ctx);
  await create().startup(ctx);
  expect(state.queries).toBe(1);
  await create().command("auto", ctx);
  await create().command("check", ctx);
  expect(installs).toEqual([]);
  await create().startup(ctx);
  expect(installs).toEqual([{ tag: "v1.10.0", oid }]);
  await create().command("rollback", ctx);
  state.now += DAY;
  await create().startup(ctx);
  expect(state.queries).toBe(4);
  expect(installs).toEqual([{ tag: "v1.10.0", oid }, "rollback"]);
}));

test("RPC, subagents, non-TTY and busy callers cannot apply or change policy; RPC check sanitizes errors", () => isolated(async ({ state, ctx, create, installs, notices }) => {
  const rpc = { ...ctx, mode: "rpc" } as ExtensionContext;
  const updater = create();
  const sub = { ...ctx, agent: { ...ctx.agent, kind: "sub" } } as ExtensionContext;
  for (const [context, tty, idle] of [[rpc, true, true], [sub, true, true], [ctx, false, true], [ctx, true, false]] as const) {
    state.tty = tty;
    state.idle = idle;
    for (const action of ["", "rollback", "auto", "off"]) await updater.command(action, context);
  }
  state.idle = true;
  expect(state.queries).toBe(0);
  await updater.startup(ctx);
  expect(state.queries).toBe(1);
  expect(installs).toEqual([]);
  state.fail = true;
  await updater.command("check", rpc);
  expect(state.queries).toBe(2);
  expect(notices.at(-1)).toContain("failed");
  expect(notices.join(" ")).not.toContain("private repo path");
}));

test("lost idle permission, off or disposal during a tag lookup prevent installation", () => isolated(async ({ state, ctx, create, io, installs }) => {
  for (const event of ["busy", "off", "dispose"]) {
    const updater = create();
    state.now += DAY;
    state.idle = true;
    await updater.command("auto", ctx);
    const started = Promise.withResolvers<void>(), response = Promise.withResolvers<string>();
    io.listTags = async () => { started.resolve(); return response.promise; };
    const pending = event === "busy" ? updater.command("", ctx) : updater.startup(ctx);
    await started.promise;
    if (event === "busy") state.idle = false;
    if (event === "off") await updater.command("off", ctx);
    if (event === "dispose") updater.dispose();
    response.resolve(state.tags);
    await pending;
  }
  expect(installs).toEqual([]);
}));
