import type { ExtensionAPI, ExtensionContext, ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import type { SessionController } from "./controller.ts";
import { thinkingMetadata } from "./thinking.ts";

/** Never serialize an SDK object, untrusted CLI output, model label or error into a report. */
export function safeVersion(value: unknown): string | undefined {
  return typeof value === "string" ? /^(?:omp\/)?(\d{1,6}\.\d{1,6}\.\d{1,6})(?:[-+][\w.+-]+)?$/.exec(value)?.[1] : undefined;
}

export function hostCapabilities(pi: ExtensionAPI, ctx: ExtensionContext) {
  const registry = ctx.modelRegistry;
  const ui = ctx.ui;
  return {
    version: safeVersion(pi.pi?.VERSION) ?? "unknown",
    provider: typeof pi.registerProvider === "function",
    lookup: typeof registry?.find === "function" ? "find" : typeof registry?.getAll === "function" ? "getAll" : "unavailable",
    select: typeof pi.setModel === "function",
    toolOrigin: typeof pi.getAllTools === "function" ? "registry" : "visible-content-only",
    status: typeof ui.setStatus === "function", widget: typeof ui.setWidget === "function",
    refresh: typeof ctx.setInterval === "function" && typeof ctx.clearTimer === "function" ? "timer" : "events",
    accountReset: typeof pi.unregisterProvider === "function" && typeof registry?.authStorage?.usage?.invalidate === "function",
  };
}

export type CompatibilityIssue = "cleanup" | "mcp" | "authentication" | "timeout" | "window" | "thinking" | "model" | "acp" | "unknown";
export function compatibilityIssue(error: unknown): CompatibilityIssue {
  const message = error instanceof Error ? error.message : "";
  if (/cleanup_failed|unconfirmed cleanup/i.test(message)) return "cleanup";
  if (/MCP bridge|MCP support|HTTP MCP/i.test(message)) return "mcp";
  if (/authentication required|unauthorized|login required|not logged in/i.test(message)) return "authentication";
  if (/deadline|timeout|timed out/i.test(message)) return "timeout";
  if (/contextWindow|context budget/i.test(message)) return "window";
  if (/thought|thinking/i.test(message)) return "thinking";
  if (/model|catalog/i.test(message)) return "model";
  if (/ACP|protocol|configuration option/i.test(message)) return "acp";
  return "unknown";
}

export interface CatalogProbe {
  version: string;
  selector: SessionController["selectorMode"];
  images: boolean;
}

/** Compare actual capabilities, not a table of known version numbers. Only
 * compare the selected effort menu once ACP has confirmed that model. */
export function catalogDrift(previous: CatalogProbe, rows: readonly ProviderModelConfig[], live: SessionController, id: string) {
  if (previous.version !== live.runner.evidence.version) return "version";
  if (previous.selector !== live.selectorMode || previous.images !== !!live.capabilities.image) return "protocol";
  const inventory = new Set(live.models.map(model => model.id));
  if (inventory.size !== rows.length || rows.some(row => !inventory.has(row.id))) return "models";
  const selected = rows.find(row => row.id === id);
  if (!selected || live.selectedModel !== id) return;
  const actual = thinkingMetadata(live.thinking).thinking?.efforts ?? [];
  const expected = selected.thinking?.efforts ?? [];
  if (actual.length !== expected.length || actual.some((value, index) => value !== expected[index])) return "thinking";
}
