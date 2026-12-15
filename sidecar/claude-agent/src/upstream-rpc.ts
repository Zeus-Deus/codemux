import type { JsonRpcResponse } from "./rpc.ts";
import { logger } from "./logger.ts";

export const OUTBOUND_REQUEST_TIMEOUT_MS = 60_000;

const RPC_INTERNAL_ERROR = -32603;

interface PendingResolver {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

let nextOutboundId = -1;
const pending = new Map<number, PendingResolver>();

export function _resetUpstreamRpcForTests(): void {
  for (const { reject, timer } of pending.values()) {
    clearTimeout(timer);
    reject(new Error("test reset"));
  }
  pending.clear();
  nextOutboundId = -1;
}

export async function sendUpstreamRequest(
  method: string,
  params: unknown,
  writeLine: (line: string) => void,
  timeoutMs: number = OUTBOUND_REQUEST_TIMEOUT_MS,
): Promise<unknown> {
  const id = nextOutboundId--;
  return await new Promise<unknown>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(
        new Error(`upstream RPC '${method}' timed out after ${timeoutMs}ms`),
      );
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer, method });
    try {
      writeLine(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
      );
    } catch (err) {
      clearTimeout(timer);
      pending.delete(id);
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

export function dispatchResponse(msg: JsonRpcResponse): void {
  if (typeof msg.id !== "number") {
    logger.warn("upstream response with non-numeric id, ignoring", {
      id: msg.id,
    });
    return;
  }
  const slot = pending.get(msg.id);
  if (!slot) {
    logger.warn("upstream response for unknown id, ignoring", { id: msg.id });
    return;
  }
  pending.delete(msg.id);
  clearTimeout(slot.timer);
  if ("error" in msg) {
    slot.reject(
      new Error(
        `upstream RPC '${slot.method}' rejected: ${msg.error.message} (code ${msg.error.code})`,
      ),
    );
    return;
  }
  if ("result" in msg) {
    slot.resolve(msg.result);
    return;
  }
  slot.reject(
    new Error(
      `upstream RPC '${slot.method}' returned malformed response (no result/error)`,
    ),
  );
}

export function _pendingCountForTests(): number {
  return pending.size;
}

export { RPC_INTERNAL_ERROR };
