# Chat forks and side chats

Use **Fork** on a completed reply to branch the conversation at that turn, or use **Fork chat** in chat history to branch from the latest turn. The fork gets its own tab and transcript. It can run in the current folder or a new local Git worktree. Finish the current turn and any queued or delegated work before forking.

A native fork continues a copy of the provider session. A copied-history fork starts a fresh session on the same provider and model. The transcript shows the complete copy up to the fork point and a divider. The first conversational turn includes up to 24,000 characters of visible history, prioritizing the opening request and recent messages. **Fork into another provider** uses copied history and offers the destination's default model or models from its available catalog.

Use `/btw <question>` in an existing chat to ask a side question without interrupting the main turn. Side chats are read-only and have their own transcripts. The **Side chat** panel lists saved side chats for the focused parent. Follow-ups work while the side session is open. After closing it or restarting Codemux, you can reopen the saved transcript and use **Add to chat** to quote an answer in the parent composer. The quote stays in the draft until you send it.

| Provider | Fork | Side chat |
| --- | --- | --- |
| Claude | Native | Native read-only fork |
| Codex | Native when the session and checkpoint support it. Copied history for unavailable cuts and app-managed plan connections. | Native read-only fork with CLI sign-in. App-managed plan connections are unsupported. |
| OpenCode | Copied history | Copied history on Linux with the managed adapter and an explicit provider/model. |
| Cursor | Copied history | Copied history on Linux with the managed SDK, its configured API access, and the model’s SDK-default effort. |
| Hermes | Copied history, using the parent's profile | Copied history on Linux with the managed runtime and a supported model route from the parent's profile. |
| Grok | Copied history | Unsupported. The integration does not enforce read-only tools. |
| Antigravity | Copied history | Unsupported. The integration does not enforce read-only tools. |
| Custom ACP | Copied history, using the parent's agent | Unsupported. ACP permissions alone do not guarantee that the agent's own tools are read-only. |

Managed side chats can reference the copied text. They have no workspace write, shell, or delegation tools.
