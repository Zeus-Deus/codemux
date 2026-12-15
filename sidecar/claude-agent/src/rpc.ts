// JSON-RPC 2.0 envelope types plus small parse/format helpers.
//
// The sidecar talks over stdin/stdout using newline-delimited JSON,
// matching what `JsonRpcChild` on the Rust side expects. Every line is
// exactly one JSON object followed by `\n`.

export type JsonRpcId = number | string | null;

export interface JsonRpcRequest {
  jsonrpc: "2.0";
  id: JsonRpcId;
  method: string;
  params?: unknown;
}

export interface JsonRpcNotification {
  jsonrpc: "2.0";
  method: string;
  params?: unknown;
}

export interface JsonRpcSuccessResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  result: unknown;
}

export interface JsonRpcErrorResponse {
  jsonrpc: "2.0";
  id: JsonRpcId;
  error: JsonRpcError;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export type JsonRpcResponse = JsonRpcSuccessResponse | JsonRpcErrorResponse;
export type JsonRpcIncoming = JsonRpcRequest | JsonRpcNotification;
export type JsonRpcOutgoing = JsonRpcResponse | JsonRpcNotification;

// Standard JSON-RPC 2.0 error codes (spec: https://www.jsonrpc.org/specification).
export const RPC_PARSE_ERROR = -32700;
export const RPC_INVALID_REQUEST = -32600;
export const RPC_METHOD_NOT_FOUND = -32601;
export const RPC_INVALID_PARAMS = -32602;
export const RPC_INTERNAL_ERROR = -32603;
/** Server-defined: the deployed Claude CLI does not implement a control
 *  request the sidecar forwarded (an older CLI). Callers treat it as
 *  "update the CLI", not as a failure. */
export const RPC_CLI_UNSUPPORTED = -32001;

export function isRequest(msg: JsonRpcIncoming): msg is JsonRpcRequest {
  return "id" in msg && (msg as { id?: unknown }).id !== undefined;
}

export type ParsedLine =
  | { kind: "incoming"; msg: JsonRpcIncoming }
  | { kind: "response"; msg: JsonRpcResponse };

export function parseLine(line: string): ParsedLine | null {
  const trimmed = line.trim();
  if (trimmed === "") return null;

  const parsed: unknown = JSON.parse(trimmed);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("message is not a JSON object");
  }
  const obj = parsed as Record<string, unknown>;
  if (obj["jsonrpc"] !== "2.0") {
    throw new Error("invalid or missing jsonrpc version");
  }

  if (
    typeof obj["method"] !== "string" &&
    "id" in obj &&
    ("result" in obj || "error" in obj)
  ) {
    return { kind: "response", msg: obj as unknown as JsonRpcResponse };
  }

  if (typeof obj["method"] !== "string") {
    throw new Error("missing method");
  }
  return { kind: "incoming", msg: obj as unknown as JsonRpcIncoming };
}

export function formatMessage(msg: JsonRpcOutgoing): string {
  return JSON.stringify(msg) + "\n";
}
