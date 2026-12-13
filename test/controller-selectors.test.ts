import { expect, test } from "bun:test";
import * as acp from "@agentclientprotocol/sdk";
import { SessionController } from "../src/controller.ts";
import { ThinkingSelectionError } from "../src/protocol.ts";

type Option = acp.SessionConfigOption;
type Select = Extract<Option, { type: "select" }>;
const group = (value: string) => ({ group: value, name: value, options: [{ value, name: `Label ${value}` }] });
const model = (currentValue = "a"): Select => ({ id: "model", name: "Unrelated label", type: "select",
  currentValue, options: [group("a"), group("b")] });
const effort = (currentValue = "low"): Select => ({ id: "thought_level", category: null, name: "Other", type: "select",
  currentValue, options: [group("low"), group("high")] });

function fixture(allowedModels?: string[]) {
  const controller = Reflect.construct(SessionController, [{ profile: "custom-clean", allowedModels }, {}]) as SessionController;
  const peer = controller as unknown as {
    update(notification: acp.SessionNotification): void;
    connection: { agent: { request(method: string, params: { configId: string; value: string }): Promise<{ configOptions: Option[] }> } };
    windowObservation?: { configId: string; model: string };
    windowDiscovery: boolean;
  };
  controller.phase = "idle";
  controller.sessionId = "selectors";
  const requests: string[][] = [];
  const update = (configOptions: Option[]) => peer.update({ sessionId: controller.sessionId,
    update: { sessionUpdate: "config_option_update", configOptions } });
  const usage = (size: number) => peer.update({ sessionId: controller.sessionId,
    update: { sessionUpdate: "usage_update", used: 0, size } });
  const responses: Option[][] = [];
  peer.connection = { agent: { async request(method, { configId, value }) {
    requests.push([method, configId, value]);
    const configOptions = responses.shift();
    if (!configOptions) throw new Error("Unexpected request");
    return { configOptions };
  } } };
  return { controller, peer, requests, responses, update, usage };
}

test("exact category-less IDs support grouped values, enforced policy and per-model effort identities", async () => {
  const { controller, requests, responses, update } = fixture(["b"]);
  update([model(), effort()]);
  expect(controller.selectorMode).toBe("config");
  expect(controller.models).toEqual([{ id: "b", name: "Label b" }]);
  await expect(controller.selectModel("a")).rejects.toThrow("not advertised");
  const next = (value: string) => ({ ...effort(value), category: "thought_level", id: "opaque-b" });
  responses.push([model("b"), next("low")], [model("b"), next("high")]);
  await controller.selectModel("b");
  await controller.selectThinking({ reasoning: "high" });
  expect(requests).toEqual([[acp.methods.agent.session.setConfigOption, "model", "b"],
    [acp.methods.agent.session.setConfigOption, "opaque-b", "high"]]);
  expect(controller.thinking?.currentValue).toBe("high");
});

test("names, model_config and mode do not advertise model or effort controls", async () => {
  const { controller, requests, update } = fixture();
  const unrelated = { ...effort(), category: "model_config", id: "custom", name: "Thinking Level" };
  update([model(), unrelated]);
  await expect(controller.selectThinking({ reasoning: "high" })).rejects.toThrow("unavailable");
  update([{ ...model(), category: "mode", id: "mode", name: "Model" }, unrelated]);
  expect(controller.selectorMode).toBe("none");
  expect(controller.selectedModel).toBeUndefined();
  await expect(controller.discoverModelOptions()).rejects.toThrow("no permitted model");
  expect(requests).toEqual([]);
});

test("conflicting selectors and cross-group duplicates revoke the previous inventory before filtering", async () => {
  const { controller, requests, update } = fixture(["a"]);
  for (const options of [
    [model(), { ...model(), category: "model", id: "second" }],
    [model(), { ...effort(), id: "model", category: "thought_level" }],
    [{ ...model(), id: "ambiguous", category: "model" }, { ...effort(), id: "ambiguous" }],
    [{ ...model(), options: [group("a"), group("b"), { ...group("b"), group: "other" }] }],
    [{ ...model(), category: "mode" }], [model("absent")],
    [{ id: "model", name: "Model", type: "boolean", currentValue: true }],
  ] satisfies Option[][]) {
    update([model(), effort()]);
    update(options);
    expect(controller.selectorMode).toBe("none");
    expect(controller.models).toEqual([]);
    expect(controller.thinking).toBeUndefined();
    await expect(controller.selectModel("a")).rejects.toThrow(/ambiguous|duplicate|unadvertised/);
  }
  expect(requests).toEqual([]);
});

test("neither model nor effort selection accepts a different model selector in the response", async () => {
  const { controller, responses, update } = fixture();
  const renamed = { ...model(), id: "new", category: "model" };
  update([model(), effort()]);
  responses.push([{ ...renamed, currentValue: "b" }, effort()]);
  await expect(controller.selectModel("b")).rejects.toThrow("did not confirm model");
  expect(controller.selectedModel).toBeUndefined();
  update([model(), effort()]);
  responses.push([renamed, effort("high")]);
  await expect(controller.selectThinking({ reasoning: "high" })).rejects.toBeInstanceOf(ThinkingSelectionError);
  expect(controller.selectedModel).toBeUndefined();
});

test("a late same-size usage after matching config cannot establish an alternate window", async () => {
  const { controller, peer, update, usage, requests, responses } = fixture();
  update([model()]);
  peer.windowDiscovery = true;
  peer.windowObservation = { configId: "model", model: "a" };
  usage(8192);
  const request = peer.connection.agent.request;
  peer.connection.agent.request = async (method, params) => {
    update([model(params.value)]);
    usage(8192);
    return request(method, params);
  };
  responses.push([model("b")], [model("a")], [model("b")]);
  expect((await controller.discoverModelOptions()).map(item => item.id)).toEqual(["a", "b"]);
  expect(controller.modelContextWindows.size).toBe(0);
  expect(controller.contextUsage).toBeUndefined();
  expect(requests.every(([method]) => method === acp.methods.agent.session.setConfigOption)).toBe(true);
});

test("duplicate effort values across groups cannot authorize even a no-op choice", async () => {
  const { controller, requests, update } = fixture();
  update([model(), { ...effort(), options: [group("low"), { ...group("low"), group: "other" }] }]);
  await expect(controller.selectThinking({ reasoning: "low" })).rejects.toThrow("duplicate");
  expect(requests).toEqual([]);
});

test("an early config notification cannot confirm a failed switch or leave a reusable default", async () => {
  const { controller, peer, update } = fixture();
  update([model(), effort()]);
  peer.connection.agent.request = async () => {
    update([model("b"), effort("high")]);
    throw new Error("transport failed");
  };
  await expect(controller.selectModel("b")).rejects.toThrow("transport failed");
  expect(controller.selectedModel).toBeUndefined();
  expect(controller.thinking).toBeUndefined();
  await expect(controller.selectModel("a")).rejects.toThrow("transport failed");
});
