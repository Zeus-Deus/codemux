# claude-agent sidecar

A tiny TypeScript JSON-RPC server that Codemux's Rust side spawns as a
subprocess. It ships as the default role of Codemux's single bundled Bun
executable, `codemux-sidecar-<triple>` (shared with the managed workflow
sidecar and the plugin host; each role runs in its own process), which
`scripts/build-sidecars.sh` compiles from `sidecar/codemux-sidecar.mjs`
and Tauri bundles as a resource. It is also the execution home for any
runtime that's easier to express in TypeScript than in Rust.

## Current scope

Hosts Anthropic's Claude Agent SDK and exposes it over JSON-RPC. The
Rust side spawns the sidecar, starts a session per chat thread, sends
turns, and forwards every SDK message back to the UI. Tool-permission
callbacks from the SDK are bridged to the Rust side as
`request-opened` notifications; the Rust side answers with
`respond-to-request`.

### Local chat isolation

The host can reuse a helper after `start-session` acknowledges
`routedSessions`. Up to six chats in the same workspace, working
directory and account environment share one copy of the SDK. Each chat
keeps its own CLI process, permissions, MCP callbacks and history. The
limit counts all admissions over the helper's lifetime. Retired thread
IDs cannot be reused in that helper. Managed workflows, SSH devices and
older sidecars keep dedicated processes.

An individual CLI failure leaves sibling chats running. A helper crash
interrupts its group. The next user message resumes the affected chat
without automatically resending the interrupted action.

On Linux the SDK's `spawnClaudeCodeProcess` hook can run its supplied
command through `/usr/bin/setpriv --pdeathsig=TERM`. This asks the kernel
to stop the direct CLI if its helper exits during a request. It leaves
permissions and the lifetime of user-started subprocesses unchanged.
When the option is unavailable or SDK debug logging is enabled, the SDK
uses its normal launcher and a pending request can outlive the helper.

### Claude artifacts and inline HTML

If the first prompt arrives while a local workspace chat is starting,
the sidecar checks whether Claude's `claude-artifacts` connector is still
pending. It gives that connector up to 1.2 seconds from query creation
to register before handing over the prompt. This avoids sending Claude's
large built-in fallback when the connector is ready. Missing or failed
connectors and unsupported status requests fall back to Claude Code.

Claude Code keeps its normal startup behavior for other servers, including
those marked `alwaysLoad`. An explicit `MCP_CONNECTION_NONBLOCKING`,
`CLAUDE_CODE_MCP_STARTUP_WAIT_MS` or `MCP_CONNECT_TIMEOUT_MS` in the
launch environment skips this check. Managed workflows keep their separate
required-tool checks.

The connector depends on the user's Claude account and configuration.
Codemux's `html_render` independently shows a self-contained page in the
chat without publishing it. Both work with the standard Claude Code system
prompt and the selected model ID.

## Requirements

- [Bun](https://bun.sh) ≥ 1.3. Not Node / npm / pnpm: Bun is the
  toolchain.

## Build

Codemux ships this sidecar inside the bundled binary. From the
repository root, with the reviewed Bun version the script enforces:

```sh
bash scripts/build-sidecars.sh
```

That stages `src-tauri/binaries/codemux-sidecar-<triple>` (`.exe` on
Windows), which runs this sidecar when started without a
`--codemux-role` argument. The SSH remote path installs the same binary
on devices as `~/.local/bin/codemux-claude-sidecar`.

The role comes from a leading `--codemux-role=<role>` argument, else
`CODEMUX_SIDECAR_ROLE`, else Claude. Codemux sets `CODEMUX_SIDECAR_ROLE`
only when it starts the plugin host, so plugin code that re-executes
`process.execPath` gets the plugin host back; see
`sidecar/codemux-sidecar.mjs`. Codemux's path overrides
(`CODEMUX_CLAUDE_SIDECAR_PATH`, `CODEMUX_SIDECAR_PATH` for the multi-role
binary, and the per-role ones) are listed in
`src-tauri/src/bundled_sidecar.rs`.

For a Claude-only binary while debugging (e.g. the orchestration-live
e2e harness), `bun install && bun run build` writes
`dist/codemux-claude-sidecar`.

## Run manually

For debugging the sidecar by hand, skip the compile step:

```sh
bun run src/main.ts
```

Then feed it JSON-RPC lines on stdin:

```sh
echo '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"hello":"world"}}' \
  | bun run src/main.ts
```

## Test

```sh
bun test
```

Tests spawn `bun run src/main.ts` as a subprocess and exercise the
protocol surface end-to-end.

## Protocol

Newline-delimited JSON-RPC 2.0 over stdin/stdout. Every line is one
complete JSON envelope. Log output goes to stderr only; stdout is
reserved for the protocol channel. See `src/rpc.ts` for the envelope
types and `src/main.ts` for the dispatch loop.

## Exposed methods

| Method | Purpose |
|---|---|
| `start-session` | Spawn a new ClaudeSession. |
| `send-turn` | Queue a user message onto a session. |
| `interrupt` | Halt the current turn. |
| `set-model` | Swap the session default model. |
| `set-permission-mode` | Change permission mode. |
| `respond-to-request` | Resolve a pending tool approval. |
| `respond-to-user-input` | Answer an AskUserQuestion prompt. |
| `initialization-result` | Read the SDK's cached init payload. |
| `stop-session` | Close a session (idempotent). |
| `probe-installed` | Check `<binary> --version`. |
| `probe-authenticated` | Check `<binary> auth status`. |
| `ping` | Liveness probe. |

## Notifications

Emitted to stdout as JSON-RPC notifications whenever the session does
something the client should know about:

| Method | When |
|---|---|
| `session-configured` | Session created. |
| `sdk-message` | Every SDKMessage from `query()`, passed through raw. |
| `session-ended` | Iteration completed; `reason`: `"iteration-complete"` / `"interrupted"`. |
| `session-error` | Stream threw a non-abort error. |
| `request-opened` | SDK called `canUseTool`. |
| `request-resolved` | The parked approval was resolved. |
| `plan-proposed` | Assistant emitted `ExitPlanMode`. |
| `user-input-requested` | Assistant emitted `AskUserQuestion`. |

## ToS boundary

The sidecar is the only place in Codemux that integrates with Claude
at all, so a static check enforces that we stay inside Anthropic's
officially supported SDK:

1. No reads of `.claude.json` or `~/.anthropic/`.
2. No references to `api.anthropic.com` or `anthropic.com`.
3. All inference goes through the SDK's `query()`, including when the SDK
   uses the Linux child-lifetime hook above. Only `src/auth-probe.ts` may
   invoke the CLI independently, for `--version` and `auth status`.
4. No reads of `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`.

Run the check:

```sh
bun run check-tos
```

The check runs automatically as part of `bun test`. CI has it as a
separate explicit step too.

## Layout

```
sidecar/claude-agent/
  package.json          Bun project manifest
  bunfig.toml           Bun install config
  tsconfig.json         Strict TypeScript config
  src/
    main.ts             Entry point, stdin loop, dispatch
    rpc.ts              JSON-RPC envelope types + parse/format
    logger.ts           Stderr-only structured logger
    methods/
      ping.ts           The only method so far
  test/
    ping.test.ts        End-to-end subprocess tests
  dist/                 Compiled binaries (git-ignored)
```
