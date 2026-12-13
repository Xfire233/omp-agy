import type { ContentBlock, SessionConfigOption } from "@agentclientprotocol/sdk";
import type { RunnerConfig, RunnerProfile } from "./runner.ts";

/** Portable session settings. Runner defaults are used when runner is omitted. */
export interface SessionConfig {
  profile: RunnerProfile;
  /** User instructions interpreted according to the selected runner profile. */
  instructions?: string;
  /** Restrict selection to these exact IDs advertised by the live CLI. */
  allowedModels?: readonly string[];
  runner?: RunnerConfig;
  /** Steering receipt idle window in milliseconds (default 30 seconds). Official output extends it. */
  steeringConfirmationMs?: number;
}

/** Model discovery never receives or submits a caller's system prompt. */
export function discoveryConfig<T extends SessionConfig>(config: T): T {
  return config.profile === "omp-system" ? { ...config, profile: "custom-clean", instructions: undefined } : config;
}

/** A prompt is caller-prepared; the controller does not inject host history or instructions. */
export type AgentPrompt = string | readonly ContentBlock[];

/** Portable blocks for tool results; use a trusted MCP envelope for other MCP block types. */
export type ToolResultContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** Exact live ACP selector values and labels. */
export interface ThoughtOptions {
  configId: string;
  currentValue: string;
  options: { value: string; name: string }[];
}

/** Configuration failed before a prompt was submitted. */
export class ThinkingSelectionError extends Error {
  constructor(message: string, options?: ErrorOptions) { super(message, options); this.name = "ThinkingSelectionError"; }
}

type SelectorKind = "model" | "thought_level";
type Select = Extract<SessionConfigOption, { type: "select" }>;

/** Semantic categories allow opaque IDs. Without one, only exact protocol IDs qualify. */
export function sessionSelector(options: SessionConfigOption[], kind: SelectorKind): ThoughtOptions | undefined {
  let selector: Select | undefined;
  const Failure = kind === "model" ? Error : ThinkingSelectionError;
  for (const option of options) {
    if (option.category !== kind && option.id !== kind) continue;
    if (selector || !option.id.trim() || option.type !== "select" ||
        (option.category != null && option.category !== kind) ||
        (option.id !== kind && (option.id === "model" || option.id === "thought_level")) ||
        options.some(other => other !== option && other.id === option.id)) {
      throw new Failure(`ACP ${kind} selector is ambiguous or unsupported`);
    }
    selector = option;
  }
  if (!selector) return undefined;
  const choices = selector.options.flatMap(entry => "options" in entry ? entry.options : entry);
  const values = selectorValues(selector.id, choices, kind);
  if (!values.has(selector.currentValue)) throw new Failure(`ACP ${kind} selector has an unadvertised current value`);
  // Do not expose arbitrary ACP _meta or descriptions through controller snapshots.
  return { configId: selector.id, currentValue: selector.currentValue,
    options: kind === "model" ? choices : choices.map(({ value, name }) => ({ value, name })) };
}

/** Validate before policy filtering or conversion to host efforts hides collisions. */
export function selectorValues(configId: string, options: ThoughtOptions["options"], kind: SelectorKind): Set<string> {
  const values = new Set<string>();
  for (const { value } of options) {
    if (!value.trim() || values.has(value)) {
      const Failure = kind === "model" ? Error : ThinkingSelectionError;
      throw new Failure(`ACP ${kind} selector '${configId}' advertises empty or duplicate value '${value}'`);
    }
    values.add(value);
  }
  return values;
}

/** Settle caller-owned input at most once. An unknown receipt never requests retransmission. */
export interface SteeringReceipt {
  /** Official echo or a non-cancelled response confirmed submission (not task success). */
  onReceived?: () => void;
  /** Rejected before submission; the caller still owns the input. */
  onUnsent?: () => void;
  /** Submitted but not confirmed. Do not resend automatically. */
  onUncertain?: (error: Error) => void;
}
