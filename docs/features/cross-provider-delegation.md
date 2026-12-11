# Cross-provider delegation

Ask an agent to hand off a self-contained task to another chat, for example,
“Delegate the parser review to a separate agent and check its findings.”
Codemux opens a background child workspace and keeps the parent chat in
focus. The child receives the brief and a request for a final report. Its
provider loads the instructions for its own checkout.

Collaboration is on by default. The **Let agents work with other chats**
switch is under **Settings → Agents → Models & behavior**. Live calls check
the setting. Tool lists already loaded by an adapter may update on a new
session.

## Checkouts

- `isolation: "shared"` uses the parent's working directory in a separate
  chat workspace. It is the default.
- `isolation: "worktree"` creates a branch and Git worktree from the parent's
  current commit. It also works when the parent is itself in a linked
  worktree. Uncommitted edits and untracked files stay in the parent checkout.
  The parent needs a local Git workspace with at least one commit. Automatic
  workspace setup is skipped so configured includes cannot copy local files
  into the checkout.

The isolated child runs in the new checkout and is asked to commit its
changes on that branch. The task status and final report include the branch
and worktree path. Codemux protects the checkout while the workspace is open
and while its sessions are stopping. Stopping a task retains its files.

## Questions, approvals, and results

The parent card shows the task's provider, status, elapsed time, and activity.
When the child needs input, the card shows the question or approval summary.
**Open question** and **Review approval** go to the corresponding item in the
child chat.

A child's question is also queued for delivery to the parent, including its
prompts and available answers. The parent can answer an open question on a
task it directly delegated with `task_answer`, using the task ID, question
ID, and one answer per prompt. Tool approvals and plan approvals require the
person in the child chat. `task_status` shows pending questions and approvals
and returns the complete terminal report when available. `task_cancel`
stops the owned task and its descendants.

Each task's result is stored and queued for delivery independently. Codemux
delivers one when the parent can take another turn. If delivery is held
because the parent or provider is unavailable, the stored result remains
available. Reading the complete report with `task_status` acknowledges its
automatic delivery.

`delegate_task` returns a durable receipt with a task ID and child chat link.
Pass a stable `client_request_id` to retry the same request without starting
a second child. The default `mode: "async"` returns after admission.
`mode: "wait"` can return the result or a pending interaction early and
otherwise waits up to 20 seconds. A timeout leaves the task running.

## Permissions and limits

The child inherits a provider mode within the parent's effective permission
ceiling. An explicit `permission_mode` must fit that ceiling too. A
restricted or Plan chat can delegate where the target provider has a
compatible reviewed mode. Codemux refuses an incompatible or unknown mode.

A human request starts a work budget shared by the root and its descendants.
The budget allows up to six new-work admissions across delegated tasks and
agent-started chats, three executing at a time, and four delegation levels
below the root. A chat waiting on its own children can yield an execution
slot. Agent-generated messages do not reset the budget.

## Stops and restarts

| Situation | What happens |
| --- | --- |
| The parent uses Stop | Codemux stops the delegation tree and suppresses its undelivered results. |
| The parent closes or starts a new chat | Codemux stops the associated delegated runs, closes shared child workspaces, and keeps isolated checkouts. |
| The child closes or fails to start | The task retains a stopped or failed outcome. |
| The child reaches a usage limit | It pauses when auto-resume is armed. Otherwise the task reports the limit as a failure. |
| Codemux restarts | Stored results remain available. A finished run can be reconciled from history. Eligible runs follow the existing restart-resume settings for their provider. Other unfinished runs are marked Interrupted, including admissions that never started. Live permission callbacks from the previous process expire. |

## Provider support

Local delegation is available from Codemux-owned agent chats using either a
native host-tool adapter or the authenticated per-chat MCP gateway. The
gateway requires the calling session to be identifiable. A provider with an
opaque permission policy still needs a reviewed mode mapping to launch a
child.

The tool lists installed built-in providers under `provider`. To select a
specific configured instance, use `target.instance_id` from the provider
catalog. Configured profile and custom ACP targets also need a compatible
permission mapping. A task launched through this tool runs on the same
device as the parent. User-granted SSH delegation uses a separate tool and
separate target catalog.
