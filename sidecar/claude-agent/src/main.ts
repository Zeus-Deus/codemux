// Entry point for the claude-agent sidecar.
//
// * Reads newline-delimited JSON-RPC 2.0 messages from stdin.
// * Dispatches requests against the method registry built in
//   `methods/index.ts`.
// * Writes responses and notifications to stdout.
// * All logging goes to stderr — stdout is reserved for the protocol
//   channel.
// * Exits 0 on stdin EOF, SIGTERM, or SIGINT; exits 1 on unhandled
//   exceptions or rejections.

import {
  formatMessage,
  isRequest,
  parseLine,
  RPC_CLI_UNSUPPORTED,
  RPC_INTERNAL_ERROR,
  RPC_INVALID_PARAMS,
  RPC_METHOD_NOT_FOUND,
  RPC_PARSE_ERROR,
  type JsonRpcId,
  type JsonRpcIncoming,
  type JsonRpcOutgoing,
} from "./rpc.ts";
import { LineSplitter } from "./line-reader.ts";
import { logger } from "./logger.ts";
import {
  buildMethods,
  hasSession,
  InvalidParamsError,
  type MethodHandler,
} from "./methods/index.ts";
import { CliUnsupportedError } from "./methods/get-usage.ts";
import { setMcpBridgeWriter } from "./mcp-bridge.ts";
import { dispatchResponse } from "./upstream-rpc.ts";
import type { EventEmitter } from "./session.ts";

function writeMessage(msg: JsonRpcOutgoing): void {
  process.stdout.write(formatMessage(msg));
}

/** Used by `upstream-rpc` and `mcp-bridge` to ship outbound requests
 *  AND raw lines (including request shapes that `formatMessage`'s
 *  union doesn't admit). Inlined here so the test harness can swap a
 *  capture-buffer in via `setMcpBridgeWriter`. */
function writeLine(line: string): void {
  process.stdout.write(line);
}
setMcpBridgeWriter(writeLine);

function writeParseError(line: string, err: unknown): void {
  writeMessage({
    jsonrpc: "2.0",
    id: null,
    error: {
      code: RPC_PARSE_ERROR,
      message: err instanceof Error ? err.message : String(err),
      data: { line },
    },
  });
}

function writeMethodNotFound(id: JsonRpcId, method: string): void {
  writeMessage({
    jsonrpc: "2.0",
    id,
    error: {
      code: RPC_METHOD_NOT_FOUND,
      message: `unknown method: ${method}`,
    },
  });
}

function writeError(id: JsonRpcId, err: unknown): void {
  if (err instanceof InvalidParamsError) {
    writeMessage({
      jsonrpc: "2.0",
      id,
      error: {
        code: RPC_INVALID_PARAMS,
        message: err.message,
      },
    });
    return;
  }
  if (err instanceof CliUnsupportedError) {
    writeMessage({
      jsonrpc: "2.0",
      id,
      error: { code: RPC_CLI_UNSUPPORTED, message: err.message },
    });
    return;
  }
  const e = err instanceof Error ? err : new Error(String(err));
  writeMessage({
    jsonrpc: "2.0",
    id,
    error: {
      code: RPC_INTERNAL_ERROR,
      message: e.message,
      data: { stack: e.stack ?? null },
    },
  });
}

/** Event emitter passed into the session and permissions subsystems.
 *  Each call turns into a JSON-RPC notification on stdout. */
const emitter: EventEmitter = {
  notification(method, params) {
    writeMessage({
      jsonrpc: "2.0",
      method,
      params,
    });
  },
};

const methods: Record<string, MethodHandler> = buildMethods(emitter);

// Keep control operations ordered within a chat. An interrupt or model
// change waiting on one CLI must not block other chats, or the MCP response
// that the same CLI needs to complete that operation.
const pending = new Map<string | undefined, Promise<void>>();

function handleLine(raw: string): void {
  let parsed;
  try {
    parsed = parseLine(raw);
  } catch (err) {
    writeParseError(raw, err);
    return;
  }
  if (parsed === null) return;

  // Stage 3 — responses to upstream requests we issued (e.g.
  // `mcp-tool-call`) flow through dispatchResponse. They never
  // reach the method registry.
  if (parsed.kind === "response") {
    dispatchResponse(parsed.msg);
    return;
  }

  const msg = parsed.msg;
  const params = msg.params;
  const threadId = params && typeof params === "object" && "threadId" in params &&
    typeof params.threadId === "string" ? params.threadId : undefined;
  const previous = pending.get(threadId) ?? Promise.resolve();
  // Closing an established query cancels its pending controls. Waiting for
  // those first could strand a CLI while the helper serves sibling chats.
  // Keep the barrier for any later start and for draining stdin.
  const dispatch = msg.method === "stop-session" && threadId && hasSession(threadId)
    ? Promise.all([previous, handleMessage(msg)]).then(() => {})
    : previous.then(() => handleMessage(msg));
  const next = dispatch.finally(() => {
    if (pending.get(threadId) === next) pending.delete(threadId);
  });
  pending.set(threadId, next);
}

async function handleMessage(msg: JsonRpcIncoming): Promise<void> {
  if (isRequest(msg)) {
    const handler = methods[msg.method];
    if (!handler) {
      writeMethodNotFound(msg.id, msg.method);
      return;
    }
    try {
      const result = await handler(msg.params);
      writeMessage({ jsonrpc: "2.0", id: msg.id, result });
    } catch (err) {
      writeError(msg.id, err);
    }
    return;
  }

  const handler = methods[msg.method];
  if (!handler) {
    logger.warn("notification for unknown method", { method: msg.method });
    return;
  }
  try {
    await handler(msg.params);
  } catch (err) {
    logger.error("notification handler threw", {
      method: msg.method,
      err: err instanceof Error ? err.message : String(err),
    });
  }
}

async function runStdinLoop(): Promise<void> {
  const lines = new LineSplitter();
  for await (const chunk of process.stdin as AsyncIterable<Uint8Array>) {
    // An over-long line throws; main() logs it and exits so the host
    // fails pending requests instead of waiting on a lost frame.
    for (const line of lines.push(chunk)) {
      handleLine(line);
    }
  }
  const rest = lines.finish();
  if (rest.trim() !== "") {
    handleLine(rest);
  }
  await Promise.all(pending.values());
}

async function main(): Promise<void> {
  logger.info("sidecar started", { pid: process.pid });

  process.on("uncaughtException", (err: Error) => {
    logger.error("uncaught exception", {
      err: err.message,
      stack: err.stack ?? null,
    });
    process.exit(1);
  });
  process.on("unhandledRejection", (reason: unknown) => {
    logger.error("unhandled rejection", {
      reason: reason instanceof Error ? reason.message : String(reason),
    });
    process.exit(1);
  });
  process.on("SIGTERM", () => {
    logger.info("received SIGTERM, exiting");
    process.exit(0);
  });
  process.on("SIGINT", () => {
    logger.info("received SIGINT, exiting");
    process.exit(0);
  });

  await runStdinLoop();
  logger.info("stdin closed, exiting");
  process.exit(0);
}

main().catch((err: unknown) => {
  logger.error("main threw", {
    err: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
});
