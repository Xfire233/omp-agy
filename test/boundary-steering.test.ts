import { expect, test } from "bun:test";
import * as acp from "@agentclientprotocol/sdk";
import { LiveSteeringChannel } from "@oh-my-pi/pi-agent-core/live-steering";
import type { DeveloperMessage, UserMessage } from "@oh-my-pi/pi-ai";
import { boundary, bounded, createBoundaryFixture, initial } from "./helpers/boundary-steering.ts";

test("drains queued steering in order after two MCP calls without a live candidate", async () => {
  const state = createBoundaryFixture();
  const nudge = { role: "developer", attribution: "agent", content: "noninterrupting mid-run todo nudge", timestamp: 2 } satisfies DeveloperMessage;
  const later = { ...boundary, content: "steering while the second read is parked", timestamp: 3 } satisfies UserMessage;
  try {
    const { owner, first, result, original } = await state.start();
    const next = state.call(2);
    await state.waitFor(live => live.bridge.snapshot().queuedCount === 1);
    expect(state.controller.bridge.snapshot()).toMatchObject({ pendingCount: 2, dispatchedCount: 1, deliveredCount: 0 });

    const history = [initial, first, nudge, result, boundary];
    const continuation = state.stream(history);
    expect((await bounded(original, "First HTTP result")).content).toEqual(result.content);
    // Red hook: the immediate contract calls `steer` before completing the original MCP result.
    expect(state.steeringAttempts).toEqual([]);
    const second = await bounded(continuation, "Queued MCP handoff");
    expect(second.stopReason).toBe("toolUse");
    expect(second.content).toMatchObject([{ type: "toolCall", name: "read", arguments: { index: 2 } }]);
    expect(state.controller.hasCandidate).toBe(false);
    expect(state.flights).toHaveLength(1);

    const secondResult = state.toolResult(second, "second actual OMP result");
    expect(secondResult.toolCallId).not.toBe(result.toolCallId);
    const drainedHistory = [...history, second, secondResult, later];
    const completed = state.stream(drainedHistory);
    expect((await bounded(next, "Second HTTP result")).content).toEqual(secondResult.content);
    await state.waitFor(live => live.bridge.deliveredCount === 2);
    expect(state.completedIds).toEqual([result.toolCallId, secondResult.toolCallId]);
    expect(state.dispatched.map(call => call.arguments)).toEqual([{ index: 1 }, { index: 2 }]);
    expect(state.controller.bridge.snapshot()).toMatchObject({ pendingCount: 0, deliveredCount: 2, activeTurn: true });
    expect(state.controller.activeFlights).toBe(1);
    expect(state.controller.hasCandidate).toBe(false);
    expect(state.steeringAttempts).toEqual([]);
    expect(state.flights).toHaveLength(1);

    owner.resolve({ stopReason: "end_turn" });
    const queued = await state.waitForPrompt(2);
    expect(state.begins[1]).toMatchObject({ phase: "idle", activeFlights: 0,
      bridge: { pendingCount: 0, deliveredCount: 2, activeTurn: false } });
    const records = queued.prompt.slice(1);
    expect(records).toEqual([
      { type: "text", text: '\nCONVERSATION RECORD {"role":"developer"}\n' }, { type: "text", text: nudge.content },
      { type: "text", text: '\nCONVERSATION RECORD {"role":"user"}\n' }, { type: "text", text: boundary.content },
      { type: "text", text: '\nCONVERSATION RECORD {"role":"user"}\n' }, { type: "text", text: later.content },
    ]);
    queued.resolve({ stopReason: "end_turn" });
    const answer = await bounded(completed, "Deferred normal turn completion");
    expect(answer.stopReason).toBe("stop");
    expect(state.flights).toHaveLength(2);
    expect(state.controller.phase).toBe("idle");

    // A fresh same-text turn uses the same activation without inheriting the queue.
    const adjacent = { ...later, steering: false, timestamp: 4 } satisfies UserMessage;
    const following = state.stream([...drainedHistory, answer, adjacent]);
    const prompt = await state.waitForPrompt(3);
    expect(prompt.prompt.slice(1)).toEqual([
      { type: "text", text: '\nCONVERSATION RECORD {"role":"user"}\n' }, { type: "text", text: adjacent.content },
    ]);
    prompt.resolve({ stopReason: "end_turn" });
    expect((await bounded(following, "Adjacent turn completion")).stopReason).toBe("stop");
    expect(state.flights).toHaveLength(3);
    expect(state.begins).toHaveLength(3);
    expect(state.steeringAttempts).toEqual([]);
    expect(state.controller.counters).toMatchObject({ steeringAccepted: 0, steeringUncertain: 0 });
    expect(state.records).toEqual([]);
    expect(state.openings).toBe(1);
  } finally { await state.close(); }
}, 10_000);

test("a tool-capable activation leaves explicit live input at the host until it is committed at the tool boundary", async () => {
  const state = createBoundaryFixture();
  let waits = 0;
  let takes = 0;
  let queued = [boundary];
  const channel = new LiveSteeringChannel({
    async wait() { waits++; },
    async take() { takes++; const batch = queued; queued = []; return batch; },
    async toProvider() { return [boundary]; },
  });
  try {
    const { owner, first, result, original } = await state.start(channel);
    expect(waits).toBe(0);
    expect(takes).toBe(0);
    expect(queued).toEqual([boundary]);
    expect(state.steeringAttempts).toEqual([]);
    expect(state.controller.hasCandidate).toBe(false);

    // OMP promotes its pending entry to committed history; this isn't a live claim.
    const committed = queued;
    queued = [];
    const continuation = state.stream([initial, first, result, ...committed], undefined, channel);
    expect((await bounded(original, "Original HTTP result")).content).toEqual(result.content);
    expect(state.steeringAttempts).toEqual([]);
    expect(state.flights).toHaveLength(1);
    owner.resolve({ stopReason: "end_turn" });
    const prompt = await state.waitForPrompt(2);
    expect(prompt.prompt.at(-1)).toEqual({ type: "text", text: boundary.content });
    expect(state.begins[1]).toMatchObject({ phase: "idle", bridge: { pendingCount: 0 } });
    prompt.resolve({ stopReason: "end_turn" });
    expect((await bounded(continuation, "Committed tool-boundary completion")).stopReason).toBe("stop");
    expect(waits).toBe(0);
    expect(takes).toBe(0);
    expect(channel.accepted).toEqual([]);
    expect(channel.deferred).toEqual([]);
    expect(state.steeringAttempts).toEqual([]);
    expect(state.records).toEqual([]);
    expect(state.flights).toHaveLength(2);
  } finally { await state.close(); }
}, 10_000);

test("a tool-free live claim still streams output and accepts only after the official echo", async () => {
  const state = createBoundaryFixture([]);
  let queued = [boundary];
  const channel = new LiveSteeringChannel({ async wait() {}, async take() { const batch = queued; queued = []; return batch; }, async toProvider() { return [boundary]; } });
  try {
    const continuation = state.stream([initial], undefined, channel);
    const owner = await state.waitForPrompt(1);
    const candidate = await state.waitForPrompt(2);
    expect(state.controller.hasCandidate).toBe(true);
    expect(candidate.prompt).toEqual([{ type: "text", text: boundary.content }]);
    expect(channel.accepted).toEqual([]);
    const notify = (sessionUpdate: "agent_message_chunk" | "user_message_chunk", text: string) => state.peer.client.notify(acp.methods.client.session.update, {
      sessionId: state.controller.sessionId, update: { sessionUpdate, content: { type: "text", text } },
    });
    await notify("agent_message_chunk", "output during pending receipt");
    await notify("user_message_chunk", String(boundary.content));
    await state.waitFor(live => !live.hasCandidate);
    expect(channel.accepted).toEqual([boundary]);
    owner.resolve({ stopReason: "end_turn" });
    candidate.resolve({ stopReason: "end_turn" });
    const response = await bounded(continuation, "Tool-free live steering completion");
    expect(response.stopReason).toBe("stop");
    expect(response.content).toEqual([{ type: "text", text: "output during pending receipt" }]);
    expect(state.begins).toHaveLength(1);
    expect(state.flights).toHaveLength(2);
    expect(state.records).toEqual([]);
  } finally { await state.close(); }
}, 10_000);

for (const cancellation of ["host abort", "runtime stop"] as const) {
  test(`${cancellation} discards unsent deferred input without quarantining or replaying it`, async () => {
    const state = createBoundaryFixture();
    const abort = new AbortController();
    try {
      const { first, result, original } = await state.start();
      const next = state.call(2);
      await state.waitFor(live => live.bridge.snapshot().queuedCount === 1);
      const history = [initial, first, result, boundary];
      const firstHandoff = state.stream(history);
      expect((await bounded(original, "Original result before stop")).content).toEqual(result.content);
      const second = await bounded(firstHandoff, "Second handoff before stop");
      expect(second.stopReason).toBe("toolUse");
      const secondResult = state.toolResult(second, "result after boundary input queued");
      const retryHistory = [...history, second, secondResult];
      expect(state.controller.activeFlights).toBe(1);
      expect(state.controller.hasCandidate).toBe(false);
      expect(state.steeringAttempts).toEqual([]);
      expect(state.runtime.snapshot().loginBlockers).toContainEqual({ kind: "deferred_input", count: 1 });

      if (cancellation === "runtime stop") {
        await bounded(state.runtime.stop("Explicit stop in MCP gap"), "Runtime stop barrier");
        // Stop revokes the bridge. The external MCP peer is normally killed with
        // AGY; our in-process peer stays alive until fixture teardown closes it.
      } else {
        const continuation = state.stream(retryHistory, abort.signal);
        expect((await bounded(next, "Second result before abort")).content).toEqual(secondResult.content);
        await state.waitFor(live => live.bridge.deliveredCount === 2);
        abort.abort(new Error("Explicit host abort before owner drains"));
        const response = await bounded(continuation, "Cancelled deferred boundary");
        expect(response.stopReason).toBe("aborted");
        expect(response.content).toEqual([]);
      }
      const delivered = cancellation === "host abort" ? 2 : 1;
      expect(state.controller.phase).toBe("stopped");
      expect(state.controller.bridge.snapshot()).toMatchObject({ revoked: true, pendingCount: 0, deliveredCount: delivered });
      expect(state.runtime.snapshot().loginBlockers).not.toContainEqual({ kind: "deferred_input", count: 1 });
      expect(state.runtime.snapshot().requiresNewInput).toBe(true);
      expect(state.controller.counters).toMatchObject({ steeringAccepted: 0, steeringUncertain: 0 });
      expect(state.records).toEqual([]);
      expect((await bounded(state.stream(retryHistory), "Dirty boundary retry")).errorMessage).toContain("Automatic replay is blocked");
      expect(state.completedIds).toEqual(delivered === 2 ? [result.toolCallId, secondResult.toolCallId] : [result.toolCallId]);
      expect(state.flights).toHaveLength(1);
      expect(state.openings).toBe(1);
    } finally { await state.close(); }
  }, 10_000);
}
