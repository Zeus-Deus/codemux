// End-to-end tests for the sidecar's `ping` method.
//
// Each test spawns `bun run src/main.ts` as a subprocess, exchanges
// JSON-RPC messages over stdio, and asserts the response shape. The
// compiled binary is exercised separately from the Rust side (see
// `src-tauri/tests/integration/sidecar_ping.rs`) — running these via `bun run` keeps
// the test loop fast.

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const projectRoot = resolve(import.meta.dir, "..");
const entryPoint = join(projectRoot, "src", "main.ts");

interface SpawnedSidecar {
  proc: ReturnType<typeof Bun.spawn>;
  writeLine: (obj: unknown) => Promise<void>;
  readLines: () => AsyncGenerator<string>;
  readNextJson: () => Promise<unknown>;
  readStderr: () => Promise<string>;
  close: () => Promise<void>;
}

/** Spawn the sidecar with its source-mode entry point and expose a
 *  stdin writer + stdout line iterator. Caller is responsible for
 *  calling `close()`. */
function spawnSidecar(): SpawnedSidecar {
  const proc = Bun.spawn(["bun", "run", entryPoint], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    cwd: projectRoot,
  });

  const stdin = proc.stdin as unknown as { write: (chunk: string) => number };
  const writer = stdin;

  async function writeLine(obj: unknown): Promise<void> {
    writer.write(JSON.stringify(obj) + "\n");
  }

  async function* readLines(): AsyncGenerator<string> {
    const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        while (true) {
          const nl = buffer.indexOf("\n");
          if (nl === -1) break;
          yield buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
        }
      }
      if (buffer.trim() !== "") yield buffer;
    } finally {
      reader.releaseLock();
    }
  }

  const lineIter = readLines();

  async function readNextJson(): Promise<unknown> {
    const { value, done } = await lineIter.next();
    if (done) throw new Error("stdout closed before a line arrived");
    return JSON.parse(value);
  }

  async function readStderr(): Promise<string> {
    const r = (proc.stderr as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    let buf = "";
    try {
      while (true) {
        const { value, done } = await r.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
      }
    } finally {
      r.releaseLock();
    }
    return buf;
  }

  async function close(): Promise<void> {
    try {
      (proc.stdin as unknown as { end: () => void }).end();
    } catch {
      // ignore: already closed
    }
    try {
      await proc.exited;
    } catch {
      // ignore
    }
  }

  return { proc, writeLine, readLines, readNextJson, readStderr, close };
}

describe("ping", () => {
  test("ping returns pong=true with the server time and echoes object params", async () => {
    const s = spawnSidecar();
    await s.writeLine({ jsonrpc: "2.0", id: 1, method: "ping", params: {} });
    const resp = (await s.readNextJson()) as {
      jsonrpc: string;
      id: number;
      result: { pong: boolean; echo: unknown; server_time: string };
    };
    expect(resp.jsonrpc).toBe("2.0");
    expect(resp.id).toBe(1);
    expect(resp.result.pong).toBe(true);
    expect(resp.result.echo).toEqual({});
    // ISO-8601 (with optional fractional seconds and Z suffix).
    expect(resp.result.server_time).toMatch(
      /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/,
    );

    await s.writeLine({ jsonrpc: "2.0", id: "abc", method: "ping", params: { foo: "bar", n: 7 } });
    const echoed = (await s.readNextJson()) as { id: string; result: { echo: Record<string, unknown> } };
    await s.close();
    expect(echoed.id).toBe("abc");
    expect(echoed.result.echo).toEqual({ foo: "bar", n: 7 });
  });
});

test("one stalled CLI can be closed without blocking a sibling chat", async () => {
  const s = spawnSidecar();
  const write = (id: number, method: string, threadId: string, params = {}) =>
    s.writeLine({ jsonrpc: "2.0", id, method, params: { threadId, ...params } });
  const replies = new Map<number, unknown>();
  const read = async (id: number) => {
    while (!replies.has(id)) {
      const message = await s.readNextJson();
      if (message && typeof message === "object" && "id" in message && typeof message.id === "number") {
        replies.set(message.id, message);
      }
    }
    return replies.get(id);
  };
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    deadline = setTimeout(() => s.proc.kill(), 4_000);
    for (const [id, thread] of [[1, "slow"], [2, "other"]] as const) {
      await write(id, "start-session", thread, {
        cwd: projectRoot,
        pathToClaudeCodeExecutable: join(import.meta.dir, "fixtures/settings-cli.mjs"),
        paneId: thread,
      });
      expect(await read(id)).toMatchObject({ result: { routedSessions: true } });
    }
    await write(3, "set-model", "slow", { model: "never-ack" });
    await write(4, "set-model", "other", { model: "opus" });
    expect(await read(4)).toMatchObject({ result: {} });
    expect(replies.has(3)).toBe(false);
    await write(5, "stop-session", "slow");
    expect(await read(5)).toMatchObject({ result: {} });
    await write(6, "set-model", "other", { model: "sonnet" });
    expect(await read(6)).toMatchObject({ result: {} });
    await write(7, "stop-session", "other");
    expect(await read(7)).toMatchObject({ result: {} });
    expect(await read(3)).toHaveProperty("error");
  } finally {
    await s.close();
    clearTimeout(deadline);
  }
}, 6_000);

test.skipIf(
  process.platform !== "linux" || !!process.env.DEBUG_CLAUDE_AGENT_SDK ||
  spawnSync("/usr/bin/setpriv", ["--pdeathsig=TERM", "--", "/usr/bin/true"]).status !== 0,
)(
  "a shared helper crash stops an in-flight SDK child and leaves its background job alone",
  async () => {
    const cwd = mkdtempSync(join(tmpdir(), "codemux-parent-"));
    const fixture = join(import.meta.dir, "fixtures/held-cli.mjs");
    const s = spawnSidecar();
    const waitFor = async (file: string) => {
      const path = join(cwd, file);
      for (let i = 0; i < 150 && !existsSync(path); i++) await Bun.sleep(20);
      return readFileSync(path, "utf8");
    };
    try {
      await s.writeLine({
        jsonrpc: "2.0", id: 1, method: "start-session",
        params: { threadId: "held", paneId: "one", cwd, pathToClaudeCodeExecutable: fixture },
      });
      expect(await waitFor("ready")).toBe("ok");
      s.proc.kill("SIGKILL");
      await s.proc.exited;
      expect(await waitFor("result")).toBe("stopped");
      expect(await waitFor("job")).toBe("finished");
    } finally {
      await s.close();
      rmSync(cwd, { force: true, recursive: true });
    }
  },
  8_000,
);

describe("protocol errors", () => {
  test("notification (no id) does not produce a response", async () => {
    const s = spawnSidecar();
    // Send a notification — no `id` field — then follow up with a real
    // request whose response should be the FIRST line on stdout.
    await s.writeLine({ jsonrpc: "2.0", method: "ping", params: { tag: 1 } });
    await s.writeLine({
      jsonrpc: "2.0",
      id: 99,
      method: "ping",
      params: { tag: 2 },
    });
    const first = (await s.readNextJson()) as { id: number; result: { echo: { tag: number } } };
    await s.close();
    expect(first.id).toBe(99);
    expect(first.result.echo.tag).toBe(2);
  });
});

describe("lifecycle", () => {
  test("multiple concurrent requests all complete", async () => {
    const s = spawnSidecar();
    const N = 10;
    for (let i = 0; i < N; i++) {
      await s.writeLine({
        jsonrpc: "2.0",
        id: i,
        method: "ping",
        params: { i },
      });
    }
    const got = new Set<number>();
    for (let i = 0; i < N; i++) {
      const r = (await s.readNextJson()) as {
        id: number;
        result: { echo: { i: number } };
      };
      expect(r.result.echo.i).toBe(r.id);
      got.add(r.id);
    }
    await s.close();
    expect(got.size).toBe(N);
  });

  test("stdin EOF causes clean exit with code 0, logging only JSON lines to stderr", async () => {
    const s = spawnSidecar();
    await s.writeLine({ jsonrpc: "2.0", id: 1, method: "ping", params: {} });
    await s.readNextJson();
    // Close stdin; sidecar should exit cleanly.
    (s.proc.stdin as unknown as { end: () => void }).end();
    expect(await s.proc.exited).toBe(0);
    const stderr = await s.readStderr();
    const lines = stderr.split("\n").filter((l) => l.trim() !== "");
    // Every stderr line must be parseable JSON and carry the expected
    // fields. This prevents anyone from sneaking a `console.log` into
    // the code path.
    for (const line of lines) {
      const parsed = JSON.parse(line) as {
        level: string;
        msg: string;
        ts: string;
      };
      expect(parsed.level).toMatch(/^(info|warn|error)$/);
      expect(typeof parsed.msg).toBe("string");
      expect(typeof parsed.ts).toBe("string");
    }
    // There should be at least "sidecar started" and "stdin closed,
    // exiting" — proving we saw the full lifecycle and all of it
    // stayed on stderr.
    expect(lines.length).toBeGreaterThanOrEqual(2);
  });

  // Windows has no real POSIX signals — Bun's `proc.kill("SIGTERM")` ends
  // up calling TerminateProcess(), which is unceremonious by design and
  // exits with 143 (128+15). There's no graceful-shutdown path to assert
  // against on that platform, so we only run this on POSIX.
  test.skipIf(process.platform === "win32")(
    "SIGTERM causes clean exit with code 0",
    async () => {
      const s = spawnSidecar();
      // Give main() a beat to install signal handlers.
      await s.writeLine({ jsonrpc: "2.0", id: 1, method: "ping", params: {} });
      await s.readNextJson();
      s.proc.kill("SIGTERM");
      const code = await s.proc.exited;
      expect(code).toBe(0);
    },
  );
});

describe("stdio discipline", () => {
  test("stdout carries only valid JSON-RPC, including -32601 and -32700 errors — no log bleed", async () => {
    const s = spawnSidecar();
    // Hit multiple code paths: happy request, notification, bad
    // method, malformed json. None should produce a non-JSON stdout
    // line.
    await s.writeLine({ jsonrpc: "2.0", id: 1, method: "ping", params: {} });
    await s.writeLine({ jsonrpc: "2.0", method: "ping", params: {} });
    await s.writeLine({ jsonrpc: "2.0", id: 2, method: "no_such" });
    (s.proc.stdin as unknown as { write: (c: string) => number }).write(
      "not-json\n",
    );
    await s.writeLine({ jsonrpc: "2.0", id: 3, method: "ping", params: {} });

    type Envelope = { jsonrpc: string; id: unknown; error?: { code: number; message: string; data?: { line: string } } };
    const seen: Envelope[] = [];
    for (let i = 0; i < 4; i++) {
      seen.push((await s.readNextJson()) as Envelope);
    }
    (s.proc.stdin as unknown as { end: () => void }).end();
    await s.proc.exited;

    // Every captured line must have jsonrpc: "2.0".
    for (const env of seen) expect(env.jsonrpc).toBe("2.0");
    // Responses may arrive in any order; find each by id.
    const unknown = seen.find((env) => env.id === 2)!;
    expect(unknown.error?.code).toBe(-32601);
    expect(unknown.error?.message).toContain("no_such");
    const malformed = seen.find((env) => env.id === null)!;
    expect(malformed.error?.code).toBe(-32700);
    expect(malformed.error?.data?.line).toContain("not-json");
  });

  test("partial-line writes across chunk boundaries reassemble correctly", async () => {
    const s = spawnSidecar();
    // Split one logical JSON-RPC frame into several partial writes.
    const frame = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "ping",
      params: { chunked: true },
    }) + "\n";
    const writer = s.proc.stdin as unknown as { write: (c: string) => number };
    const half = Math.floor(frame.length / 2);
    writer.write(frame.slice(0, half));
    // Force the runtime to schedule another IO tick between writes.
    await new Promise((r) => setTimeout(r, 10));
    writer.write(frame.slice(half));

    const resp = (await s.readNextJson()) as {
      id: number;
      result: { echo: { chunked: boolean } };
    };
    expect(resp.id).toBe(1);
    expect(resp.result.echo.chunked).toBe(true);
    await s.close();
  });
});
