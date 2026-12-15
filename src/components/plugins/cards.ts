import { nativeToolCall } from "@/lib/agent-chat/native-tool-call";
import type { ToolCallItem } from "@/lib/agent-chat/types";
import {
  MAX_PLUGIN_CARD_BYTES,
  MAX_PLUGIN_CARD_DATA_BYTES,
  type PluginCardReference,
  type PluginInstallation,
  type PluginView,
} from "./contract";
import { isPluginActive, pluginInactiveReason } from "./model";
import { isRecord } from "@/lib/is-record";

const TOOL_NAME = /(?:^|__)codemux__plugin_invoke$/;

function codexEnvelopeFailed(content: unknown): boolean {
  if (!isRecord(content)) return false;
  if (content.status === "failed") return true;
  if (content.type === "dynamicToolCall") return content.success === false;
  if (content.type === "mcpToolCall") {
    return (content.error !== null && content.error !== undefined) || (isRecord(content.result) && content.result.isError === true);
  }
  return false;
}

function invocation(item: ToolCallItem): { name: string; output: unknown; failed: boolean } {
  const native = nativeToolCall(item);
  if (native?.kind === "tool") {
    return {
      name: native.name,
      output: native.output,
      failed: native.error !== null || codexEnvelopeFailed(item.result_content),
    };
  }
  return { name: item.tool_name, output: item.result_content, failed: false };
}

const IDENTIFIER = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const encoder = new TextEncoder();

function readCardReference(value: unknown): PluginCardReference | undefined {
  if (!isRecord(value)) return undefined;
  const { viewId, summary, data, installationId, generation, dataOwner } = value;
  if (
    typeof viewId !== "string" ||
    !IDENTIFIER.test(viewId) ||
    typeof summary !== "string" ||
    summary.trim() === "" ||
    summary.length > 1_000 ||
    typeof installationId !== "string" ||
    !IDENTIFIER.test(installationId) ||
    typeof generation !== "string" ||
    !IDENTIFIER.test(generation) ||
    typeof dataOwner !== "string" ||
    !IDENTIFIER.test(dataOwner)
  ) {
    return undefined;
  }
  const card: PluginCardReference = {
    viewId,
    summary,
    installationId,
    generation,
    dataOwner,
    ...(data === undefined ? {} : { data }),
  };
  try {
    if (data !== undefined && encoder.encode(JSON.stringify(data)).byteLength > MAX_PLUGIN_CARD_DATA_BYTES) {
      return undefined;
    }
    if (encoder.encode(JSON.stringify(card)).byteLength > MAX_PLUGIN_CARD_BYTES) return undefined;
  } catch {
    return undefined;
  }
  return card;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function resultObject(content: unknown, depth = 0): Record<string, unknown> | undefined {
  if (depth > 3 || content === null || content === undefined) return undefined;
  if (typeof content === "string") return resultObject(parseJson(content), depth + 1);
  if (Array.isArray(content)) {
    for (const block of content) {
      const text = typeof block === "string" ? block : isRecord(block) && typeof block.text === "string" ? block.text : null;
      const found = text === null ? undefined : resultObject(text, depth + 1);
      if (found?.card !== undefined) return found;
    }
    return undefined;
  }
  if (!isRecord(content)) return undefined;
  if (isRecord(content.structuredContent)) return content.structuredContent;
  if ("card" in content) return content;
  if (content.content !== undefined) return resultObject(content.content, depth + 1);
  return undefined;
}

const cardCache = new WeakMap<object, { readonly content: unknown; readonly card: PluginCardReference | undefined }>();

export function pluginCardFromToolItem(item: ToolCallItem): PluginCardReference | undefined {
  if (item.status !== "done") return undefined;
  const cached = cardCache.get(item);
  if (cached !== undefined && cached.content === item.result_content) return cached.card;
  const call = invocation(item);
  const result = !TOOL_NAME.test(call.name) || call.failed ? undefined : resultObject(call.output);
  const card = result === undefined || result.isError === true ? undefined : readCardReference(result.card);
  cardCache.set(item, { content: item.result_content, card });
  return card;
}

export type PluginCardPresentation =
  | { readonly kind: "live"; readonly installation: PluginInstallation; readonly view: PluginView }
  | {
      readonly kind: "summary";
      readonly pluginName: string | null;
      readonly reason: string | null;
    };

export function resolvePluginCardPresentation(input: {
  readonly card: PluginCardReference;
  readonly supported: boolean | null;
  readonly installations: ReadonlyArray<PluginInstallation> | null;
  readonly executionDisabled: boolean;
}): PluginCardPresentation {
  const installation = input.installations?.find((entry) => entry.installationId === input.card.installationId) ?? null;
  const summary = (reason: string | null): PluginCardPresentation => ({
    kind: "summary",
    pluginName: installation?.manifest.name ?? null,
    reason,
  });
  if (input.supported === null) return summary(null);
  if (!input.supported) return summary("This version of Codemux cannot show plugin cards.");
  if (input.installations === null) return summary(null);
  if (input.executionDisabled) return summary("Plugin code is turned off.");
  if (installation === null) return summary("This card's plugin is not installed here.");
  if (installation.dataOwner !== undefined && installation.dataOwner !== input.card.dataOwner) {
    return summary("The plugin's data for this card was deleted.");
  }
  if (!isPluginActive(installation)) return summary(pluginInactiveReason(installation) ?? "The plugin is not running.");
  if (
    !installation.grants.capabilities.includes("ui") ||
    !installation.grants.capabilities.includes("ui.conversation-cards")
  ) {
    return summary("The plugin is not allowed to show cards.");
  }
  const view = installation.manifest.views.find((entry) => entry.id === input.card.viewId);
  if (view === undefined || view.placement !== "conversation") {
    return summary("This version of the plugin no longer shows this card.");
  }
  return { kind: "live", installation, view };
}
