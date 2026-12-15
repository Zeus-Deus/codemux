# Mobile remote control

The first mobile release grew out of PR #391's independent-client work (8bcdbc11). The original PassPage prototype under `design/` remains separate from the production implementation.

## Using it

Open the remote-control URL in a browser. For hosted access, visit `https://app.codemux.org`, sign in and choose a desktop. For a direct connection, use the pairing link or code from your desktop. Installation is optional. The mobile layout applies below 1024 CSS pixels and up to 1376 pixels on touch-first devices without hover, so tablets can rotate without switching layouts. Native Tauri windows retain the desktop layout.

- **Workspaces** opens with search and the All, Needs you, Working and Settled filters. Search by workspace, project or branch. The list remembers your place when you return. Unsent new chats appear under All. Tap a draft to continue it or use its discard action to remove it after confirmation.
- **New workspace** opens a chat. Choose a project, model and checkout or worktree, then send the first prompt. Use Actions to create a project, clone a repository, or open Settings, Automations, Devices, Usage and pull requests.
- **Sessions** opens when you tap the workspace title. Switch or close a session, start a chat, or open a terminal or browser. Existing CLI sessions are available here too.
- **Workspace tools** opens from the ellipsis. Use History to find a prompt, Files to edit and save a file, or Changes to review a diff. The browser Back action follows the same path as the header arrow, from a file to Files, then back to the chat and the workspace list. Drag a sheet down by its header to dismiss it.
- **Typing** keeps the composer above the keyboard. On short screens, dismiss the keyboard with the header button to see the full set of project and composer controls. Pinch zoom stays available.
- **Attachments** lets you review multiple images together. Tap the thumbnail stack to open the list, tap an image to preview it or use its remove button. If a transfer fails, tap the error icon and choose Retry upload after reconnecting. Retrying an upload leaves the prompt unsent.
- **Terminal** follows the desktop size by default. Tap Keyboard to type, Fit to resize the shared terminal to your phone, or Follow to resume following the desktop. Other viewers can also resize the terminal. Browser previews likewise use the desktop browser's viewport.
- **Connection loss** leaves your prompt editable and disables Send until the connection returns. If the app starts offline, the reconnect page retries when the browser comes online. Agents run on the connected desktop.

The browser has its own workspace, session and pane selection. Files, terminal processes, agent actions and shared settings affect the desktop. The remote interface hides controls that require desktop-only permissions.

With browser storage available, new-workspace drafts persist locally. Existing conversations keep unsent text across reloads in the same tab. Hosted drafts are separated by desktop. When upgrading from a version that shared drafts across desktops, the first desktop you connect to keeps the previous drafts. Check the target before sending. Save file edits before reloading. Staged attachments and review replies are held in memory.

## Installation and notifications

Open the bell on Workspaces or go to Settings → Notifications. Choose the alerts you want, tap **Enable notifications**, approve the browser prompt and tap **Send test notification**. Keep Codemux running on your desktop for background alerts. Incoming events never request permission.

**iOS/iPadOS:** Share → Add to Home Screen, then open the installed icon and enable notifications. Web Push requires iOS/iPadOS 16.4 or later and a supported Home Screen web app. No Apple Developer account or native app build is involved. [WebKit platform announcement](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/).

**Android:** use the captured browser Install prompt where available, or Install app / Add to Home screen in the browser menu. Push support is detected instead of assuming an OS/browser supports it. Denied permission and insecure origins have actionable explanations.

Each desktop has its own service-worker push scope and VAPID key. The desktop encrypts notification payloads and sends directly to the browser's push service, so delivery does not depend on the phone keeping its WebSocket alive. Categories are questions/approvals, completion and failures. A failed GUI turn does not also emit completion. Desktop focus does not suppress phone alerts; workspace mute does.

Push registration is bound to the authenticated, approved remote session on the server, never a caller-supplied session ID. Delivery rechecks session revocation, current subscription and category preferences. The endpoint allowlist covers Safari, Chrome, Firefox and Windows push services; redirects and arbitrary hosts are rejected. Expired endpoints are pruned. Private key and subscriptions live in the user's Codemux config directory in `web-push.json` (0600 on Unix), outside synced settings. Logs do not include endpoints, keys or payloads.

Tapping an alert opens the correct origin/device/workspace/pane through normal authentication. Hosted notification targets survive the GitHub OAuth round trip. The worker caches no credentials, source files, API responses or workspace data; a failed offline navigation displays a reconnect screen.

## Deployment

`npm run build` includes `/manifest.webmanifest`, `/sw.js` and `/icons/`. The existing hosted release bundle and Tauri embedded assets include these files. Serve the hosted bundle at the origin root over HTTPS. Keep `/sw.js` revalidatable, serve it as JavaScript, and allow same-origin workers under the site's CSP. Service-worker scopes must remain same-origin. No additional cloud push service or API deployment is required: the updated desktop owns push delivery and needs outbound HTTPS access to the browser push services.

This work has **not** been deployed to app.codemux.org. It also does not grant remote clients native OS/account administration or destructive worktree removal; the explicit remote command policy is retained. Normal development actions needed by review, presets and automations are included in that policy.

## Verification from the original mobile release

Completed locally:

- TypeScript check and production build.
- Targeted tests covering remote state/activation and shim, mobile viewport and pinch-zoom behavior, composer and image attachment, terminal teardown and explicit mobile resizing, workspace creation, app shell/right panel, pull requests, hosted OAuth, Web Push permission/rollback/unsubscribe, service-worker navigation/offline handling and notification routing.
- Rust check and targeted push tests for endpoint validation, subscription keys and failure/completion deduplication.
- Real HTTP/WebSocket integration: pair and authenticate, bootstrap, register/configure/remove push, reject private endpoints, preserve independent client selection, create a bound chat workspace, archive/restore without moving the desktop, and reject forbidden commands.
- Codemux browser at 320×568, 390×844, 768×1024 and 1280×800: creation, settle/unsettle, chat, draft preservation, files/file preview, settings, installation guidance and pull-request navigation. Editable fields use at least 16px without disabling accessibility zoom; the composer and its text mirror have matching font metrics. No document-width overflow in the checked screens.
- Production preview: manifest loads, JavaScript MIME is correct, root and per-host service workers register/activate, and the pairing form fits at phone width. Temporary validation registrations were removed.

The browser uses mock development data for visual work; the WebSocket test uses an isolated backend and sends no real push notification. Physical iPhone/Android keyboard, OS permission sheets and closed-app push delivery are **not yet device-verified**.

## Physical device checks before release

Run these checks in both the browser and the installed app on iPhone and Android where supported.

1. Install from HTTPS and opt in using the bell/settings screen. Send the test notification, then background/close the app and trigger approval, success and failure on the desktop.
2. Tap each alert, including after login expires and while connected to another desktop. Confirm it opens the intended workspace and pane.
3. Type a multiline prompt, rotate, show/hide the keyboard, open model selection, attach an image, switch workspaces and return. Check draft/caret, safe areas and accessible pinch zoom.
4. Drop connectivity, verify the retained draft and disabled Send, then reconnect. Revoke the remote session on the desktop and verify push stops. Test notification denial and re-enabling.
5. Keep desktop and phone open simultaneously: verify browsing is independent and shared edits, prompts and explicit terminal resizing behave consistently.
6. Use the system Back gesture to close a picker, return from a file to Files and leave a workspace. Confirm an unsaved form can cancel navigation. Check that the list keeps its search and scroll position.
7. Leave a new chat unsent and background the app immediately after typing. Reopen it and check the draft under All. When using two hosted desktops, verify each one shows only its own drafts.
8. Select several photos, including one that needs to download from the photo library. Check that the attachment count and previews match the selection. Interrupt an upload, reconnect, retry and confirm the draft stays unsent.

## Visual evidence from the original mobile release

| Screen | Capture |
| --- | --- |
| New GUI workspace | [390px](assets/mobile-remote/new-chat-390.png) |
| Phone workspaces | [390px](assets/mobile-remote/workspaces-390.png) |
| Small-phone chat | [320px](assets/mobile-remote/chat-320.png) |
| File explorer | [320px](assets/mobile-remote/files-320.png) |
| File preview | [320px](assets/mobile-remote/file-preview-320.png) |
| Phone chat and draft | [390px](assets/mobile-remote/chat-390.png) |
| Pull request review | [390px](assets/mobile-remote/review-390.png) |
| Production pairing | [390px](assets/mobile-remote/pairing-390.png) |
| Tablet workspaces | [768px](assets/mobile-remote/workspaces-tablet.png) |
| Desktop layout | [1280px](assets/mobile-remote/desktop-1280.png) |

## Focused mobile navigation refinement

Read-only research of Remodex and Hermex found the same useful pattern: a dedicated phone conversation destination with a compact header and secondary controls disclosed in menus/sheets. Both preserve the underlying input while changing composer presentation. Codemux applies the navigation/disclosure pattern while retaining its established composer for provider/model selection and input stability.

- [Remodex phone navigation](https://github.com/Emanuele-web04/remodex/blob/fc3aedea8aade44b50ac944b4801e7a16733ee4d/CodexMobile/CodexMobile/ContentView.swift#L480)
- [Remodex contextual toolbar](https://github.com/Emanuele-web04/remodex/blob/fc3aedea8aade44b50ac944b4801e7a16733ee4d/CodexMobile/CodexMobile/Views/Turn/Core/TurnToolbarContent.swift#L41)
- [Hermex conversation navigation](https://github.com/uzairansaruzi/hermex/blob/fbec84ff49749f0e3fae566a314c928b7137ca88/HermesMobile/Features/Chat/ChatView.swift#L803-L837)
- [Hermex persistent input and composer disclosure](https://github.com/uzairansaruzi/hermex/blob/fbec84ff49749f0e3fae566a314c928b7137ca88/HermesMobile/Features/Chat/ChatComposerView.swift#L680-L780)

The conversation now has one 53px header. Sessions (including terminal, browser, editor, diff and split panes) are in a title-triggered bottom sheet. Files, Changes, Review, Tasks, Subagents, Browser and git/issue details are in Tools. The keyboard dismissal control appears in the header only while needed. Touch targets remain at least 44px; sheet motion respects reduced motion and focus returns to its trigger. Installation and notification settings remain available from Home and app actions. Native desktop layout is unchanged.

Focused tests cover ordered tab/pane activation, failures, editor dirty/status labels, sheet focus restoration, launching a new session, draft preservation through tools/home, and keeping the hidden conversation full-width under tools. These are browser interactions, not a claim of identical UIKit/SwiftUI effects or physical-device verification.

Latest captures supersede the earlier persistent-footer screenshots:

| Focused screen | Capture |
| --- | --- |
| Conversation | [390px](assets/mobile-remote/focused-chat-390.png) |
| Workspace tools | [390px](assets/mobile-remote/focused-tools-390.png) |
| Sessions | [390px](assets/mobile-remote/focused-sessions-390.png) |

### Touch-friendly conversation history

Mobile now replaces the desktop message-trail stripes with **Tools → History**. The bottom sheet lists prompts newest first, searches the whole conversation and shows 50 results at a time, with an option to show older prompts. Tapping a prompt closes History and jumps to that turn; Jump to latest remains available. Opening History focuses its heading instead of summoning the keyboard. Desktop keeps its existing message trail.

TypeScript and 101 targeted history, shell, message-list and desktop-trail tests passed. Browser verification searched a 522-turn conversation and jumped to turn 2 at 390px; the sheet also fits at 320px without document overflow, with 16px search text. Physical-device keyboard behavior remains part of the release checks above.

| History refinement | Capture |
| --- | --- |
| Searchable prompt history | [390px](assets/mobile-remote/history-390.png) |
| Conversation after jumping, without the rail | [390px](assets/mobile-remote/history-chat-390.png) |
