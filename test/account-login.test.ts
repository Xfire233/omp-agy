import { expect, spyOn, test } from "bun:test";
import { openAccountLogin, type AccountLoginContext } from "../src/account-login.ts";

const windows = test.skipIf(process.platform !== "win32");
const ready = "OMP_AGY_LOGIN_READY\n";

function context(host: object, events: string[]): AccountLoginContext {
  return {
    mode: "tui", hasUI: true, agent: { kind: "main" },
    ui: {
      async custom(factory: (host: object, theme: undefined, keys: undefined, done: () => void) => Promise<unknown>) {
        await factory(host, undefined, undefined, () => events.push("done"));
      },
    },
  } as unknown as AccountLoginContext;
}

// No real WSL or account interaction, even when the test runner has a console.
async function withLauncher(marker: string, check: (events: string[], exit: (code: number) => void) => Promise<void>) {
  const events: string[] = [];
  const exited = Promise.withResolvers<number>();
  const streams = [process.stdin, process.stdout, process.stderr];
  const descriptors = streams.map(stream => Object.getOwnPropertyDescriptor(stream, "isTTY"));
  const spawn = spyOn(Bun, "spawn").mockImplementation((() => {
    events.push("launch");
    return {
      stderr: new Response(marker).body, exited: exited.promise, exitCode: null, signalCode: null,
      kill() { events.push("kill"); exited.resolve(137); },
    } as unknown as Bun.Subprocess<"inherit", "inherit", "pipe">;
  }) as typeof Bun.spawn);
  try {
    for (const stream of streams) Object.defineProperty(stream, "isTTY", { value: true, configurable: true });
    await check(events, code => { events.push("exit"); exited.resolve(code); });
  } finally {
    spawn.mockRestore();
    streams.forEach((stream, i) => {
      const descriptor = descriptors[i];
      if (descriptor) Object.defineProperty(stream, "isTTY", descriptor);
      else Reflect.deleteProperty(stream, "isTTY");
    });
  }
}

windows("account login keeps the host suspended until the foreground CLI exits", async () => {
  await withLauncher(ready, async (events, exit) => {
    const host = {
      async suspend(run: () => Promise<void>) {
        events.push("release");
        const running = run();
        queueMicrotask(() => exit(75));
        try { await running; } finally { events.push("restore"); }
      },
    };
    expect(await openAccountLogin(context(host, events))).toEqual({ exitCode: 75 });
    expect(events).toEqual(["release", "launch", "exit", "restore", "done"]);
  });
});

windows("account login kills a malformed startup before resuming, without exposing pipe contents", async () => {
  await withLauncher("private output", async events => {
    const host = {
      async suspend(run: () => Promise<void>) {
        try { await run(); } finally { events.push("restore"); }
      },
    };
    await expect(openAccountLogin(context(host, events))).rejects.toThrow(/^Could not read the WSL account login readiness marker\.$/);
    expect(events).toEqual(["launch", "kill", "restore", "done"]);
  });
});

windows("a refused handoff never retries login via legacy terminal methods", async () => {
  await withLauncher(ready, async (events, exit) => {
    exit(0);
    const host = {
      suspend() { throw new Error("private host details"); },
      stop() { events.push("stop"); }, start() {}, requestRender() {},
    };
    await expect(openAccountLogin(context(host, events))).rejects.toThrow(/^Could not release the OMP terminal for AGY account login\.$/);
    expect(events).toEqual(["exit", "done"]);
  });
});

windows("19.4.1 login restores and repaints even on startup failure", async () => {
  await withLauncher("invalid", async events => {
    const host = {
      stop() { events.push("stop"); }, start() { events.push("start"); },
      requestRender(force: boolean) { if (force) events.push("repaint"); },
    };
    await expect(openAccountLogin(context(host, events))).rejects.toThrow("readiness marker");
    expect(events).toEqual(["stop", "launch", "kill", "start", "repaint", "done"]);
  });
});

windows("login refuses a host without terminal handoff and never launches under redirected input", async () => {
  await withLauncher(ready, async (events, exit) => {
    exit(0);
    await expect(openAccountLogin(context({}, events))).rejects.toThrow("local Windows terminal");
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    const host = { suspend(run: () => Promise<void>) { return run(); } };
    await expect(openAccountLogin(context(host, events))).rejects.toThrow("no pipes or redirection");
    expect(events).toEqual(["exit", "done"]);
  });
});
