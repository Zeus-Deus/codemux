import {
  createSdkMcpServer,
  type McpSdkServerConfigWithInstance,
  type SdkMcpToolDefinition,
} from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";

import { logger } from "./logger.ts";
import { OUTBOUND_REQUEST_TIMEOUT_MS, sendUpstreamRequest } from "./upstream-rpc.ts";
import {
  PluginPermissionError,
  type PluginBridgeGuard,
} from "./plugin-permissions.ts";

export const METHOD_MCP_TOOL_CALL = "mcp-tool-call";

const BROWSER_REQUEST_TIMEOUT_MS = 150_000;

export interface RegisteredMcpTool {
  name: string;
  prefixedName: string;
  description: string | null;
  inputSchema: unknown;
  serverId: string;
}

/** Tool result shape MCP servers return from `tools/call`. Forwarded
 *  to the SDK callback verbatim — the SDK already understands this
 *  shape because it's the MCP spec. */
interface McpToolResult {
  content: Array<{ type: string; text?: string; [k: string]: unknown }>;
  isError?: boolean;
  [k: string]: unknown;
}

let writeLine: (line: string) => void = () => {
  throw new Error("MCP bridge writer not initialised");
};

export function setMcpBridgeWriter(fn: (line: string) => void): void {
  writeLine = fn;
}

/**
 * Build the in-process MCP server config the Claude SDK will consume
 * via `Options.mcpServers["codemux"]`. Each tool is registered on the
 * server with a Zod schema derived from its JSON Schema; the handler
 * RPCs back to Rust to do the actual dispatch.
 *
 * The session registers the initial snapshot and uses `query.setMcpServers`
 * to swap in an updated catalogue when the session is idle.
 */
export function buildCodemuxMcpServer(
  tools: RegisteredMcpTool[],
  guard?: PluginBridgeGuard,
  threadId?: string,
): McpSdkServerConfigWithInstance {
  const directPluginTools = tools.filter(tool => tool.serverId.startsWith("plugin:")).map(tool => tool.prefixedName).slice(0, 512);
  const sdkTools: Array<SdkMcpToolDefinition> = tools.map((t) =>
    toolToSdkDefinition(t, directPluginTools, guard, threadId),
  );

  return createSdkMcpServer({
    name: "codemux",
    version: "0.1.0",
    tools: sdkTools,
  });
}

function toolToSdkDefinition(
  tool: RegisteredMcpTool,
  directPluginTools: string[],
  guard?: PluginBridgeGuard,
  threadId?: string,
): SdkMcpToolDefinition {
  const inputSchema = jsonSchemaToZodShape(tool.inputSchema);
  const handler = (async (
    args: Record<string, unknown>,
    extra: unknown,
  ): Promise<unknown> => {
    const done = guard?.beginCall();
    try {
      if (tool.prefixedName === "codemux_call_plugin_tool") {
        if (!guard)
          throw new PluginPermissionError(
            "Codemux couldn't verify Claude's permission check for this plugin tool; call the tool directly.",
          );
        await guard.authorizeCall(args, extra);
      }
      const result = await sendUpstreamRequest(
        METHOD_MCP_TOOL_CALL,
        {
          threadId, name: tool.prefixedName, arguments: args ?? {},
          ...(tool.prefixedName === "codemux_list_plugin_tools" ? { directPluginTools } : {}),
        },
        writeLine,
        tool.serverId === "codemux-self" && tool.name.startsWith("browser_")
          ? BROWSER_REQUEST_TIMEOUT_MS
          : OUTBOUND_REQUEST_TIMEOUT_MS,
      );
      if (tool.prefixedName === "codemux_list_plugin_tools") {
        if (!guard)
          throw new PluginPermissionError(
            "Codemux couldn't read Claude's permission rules for plugin tools; call the tool directly.",
          );
        return normalizeToolResult(await guard.filterList(result));
      }
      return normalizeToolResult(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!(err instanceof PluginPermissionError))
        logger.warn("mcp tool call failed", {
          tool: tool.prefixedName,
          err: message,
        });
      return {
        content: [
          { type: "text" as const, text: `Tool call failed: ${message}` },
        ],
        isError: true,
      };
    } finally {
      done?.();
    }
  }) as unknown as SdkMcpToolDefinition["handler"];
  return {
    name: tool.prefixedName,
    description: tool.description ?? `${tool.name} (via ${tool.serverId})`,
    inputSchema,
    handler,
  };
}

function normalizeToolResult(raw: unknown): McpToolResult {
  if (typeof raw === "object" && raw !== null && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (Array.isArray(obj["content"])) {
      return obj as unknown as McpToolResult;
    }
  }
  return {
    content: [{ type: "text", text: typeof raw === "string" ? raw : JSON.stringify(raw) }],
  };
}

/** Convert a JSON Schema object into a Zod raw shape `{key: zod, ...}`
 *  the SDK's `SdkMcpToolDefinition.inputSchema` accepts. We handle
 *  the shapes Anthropic-published MCP servers actually return:
 *    - `{ type: "object", properties: {...}, required: [...] }`
 *  Top-level non-object schemas fall back to `{}` (unknown input
 *  shape; the model is free to send arbitrary JSON).
 *
 *  This conversion is intentionally lossy: we preserve types,
 *  required-ness, descriptions, and enums; everything else becomes
 *  `z.unknown()`. The MCP server itself validates its own inputs
 *  upstream, so a too-permissive sidecar schema only costs us
 *  Zod-level validation — not safety. */
export function jsonSchemaToZodShape(
  schema: unknown,
): Record<string, z.ZodTypeAny> {
  if (
    typeof schema !== "object" ||
    schema === null ||
    Array.isArray(schema)
  ) {
    return {};
  }
  const obj = schema as Record<string, unknown>;
  if (obj["type"] !== "object") {
    return {};
  }
  const properties = obj["properties"];
  if (
    typeof properties !== "object" ||
    properties === null ||
    Array.isArray(properties)
  ) {
    return {};
  }
  const requiredArr = Array.isArray(obj["required"])
    ? (obj["required"] as unknown[]).filter(
        (v): v is string => typeof v === "string",
      )
    : [];
  const required = new Set(requiredArr);

  const shape: Record<string, z.ZodTypeAny> = {};
  for (const [key, value] of Object.entries(properties)) {
    const child = jsonSchemaPropertyToZod(value);
    shape[key] = required.has(key) ? child : child.optional();
  }
  return shape;
}

function jsonSchemaPropertyToZod(prop: unknown): z.ZodTypeAny {
  if (typeof prop !== "object" || prop === null || Array.isArray(prop)) {
    return z.unknown();
  }
  const obj = prop as Record<string, unknown>;
  const description =
    typeof obj["description"] === "string"
      ? (obj["description"] as string)
      : undefined;

  if (Array.isArray(obj["enum"])) {
    const values = obj["enum"] as unknown[];
    if (values.length > 0 && values.every((v) => typeof v === "string")) {
      const result = z.enum([
        ...(values as string[]),
      ] as [string, ...string[]]);
      return description ? result.describe(description) : result;
    }
  }

  let base: z.ZodTypeAny;
  switch (obj["type"]) {
    case "string":
      base = z.string();
      break;
    case "number":
    case "integer":
      base = z.number();
      break;
    case "boolean":
      base = z.boolean();
      break;
    case "null":
      base = z.null();
      break;
    case "array":
      base = z.array(jsonSchemaPropertyToZod(obj["items"]));
      break;
    case "object": {
      const nested = jsonSchemaToZodShape(obj);
      if (Object.keys(nested).length === 0) {
        base = z.record(z.string(), z.unknown());
      } else {
        base = z.object(nested);
      }
      break;
    }
    default:
      base = z.unknown();
  }
  return description ? base.describe(description) : base;
}

export function _getWriterForTests(): (line: string) => void {
  return writeLine;
}
