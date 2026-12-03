import { codemuxToolName, launchedChatId } from "@/lib/agent-chat/codemux-tool-presentation";
import { openDelegatedChat } from "./delegation-actions";
import { isWorkspaceLaunchCall, workspaceLaunchFailed } from "@/lib/agent-chat/workspace-launch";
import { Kbd } from "@/components/ui/kbd";
import { HermesPermissionOptions, isExactOptionPermission, hermesPermissionAllowed } from "./HermesPermissionOptions";
import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { ChevronDown, ChevronRight, X } from "lucide-react";

import { Collapse } from "@/components/ui/collapse";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  buildPermissionUpdate,
  formatPermissionRule,
  suggestPermissionRule,
  type PermissionRuleSpec,
  type PermissionScope,
} from "@/lib/agent-chat/permission-rules";
import { isLazyToolResultStub } from "@/lib/agent-chat/lazy-tool-result";
import { presentationToolName, toolPresentation } from "@/lib/agent-chat/native-tool-call";
import { hasToolResultImages } from "@/lib/agent-chat/tool-result-images";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import type {
  PermissionRequestItem,
  ToolCallItem,
} from "@/lib/agent-chat/types";
import type { ApprovalDecision } from "@/tauri/events";

import { formatActivityDuration, stepDurationMs } from "./activity-steps";
import { useChatProvider } from "./chat-provider-context";
import { StepElapsed } from "./StepElapsed";
import { AskActions, AskResolvedLine, AskSection, AskTitle, DenyReasonField } from "./ask";
import { ToolCallBlock } from "./ToolCallBlock";
import { ToolCallBody } from "./ToolCallBodies";
import { ToolCallStatus } from "./ToolCallStatus";
import { toolIcon } from "./tool-visuals";

interface Props {
  item: ToolCallItem;
  /** The call's turn is still running, so a `running` call really is. A
   *  settled transcript can hold a call that never reported back (crash,
   *  quit); its start time is no longer meaningful, so no timer counts. */
  turnLive?: boolean;
  /** Resolved from the slice by matching `item.approval_request_id`
   *  against the thread's permission requests. `null` when the tool
   *  call is not gated (bypassPermissions mode) or the request event
   *  hasn't landed yet. */
  approval: PermissionRequestItem | null;
  onDecide: (decision: ApprovalDecision) => void;
}

/**
 * Stage 1 merged card — tool call header, result body, and inline
 * approval footer in one row. Replaces the two stacked rows that the
 * prior ToolCallStatus + ToolCallBlock + PermissionRequestBlock
 * arrangement produced.
 *
 * Six visual states driven by `(approval.resolution, item.status)`:
 *
 *   pending_approval  approval=pending           → header + expanded input + Allow/Deny
 *   responding        approval=responding        → header + "Submitting decision…"
 *   expired           approval=failed            → error header + expiry explanation
 *   denied            approval=resolved & deny   → header with strike-through + one-liner
 *   executing         no approval & status=running → header + spinner, body collapsed
 *   success           status=done                → header + check, body collapsed, expandable
 *   error             status=error               → header with muted-red target + X, body expanded
 */
export const ToolCallCard = memo(function ToolCallCard({
  item,
  turnLive = false,
  approval,
  onDecide,
}: Props) {
  const payload = approval?.payload;
  const provider = useChatProvider();
  const bridgeName =
    item.tool_name === "mcp__codemux__codemux_call_plugin_tool" ||
    item.tool_name === "codemux_call_plugin_tool";
  const target =
    bridgeName &&
    typeof payload === "object" &&
    payload !== null &&
    "plugin_bridge_target" in payload &&
    payload.plugin_bridge_target === true &&
    "tool_name" in payload &&
    typeof payload.tool_name === "string" &&
    "tool_input" in payload
      ? { name: payload.tool_name, input: payload.tool_input }
      : null;
  const displayItem = target
    ? { ...item, tool_name: target.name, input: target.input }
    : item;
  const resolution = approval?.resolution;
  const isPendingApproval = resolution?.state === "pending";
  const isResponding = resolution?.state === "responding";
  const isRequestFailed = resolution?.state === "failed";
  const isDenied =
    resolution?.state === "resolved" && resolution.decision.decision !== "allow" && resolution.decision.decision !== "allow_for_session" && !(resolution.decision.decision === "provider_option" && hermesPermissionAllowed(approval?.payload, resolution.decision.option_id));
  const isWorkspaceLaunch = isWorkspaceLaunchCall(item);
  const launchFailed = isWorkspaceLaunch && workspaceLaunchFailed(item);
  const isError = item.status === "error" || launchFailed;
  const isExecuting =
    !isPendingApproval &&
    !isResponding &&
    !isRequestFailed &&
    !isDenied &&
    !isError &&
    item.status === "running";
  const isSuccess = !isError && item.status === "done";

  // Default collapsed behavior:
  //  - pending_approval: expanded so user can see what they're approving.
  //  - error: expanded (auto-expand on error).
  //  - Edit/Write diffs: expanded so the diff card reads inline (design D7).
  //  - everything else: collapsed; user can toggle.
  const presentedName = presentationToolName(displayItem);
  const isDiffTool =
    presentedName === "Edit" ||
    presentedName === "MultiEdit" ||
    presentedName === "Write";
  // A result carrying an image (e.g. a screenshot) is a visual payload
  // meant to be seen — expand it inline like a diff rather than hiding
  // it behind a chevron.
  const hasImages = hasToolResultImages(item.result_content);
  const defaultExpanded = isPendingApproval || isError || isDiffTool || hasImages;
  const [expanded, setExpanded] = useState(defaultExpanded);
  const hasSeenImagesRef = useRef(hasImages);

  // Tool cards usually mount while the call is still running, before
  // `result_content` exists. Open once when a renderable image first arrives;
  // tracking the transition prevents ordinary rerenders from undoing a user's
  // later manual collapse.
  useEffect(() => {
    if (hasImages && !hasSeenImagesRef.current) {
      setExpanded(true);
      hasSeenImagesRef.current = true;
    }
  }, [hasImages]);

  // A streamed Codex refusal arrives after the collapsed card has mounted.
  useEffect(() => {
    if (launchFailed) setExpanded(true);
  }, [launchFailed]);

  const visualName = isWorkspaceLaunch ? "workspace_launch" : presentedName;
  const Icon = toolIcon(visualName);

  const launchTool = toolPresentation(displayItem);
  const launchedThread = codemuxToolName(launchTool.name) === "thread_launch" && item.status === "done"
    ? launchedChatId(item.result_content)
    : null;
  const launchTitle = launchTool.input && typeof launchTool.input === "object" && "title" in launchTool.input && typeof launchTool.input.title === "string"
    ? launchTool.input.title : null;
  const hasResultBody = hasRenderableContent(item.result_content);
  const inputText = hasRenderableInput(displayItem.input)
    ? safeStringify(displayItem.input)
    : null;
  const canExpand = hasResultBody || inputText !== null;
  // The approval states own the card's body slot, so only a settled or
  // executing call toggles.
  const toggleable =
    canExpand && !isPendingApproval && !isResponding && !isDenied;
  const showBody = expanded && toggleable;
  const bodyId = useId();
  // An approval-gated call runs from the moment it was answered, not from
  // when the request was raised.
  const timed =
    item.approved_at != null ? { ...item, started_at: item.approved_at } : item;
  const duration = stepDurationMs(timed);

  // Pending: the call is a question to the person, drawn like every other
  // ask. Keyed on the request id so a fresh approval remounts the footer and
  // clears the deny textarea / dropdown state.
  if (isPendingApproval && approval) {
    const requestTool =
      provider === "antigravity" &&
      presentedName === "Bash" &&
      isRecord(payload) &&
      isRecord(payload.toolCall)
        ? payload.toolCall
        : null;
    const storedTitle = isRecord(displayItem.input) ? displayItem.input.title : null;
    const requestTitle = nonemptyString(requestTool?.title)
      ? requestTool.title.trim()
      : requestTool && nonemptyString(storedTitle) ? storedTitle.trim() : undefined;
    const approvalInput = requestTool
      ? antigravityApprovalInput(displayItem.input, requestTool.rawInput)
      : displayItem.input;
    const approvalInputText = typeof approvalInput === "string"
      ? approvalInput
      : hasRenderableInput(approvalInput) ? safeStringify(approvalInput) : null;
    if (isExactOptionPermission(approval.payload)) {
      return (
        <div data-approval-pending="true">
          <HermesPermissionOptions
            key={approval.request_id}
            payload={approval.payload}
            onDecide={onDecide}
            title={requestTitle}
            summary={requestTool ? undefined : <ToolCallStatus item={displayItem} />}
            fallbackInput={inputText}
            inputText={requestTool ? approvalInputText : undefined}
          />
        </div>
      );
    }
    return (
      <AskSection
        data-approval-pending="true"
        aria-label="Approval request from the agent"
      >
        <AskTitle>Approval requested: {requestTitle || presentedName}</AskTitle>
        <ApprovalFooter
          key={approval.request_id}
          requestId={approval.request_id}
          inputText={requestTool ? approvalInputText : inputText}
          onDecide={onDecide}
          toolName={displayItem.tool_name}
          toolInput={displayItem.input}
        />
      </AskSection>
    );
  }

  // One activity line: the tool's icon (a spinner while it runs, a cross
  // when it failed), the plain verb and its target, how long it took.
  const leading = isExecuting || isResponding ? (
    <Spinner className="size-3 text-foreground" immediate label="Running" />
  ) : isError ? (
    <X className="size-3.5 text-bad" aria-hidden />
  ) : (
    <Icon className="size-3.5" aria-hidden />
  );
  const headerContent = (
    <>
      <span className="flex size-4 shrink-0 items-center justify-center">{leading}</span>
      <span
        className={cn(
          "block min-w-0 truncate",
          isDenied && "line-through text-subtle-foreground",
          isExecuting && "font-medium text-foreground",
        )}
      >
        <ToolCallStatus item={displayItem} />
        {item.status === "unconfirmed" && <span className="ml-2 text-label text-subtle-foreground">Outcome unconfirmed · no completion was reported</span>}
      </span>
      {isExecuting && turnLive ? (
        <StepElapsed step={timed} className={ELAPSED_CLASS} />
      ) : duration != null && (isSuccess || isError) ? (
        <span className={ELAPSED_CLASS}>{formatActivityDuration(duration)}</span>
      ) : null}
      {isError ? <span className="shrink-0 text-label text-bad">Failed</span> : null}
      {toggleable && (
        <ChevronRight
          className={cn(
            "size-3 shrink-0 text-subtle-foreground transition-transform duration-150 motion-reduce:transition-none",
            expanded && "rotate-90",
          )}
          aria-hidden
        />
      )}
    </>
  );
  const headerClass =
    "flex w-fit max-w-full min-w-0 items-center gap-2.5 rounded-sm text-body-sm leading-5 text-muted-foreground";

  return (
    <div data-tool-call-line className="min-w-0">
      {/* The whole line is the disclosure target, like a work-log row. It
          stays plain text while an approval decides what it shows. */}
      {toggleable ? (
        <button
          type="button"
          aria-expanded={expanded}
          // Collapse mounts the body on first open; point at it only then.
          aria-controls={expanded ? bodyId : undefined}
          onClick={() => setExpanded((v) => !v)}
          className={cn(
            headerClass,
            "min-h-6 text-left transition-colors duration-100 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring",
          )}
        >
          {headerContent}
        </button>
      ) : (
        <div className={cn(headerClass, "min-h-6")}>{headerContent}</div>
      )}

      {launchedThread && <div className="flex items-center gap-3 pl-6.5 pt-1 text-body-sm text-muted-foreground"><span className="min-w-0 truncate">Started chat{launchTitle ? ` · ${launchTitle}` : ""}</span><Button variant="outline" size="xs" onClick={() => void openDelegatedChat(launchedThread)}>Open chat</Button></div>}

      {isResponding && (
        <AskResolvedLine outcome="pending" className="pl-6.5">Submitting decision…</AskResolvedLine>
      )}

      {isRequestFailed && resolution?.state === "failed" && (
        <AskResolvedLine outcome="info" className="pl-6.5">{resolution.message}</AskResolvedLine>
      )}

      {isDenied && resolution?.state === "resolved" && (
        <AskResolvedLine
          outcome={resolution.decision.decision === "cancel" ? "cancelled" : "denied"}
          className="pl-6.5"
        >
          {denialLabel(resolution.decision)}
        </AskResolvedLine>
      )}

      {/* Result body when expanded — known tools get a polished
          renderer, unknown tools fall back to the raw JSON dump. */}
      <Collapse open={showBody} id={bodyId} keepMounted>
        <div className="pb-1 pl-6.5 pt-2">
          <ToolCallBody item={item} />
        </div>
      </Collapse>
    </div>
  );
});

const ELAPSED_CLASS =
  "shrink-0 whitespace-nowrap text-caption tabular-nums text-subtle-foreground";

// ---------------------------------------------------------------------------
// Approval footer
// ---------------------------------------------------------------------------

interface ApprovalFooterProps {
  requestId: string;
  inputText: string | null;
  toolName: string;
  toolInput: unknown;
  onDecide: (decision: ApprovalDecision) => void;
}

/** Request ids whose Allow button already took focus once. A virtualized
 *  row remounts when it scrolls back into view and must not grab focus
 *  again then. */
const autoFocusedRequests = new Set<string>();

const SCOPE_ITEMS: ReadonlyArray<{
  scope: Exclude<PermissionScope, "once">;
  label: string;
  where: string;
}> = [
  { scope: "session", label: "For this session", where: "not saved" },
  { scope: "project", label: "For this project", where: ".claude/settings.local.json" },
  { scope: "user", label: "For all projects", where: "~/.claude/settings.json" },
];

function ApprovalFooter({
  requestId,
  inputText,
  onDecide,
  toolName,
  toolInput,
}: ApprovalFooterProps) {
  const [denying, setDenying] = useState(false);
  const [reason, setReason] = useState("");
  const [menuOpen, setMenuOpen] = useState(false);
  const allowRef = useRef<HTMLButtonElement | null>(null);
  // Synchronous in-flight guard. The parent flips
  // `approval.resolution` to `responding` after the IPC round-trips,
  // but rapid double-clicks can fire `handleAllow` (or `confirmDeny`)
  // in the same tick before React re-renders. Once we've dispatched
  // a decision for this approval, all further clicks are dropped —
  // the footer is about to unmount when `responding` lands.
  const dispatchedRef = useRef(false);

  const scopedRule = useMemo(
    () => suggestPermissionRule(toolName, toolInput),
    [toolName, toolInput],
  );
  const anyInputRule: PermissionRuleSpec = { toolName };
  // Settings rules (`Bash(git status:*)`) are Claude's model; other
  // providers drop `updated_permissions`. They get the session-wide allow
  // they do support instead of rules that would silently do nothing.
  const provider = useChatProvider();
  const claudeRules = provider === null || provider === "claude";
  // Antigravity's own "allow always" can outlive the chat, and Codemux
  // answers a session-wide allow there as a single allow, so it only
  // offers Allow and Deny.
  const offersAllowAlways = provider !== "antigravity";

  // Take keyboard focus only when nothing else holds it. A focused
  // composer, even an empty one, is where the user is about to type, and
  // an Enter landing on Allow there would approve by accident.
  useEffect(() => {
    if (autoFocusedRequests.has(requestId)) return;
    autoFocusedRequests.add(requestId);
    // Only recent requests can remount; keep the set bounded.
    if (autoFocusedRequests.size > 64) {
      const oldest = autoFocusedRequests.values().next().value;
      if (oldest !== undefined) autoFocusedRequests.delete(oldest);
    }
    const active = document.activeElement;
    if (active && active !== document.body) return;
    allowRef.current?.focus({ preventScroll: true });
  }, [requestId]);

  const handleAllow = (
    scope: PermissionScope,
    rule: PermissionRuleSpec = anyInputRule,
  ) => {
    if (dispatchedRef.current) return;
    const updatedPermissions = buildPermissionUpdate(scope, rule);
    if (scope !== "once" && !updatedPermissions) {
      // Defensive: helper returned undefined for a persistent scope
      // (currently only possible if `PermissionScope` gains a new
      // member that the helper hasn't been taught). Drop to a
      // one-shot allow rather than silently writing nothing or
      // accidentally targeting `userSettings`.
      onDecide({ decision: "allow" });
      dispatchedRef.current = true;
      return;
    }
    dispatchedRef.current = true;
    onDecide({
      decision: "allow",
      ...(updatedPermissions ? { updated_permissions: updatedPermissions } : {}),
    });
    // Toast wording is action-oriented (not past-tense) because the
    // SDK persists the rule asynchronously and the sidecar does not
    // currently surface a write-failed signal. The exact rule and the
    // settings-file path are shown so the user can verify both.
    const ruleText = formatPermissionRule(rule);
    if (scope === "session") {
      toast.success(`Allowing ${ruleText} for this session`, {
        description: "Not saved to settings",
      });
    } else if (scope === "project") {
      toast.success(`Allowing ${ruleText} for this project`, {
        description: "Rule saved to .claude/settings.local.json",
      });
    } else if (scope === "user") {
      toast.success(`Allowing ${ruleText} for all projects`, {
        description: "Rule saved to ~/.claude/settings.json",
      });
    }
  };

  const allowForSession = () => {
    if (dispatchedRef.current) return;
    dispatchedRef.current = true;
    onDecide({ decision: "allow_for_session" });
  };

  const confirmDeny = () => {
    if (dispatchedRef.current) return;
    dispatchedRef.current = true;
    onDecide({ decision: "deny", message: reason || "User denied" });
  };

  const cancelDeny = () => {
    setDenying(false);
    setReason("");
  };

  // Single-key shortcuts while focus is inside the footer: Enter already
  // activates the focused Allow button, A opens the Allow-always menu and
  // D starts a denial.
  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    // Keys typed in the open Allow-always menu bubble here through the
    // React tree (the menu is portaled, not a DOM child). They belong to
    // the menu's own navigation and typeahead.
    if (menuOpen || denying || e.metaKey || e.ctrlKey || e.altKey) return;
    const key = e.key.toLowerCase();
    if (key === "a" && offersAllowAlways) {
      e.preventDefault();
      setMenuOpen(true);
    } else if (key === "d") {
      e.preventDefault();
      setDenying(true);
    }
  };

  return (
    <div
      className="group/approval flex min-w-0 flex-col gap-3"
      onKeyDown={handleKeyDown}
    >
      {inputText !== null && (
        <ToolCallBlock content={null} text={inputText} />
      )}
      {!denying ? (
        // Approval hierarchy:
        //   • Allow         → primary affirmative (overlay-button token,
        //                     same pattern as PlanProposalBlock's
        //                     "Accept & execute" and PermissionRequest-
        //                     Block's Allow).
        //   • Allow always  → outline (still affirmative, but persistent
        //                     scope; the dropdown caret signals the
        //                     extra choice).
        //   • Deny          → ghost-muted (passive; only takes focus if
        //                     the user actively wants to refuse).
        // No accent colour anywhere — the chat-ui skill keeps the
        // conversation neutral.
        <AskActions>
          <Button
            ref={allowRef}
            type="button"
            size="sm"
            onClick={() => handleAllow("once")}
          >
            Allow
          </Button>
          {offersAllowAlways && (
          <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
            <DropdownMenuTrigger asChild>
              <Button
                type="button"
                variant="outline"
                size="sm"
              >
                Allow always
                <ChevronDown className="ml-1 size-3" aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="start"
              className={cn("text-label", claudeRules ? "w-80" : "w-48")}
            >
              {!claudeRules && (
                <DropdownMenuItem
                  onSelect={allowForSession}
                  className="text-label"
                >
                  For this session
                </DropdownMenuItem>
              )}
              {/* The narrow rule leads; the any-input rule sits last and
                  says plainly how much it covers. */}
              {claudeRules && scopedRule && (
                <>
                  <RuleScopeGroup
                    rule={scopedRule}
                    onPick={(scope) => handleAllow(scope, scopedRule)}
                  />
                  <DropdownMenuSeparator />
                </>
              )}
              {claudeRules && (
                <RuleScopeGroup
                  rule={anyInputRule}
                  anyInput
                  onPick={(scope) => handleAllow(scope, anyInputRule)}
                />
              )}
            </DropdownMenuContent>
          </DropdownMenu>
          )}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => setDenying(true)}
          >
            Deny
          </Button>
          <span
            data-testid="approval-key-hints"
            className="ml-auto hidden items-baseline gap-3.5 text-caption text-subtle-foreground group-focus-within/approval:flex"
          >
            <span><Kbd>↵</Kbd> allow</span>{offersAllowAlways && <span><Kbd>A</Kbd> always</span>}<span><Kbd>D</Kbd> deny</span>
          </span>
        </AskActions>
      ) : (
        <>
          <DenyReasonField autoFocus value={reason} onChange={setReason} onEscape={cancelDeny} />
          <AskActions>
            <Button
              type="button"
              variant="destructive"
              size="sm"
              className="border-line-strong"
              onClick={confirmDeny}
            >
              Confirm deny
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={cancelDeny}
            >
              Cancel
            </Button>
          </AskActions>
        </>
      )}
    </div>
  );
}

/** One rule and the three places it can live. The rule is printed exactly
 *  as it will be written, so "Allow always" never hides how much it
 *  allows. */
function RuleScopeGroup({
  rule,
  anyInput = false,
  onPick,
}: {
  rule: PermissionRuleSpec;
  anyInput?: boolean;
  onPick: (scope: Exclude<PermissionScope, "once">) => void;
}) {
  const ruleText = formatPermissionRule(rule);
  return (
    <DropdownMenuGroup aria-label={ruleText}>
      <DropdownMenuLabel className="flex min-w-0 items-baseline gap-2">
        <span
          className={cn(
            "min-w-0 truncate font-mono text-caption",
            anyInput ? "text-muted-foreground" : "text-foreground",
          )}
          title={ruleText}
        >
          {ruleText}
        </span>
        {anyInput && (
          <span className="shrink-0 text-caption text-muted-foreground">
            {rule.toolName === "Bash" ? "any command" : "any input"}
          </span>
        )}
      </DropdownMenuLabel>
      {SCOPE_ITEMS.map(({ scope, label, where }) => (
        <DropdownMenuItem
          key={scope}
          onSelect={() => onPick(scope)}
          className="text-label gap-3"
        >
          <span>{label}</span>
          <span className="ml-auto text-caption text-muted-foreground">
            {where}
          </span>
        </DropdownMenuItem>
      ))}
    </DropdownMenuGroup>
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function denialLabel(decision: ApprovalDecision): string {
  switch (decision.decision) {
    case "provider_option":
      return `Hermes permission: ${decision.option_id}`;
    case "deny":
      return `Denied${decision.message ? `: ${decision.message}` : ""}`;
    case "cancel":
      return "Cancelled";
    // `allow` / `allow_for_session` would never land here because
    // the caller checks for `decision !== "allow"` before rendering
    // this branch — but the switch is exhaustive so TypeScript
    // doesn't narrow against it.
    case "allow":
    case "allow_for_session":
      return "Allowed";
  }
}

function hasRenderableContent(content: unknown): boolean {
  if (content == null) return false;
  // A lazily-stubbed body renders (preview + a fetch affordance), so the
  // chevron must stay available.
  if (isLazyToolResultStub(content)) return true;
  if (typeof content === "string") return content.length > 0;
  if (Array.isArray(content)) return content.length > 0;
  return true;
}

function hasRenderableInput(input: unknown): boolean {
  if (input == null) return false;
  if (typeof input === "object") {
    return Object.keys(input as Record<string, unknown>).length > 0;
  }
  return true;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function antigravityApprovalInput(storedInput: unknown, requestInput: unknown): unknown {
  if (!hasRenderableInput(requestInput) || (typeof requestInput === "string" && !requestInput.trim())) {
    return storedInput;
  }
  const stored = isRecord(storedInput) ? storedInput : {};
  if (typeof requestInput === "string") {
    return nonemptyString(stored.cwd) ? { rawInput: requestInput, cwd: stored.cwd } : requestInput;
  }

  const details: Record<string, unknown> = isRecord(requestInput)
    ? { ...requestInput }
    : { rawInput: requestInput };
  const suppliesCommand = ["CommandLine", "command_line", "commandLine", "command"]
    .some((key) => nonemptyString(details[key]));
  const suppliesCwd = ["Cwd", "WorkingDirectory", "working_dir", "workingDir", "cwd"]
    .some((key) => nonemptyString(details[key]));
  if (!suppliesCommand) {
    if (nonemptyString(stored.command)) {
      details.command = stored.command;
    } else if (!("rawInput" in details)) {
      const rawInput = stored.rawInput ?? (typeof storedInput === "string" ? storedInput : null);
      if (rawInput != null) details.rawInput = rawInput;
    }
  }
  if (!suppliesCwd && nonemptyString(stored.cwd)) details.cwd = stored.cwd;
  return details;
}

function nonemptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}
