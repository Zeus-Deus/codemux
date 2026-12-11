// FakeQuery — test double implementing the SDK's `Query` contract.
//
// Feeds scripted SDK messages and captures prompts and control calls.

import type { Options, SDKMessage, SDKUserMessage,
  PermissionMode } from "@anthropic-ai/claude-agent-sdk";
import type { ChatQuery } from "../src/session.ts";

type EmittedItem =
  | { kind: "message"; value: SDKMessage }
  | { kind: "end" }
  | { kind: "error"; error: Error };

/** A controllable fake implementing enough of `Query` to drive the
 *  session. */
export class FakeQuery implements ChatQuery {
  readonly capturedPrompts: SDKUserMessage[] = [];
  readonly capturedOptions: Options | undefined;

  public setModelCalls: Array<string | undefined> = [];
  public setPermissionModeCalls: PermissionMode[] = [];
  public setMcpServersCalls: string[][] = [];
  public interruptCalls = 0;
  public closed = false;
  /** When set, `interrupt()` throws this from the iterator, emulating
   *  the real SDK aborting the query when interrupted. Leave null to
   *  emulate a soft interrupt where the iterator keeps running. */
  public interruptError: Error | null = null;

  public initResult: unknown = {
    commands: [],
    agents: [],
    output_style: "default",
    available_output_styles: ["default"],
    models: [],
    account: {},
  };

  private queue: EmittedItem[] = [];
  private resolveNext:
    | {
        resolve: (v: IteratorResult<SDKMessage>) => void;
        reject: (err: unknown) => void;
      }
    | null = null;

  constructor(args: {
    prompt: string | AsyncIterable<SDKUserMessage>;
    options?: Options;
  }) {
    this.capturedOptions = args.options;
    if (typeof args.prompt !== "string") {
      const iterable = args.prompt;
      // Consume the prompt iterable in the background so sendTurn
      // pushes actually reach our capture buffer.
      void (async () => {
        for await (const msg of iterable) {
          this.capturedPrompts.push(msg);
        }
      })();
    }
  }

  /** Script an `SDKMessage` into the iterator. */
  emit(msg: SDKMessage): void {
    if (this.resolveNext) {
      const r = this.resolveNext;
      this.resolveNext = null;
      r.resolve({ value: msg, done: false });
      return;
    }
    this.queue.push({ kind: "message", value: msg });
  }

  /** Signal end-of-stream — the iterator terminates cleanly. */
  endStream(): void {
    if (this.resolveNext) {
      const r = this.resolveNext;
      this.resolveNext = null;
      r.resolve({ value: undefined as unknown as SDKMessage, done: true });
      return;
    }
    this.queue.push({ kind: "end" });
  }

  /** Throw from inside the iterator. */
  errorStream(error: Error): void {
    if (this.resolveNext) {
      const r = this.resolveNext;
      this.resolveNext = null;
      r.reject(error);
      return;
    }
    this.queue.push({ kind: "error", error });
  }

  [Symbol.asyncIterator](): AsyncIterator<SDKMessage> {
    return {
      next: (): Promise<IteratorResult<SDKMessage>> => {
        if (this.queue.length > 0) {
          const item = this.queue.shift();
          if (!item) {
            // Unreachable — length check above — but keeps TS happy.
            return Promise.resolve({
              value: undefined as unknown as SDKMessage,
              done: true,
            });
          }
          if (item.kind === "message") {
            return Promise.resolve({ value: item.value, done: false });
          }
          if (item.kind === "end") {
            return Promise.resolve({
              value: undefined as unknown as SDKMessage,
              done: true,
            });
          }
          return Promise.reject(item.error);
        }
        return new Promise<IteratorResult<SDKMessage>>((resolve, reject) => {
          this.resolveNext = { resolve, reject };
        });
      },
      return: (): Promise<IteratorResult<SDKMessage>> => {
        this.closed = true;
        return Promise.resolve({
          value: undefined as unknown as SDKMessage,
          done: true,
        });
      },
    };
  }

  // ---------- Control methods the session calls -----------------------

  async interrupt(): Promise<undefined> {
    this.interruptCalls += 1;
    if (this.interruptError) {
      this.errorStream(this.interruptError);
    }
    return undefined;
  }

  async setModel(model?: string): Promise<void> {
    this.setModelCalls.push(model);
  }

  async setPermissionMode(mode: PermissionMode): Promise<undefined> {
    this.setPermissionModeCalls.push(mode);
    return undefined;
  }

  async initializationResult(): Promise<unknown> {
    return this.initResult;
  }

  close(): void {
    this.closed = true;
    this.endStream();
  }

  async mcpServerStatus(): Promise<import("@anthropic-ai/claude-agent-sdk").McpServerStatus[]> {
    const names = this.capturedOptions?.allowedTools ?? [];
    return names.length > 0 ? [{name:"codemux",status:"connected",tools:names.map(name=>({name:name.replace(/^mcp__codemux__/, "")}))}] : [];
  }
  async setMcpServers(servers: Record<string, unknown>): Promise<{added:string[];removed:string[];errors:Record<string,string>}> {
    this.setMcpServersCalls.push(Object.keys(servers));
    return {added:Object.keys(servers),removed:[],errors:{}};
  }
}
