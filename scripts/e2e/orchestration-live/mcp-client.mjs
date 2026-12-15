import { execFile, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const here = dirname(fileURLToPath(import.meta.url));
export const SANDBOX_RUN = join(here, "sandbox-run.sh");
export const PROTOCOL_VERSION = "2025-06-18";

export class McpToolError extends Error {
  constructor(code, message, result) {
    super(`${code}: ${message}`);
    this.code = code;
    this.detail = message;
    this.result = result;
  }
}

/** A JSON-RPC error instead of a result (unknown tool, refused name, …). */
export class McpRpcError extends Error {
  constructor(error) {
    super(`JSON-RPC ${error?.code}: ${error?.message}`);
    this.code = error?.code;
    this.data = error?.data;
  }
}

/** An HTTP status other than 200 from the connector. */
export class HttpStatusError extends Error {
  constructor(status, body) {
    super(`HTTP ${status}: ${JSON.stringify(body)}`);
    this.status = status;
    this.body = body;
  }
}

export function toolResult(result) {
  const text = result?.content?.[0]?.text ?? "";
  if (result?.isError) {
    const error = result.structuredContent?.error;
    if (error?.code) throw new McpToolError(error.code, error.message ?? "", result);
    const bare = text.replace(/^Error: /, "");
    const at = bare.indexOf(": ");
    throw new McpToolError(at > 0 ? bare.slice(0, at) : "", at > 0 ? bare.slice(at + 2) : bare, result);
  }
  if (result?.structuredContent !== undefined && result.structuredContent !== null) return result.structuredContent;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** The isolated root's XDG layout, as drive.mjs `codemux()` and lib.sh `cmx` use it. */
export function xdgEnv(env) {
  return {
    XDG_CONFIG_HOME: `${env.ROOT}/config`,
    XDG_DATA_HOME: `${env.ROOT}/data`,
    XDG_CACHE_HOME: `${env.ROOT}/cache`,
    XDG_STATE_HOME: `${env.ROOT}/state`,
    XDG_RUNTIME_DIR: `${env.ROOT}/runtime`,
  };
}

export function codemuxCli(env, args, { signal, extraEnv = {}, input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(env.BIN, args, {
      signal,
      env: { HOME: process.env.HOME, PATH: "/usr/bin:/bin", ...xdgEnv(env), ...extraEnv },
      maxBuffer: 64 << 20,
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") {
        reject(error);
        return;
      }
      resolve({ code: error ? error.code : 0, stdout, stderr });
    });
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

export function sandboxRun(env, argv, { signal, timeoutSec = 600, cwd, extraEnv = {}, input = "" } = {}) {
  const args = ["--root", env.ROOT, "--cwd", cwd ?? env.ROOT, "--timeout", String(timeoutSec)];
  for (const [key, value] of Object.entries(extraEnv)) args.push("--env", `${key}=${value}`);
  return new Promise((resolve, reject) => {
    const child = spawn(SANDBOX_RUN, [...args, "--", ...argv], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { HOME: process.env.HOME, PATH: process.env.PATH ?? "/usr/bin:/bin", USER: process.env.USER ?? "", LANG: process.env.LANG ?? "C.UTF-8" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk).slice(-200_000); });
    child.on("error", reject);
    child.on("close", (code, sig) => resolve({ code: code ?? sig, stdout, stderr }));
    signal?.addEventListener("abort", () => child.stdin.end(), { once: true });
    child.stdin.end(input);
  });
}

export function printed(run) {
  try {
    return JSON.parse(run.stdout);
  } catch {
    return null;
  }
}

export class StdioMcpClient {
  static spawn(env, argv, { signal, timeoutSec = 600, cwd, extraEnv = {} } = {}) {
    const args = ["--root", env.ROOT, "--cwd", cwd ?? env.ROOT, "--timeout", String(timeoutSec)];
    for (const [key, value] of Object.entries(extraEnv)) args.push("--env", `${key}=${value}`);
    const child = spawn(SANDBOX_RUN, [...args, "--", ...argv], {
      stdio: ["pipe", "pipe", "pipe"],
      env: { HOME: process.env.HOME, PATH: process.env.PATH ?? "/usr/bin:/bin", USER: process.env.USER ?? "", LANG: process.env.LANG ?? "C.UTF-8" },
    });
    return new StdioMcpClient(child, signal);
  }

  constructor(child, signal) {
    this.child = child;
    this.nextId = 0;
    this.waiting = new Map();
    this.early = new Map();
    this.arrival = new Map();
    this.arrivals = 0;
    this.stderr = "";
    this.exited = new Promise((resolve) => child.on("exit", (code, sig) => resolve(code ?? sig)));
    createInterface({ input: child.stdout }).on("line", (line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        return;
      }
      if (message.id === undefined || message.id === null) return;
      this.arrival.set(message.id, (this.arrivals += 1));
      const waiter = this.waiting.get(message.id);
      if (waiter) {
        this.waiting.delete(message.id);
        waiter(message);
      } else {
        this.early.set(message.id, message);
      }
    });
    child.stderr.on("data", (chunk) => { this.stderr = (this.stderr + chunk).slice(-20_000); });
    signal?.addEventListener("abort", () => this.child.stdin.end(), { once: true });
    this.signal = signal;
  }

  write(message) {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  send(method, params = {}) {
    const id = (this.nextId += 1);
    this.write({ jsonrpc: "2.0", id, method, params });
    return id;
  }

  notify(method, params = {}) {
    this.write({ jsonrpc: "2.0", method, params });
  }

  arrivedAt(id) {
    return this.arrival.get(id);
  }

  response(id, ms = 60_000) {
    if (this.early.has(id)) {
      const message = this.early.get(id);
      this.early.delete(id);
      return Promise.resolve(message);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiting.delete(id);
        reject(new Error(`no answer to request ${id} within ${ms} ms; stderr: ${this.stderr.slice(-2_000)}`));
      }, ms);
      this.waiting.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
    });
  }

  async request(method, params = {}, ms = 60_000) {
    this.signal?.throwIfAborted();
    const reply = await this.response(this.send(method, params), ms);
    if (reply.error) throw new McpRpcError(reply.error);
    return reply.result;
  }

  async initialize(clientInfo = { name: "orch-live", version: "1" }) {
    this.initialized = await this.request("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo }, 30_000);
    this.notify("notifications/initialized");
    return this.initialized;
  }

  async list() {
    return (await this.request("tools/list", {}, 30_000)).tools;
  }

  async call(tool, args = {}, { timeoutMs = 120_000 } = {}) {
    return toolResult(await this.request("tools/call", { name: tool, arguments: args }, timeoutMs + 30_000));
  }

  async close() {
    this.child.stdin.end();
    return Promise.race([this.exited, sleep(10_000).then(() => null)]);
  }
}

export class HttpMcpClient {
  constructor(url, token, { signal } = {}) {
    this.url = url;
    this.token = token;
    this.signal = signal;
    this.nextId = 0;
  }

  async rpc(method, params = {}) {
    const response = await fetch(this.url, {
      method: "POST",
      signal: this.signal,
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": PROTOCOL_VERSION,
        authorization: `Bearer ${this.token}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: (this.nextId += 1), method, params }),
    });
    const text = await response.text();
    let body = null;
    try {
      body = JSON.parse(text);
    } catch { /* not JSON */ }
    return { status: response.status, body };
  }

  async request(method, params = {}) {
    const { status, body } = await this.rpc(method, params);
    if (status !== 200) throw new HttpStatusError(status, body);
    if (body?.error) throw new McpRpcError(body.error);
    return body?.result;
  }

  initialize(clientInfo = { name: "orch-live", version: "1" }) {
    return this.request("initialize", { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo });
  }

  async list() {
    return (await this.request("tools/list", {})).tools;
  }

  async call(tool, args = {}) {
    return toolResult(await this.request("tools/call", { name: tool, arguments: args }));
  }

  /** The HTTP status of a `ping`. */
  async ping() {
    return (await this.rpc("ping", {})).status;
  }
}

export async function settle(client, receipt, { timeoutMs = 300_000, intervalMs = 500, signal } = {}) {
  const deadline = Date.now() + timeoutMs;
  let current = receipt;
  while (current?.state === "accepted" || current?.state === "running") {
    if (Date.now() > deadline) throw new Error(`operation ${receipt.operation_id} did not settle: ${JSON.stringify(current)}`);
    await sleep(intervalMs, undefined, { signal });
    current = await client.call("operation_status", { operation_id: receipt.operation_id });
  }
  return current;
}

export function turnOf(receipt) {
  return receipt?.result?.turn?.turn_id || null;
}

export async function finishRun(client, { workspaceId, threadId, turnId = null, waitMs = 120_000, timeoutMs = 300_000, signal } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    signal?.throwIfAborted();
    const args = { workspace_id: workspaceId, thread_id: threadId, timeout_ms: waitMs };
    if (turnId) args.turn_id = turnId;
    const waited = await client.call("thread_wait", args, { timeoutMs: waitMs });
    if (waited.state !== "running") return waited;
    if (Date.now() > deadline) throw new Error(`run still running after ${timeoutMs} ms: ${JSON.stringify(waited)}`);
  }
}

export async function untilInput(client, { workspaceId, threadId, timeoutMs = 300_000, signal } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    signal?.throwIfAborted();
    const status = await client.call("thread_status", { workspace_id: workspaceId, thread_id: threadId });
    if (status.state === "needs_input") return status;
    if (status.state !== "running") throw new Error(`the run ended (${status.state}) instead of asking: ${JSON.stringify(status)}`);
    if (Date.now() > deadline) throw new Error(`the run never asked for input: ${JSON.stringify(status)}`);
    await client.call("thread_wait", { workspace_id: workspaceId, thread_id: threadId, since: status.wait_cursor, timeout_ms: 60_000 },
      { timeoutMs: 60_000 });
  }
}
