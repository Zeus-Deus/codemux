import { HermesPermissionOptions, hermesPermissionAllowed, isExactOptionPermission } from "./HermesPermissionOptions";
import { memo, useState } from "react";

import { Button } from "@/components/ui/button";
import type { PermissionRequestItem } from "@/lib/agent-chat/types";
import type { ApprovalDecision } from "@/tauri/events";

import { AskActions, AskResolvedLine, AskSection, AskTitle, DenyReasonField, type AskOutcome } from "./ask";
import { ToolCallBlock } from "./ToolCallBlock";
import { useChatProvider } from "./chat-provider-context";

interface Props {
  item: PermissionRequestItem;
  onDecide: (decision: ApprovalDecision) => void;
}

/**
 * Minimal inline approval prompt (Step 2). No modal, no overlay.
 * Three buttons: Allow / Deny / Allow-for-session. Deny reveals a
 * reason textarea before confirming. Once resolved the block collapses
 * to a one-line status.
 */
export const PermissionRequestBlock = memo(function PermissionRequestBlock({
  item,
  onDecide,
}: Props) {
  const [denying, setDenying] = useState(false);
  const [reason, setReason] = useState("");
  // Antigravity answers a session-wide allow as a single allow (its own
  // "allow always" can outlive the chat), so the choice is not offered.
  const offersAllowSession = useChatProvider() !== "antigravity";

  if (item.resolution.state === "resolved") {
    return (
      <AskResolvedLine outcome={resolvedOutcome(item.resolution.decision, item.payload)}>
        {resolvedLabel(item.resolution.decision)}
      </AskResolvedLine>
    );
  }

  if (item.resolution.state === "responding") {
    return <AskResolvedLine outcome="pending">Pending…</AskResolvedLine>;
  }

  if (item.resolution.state === "failed") {
    return <AskResolvedLine outcome="info">{item.resolution.message}</AskResolvedLine>;
  }

  if (isExactOptionPermission(item.payload)) return <HermesPermissionOptions payload={item.payload} onDecide={onDecide} />;

  const toolName = readToolName(item.payload);
  const toolInput = readToolInput(item.payload);
  const inputText =
    toolInput != null ? JSON.stringify(toolInput, null, 2) : null;

  const allow = () => onDecide({ decision: "allow" });
  const allowSession = () => onDecide({ decision: "allow_for_session" });
  const confirmDeny = () => {
    onDecide({ decision: "deny", message: reason || "User denied" });
  };

  return (
    <AskSection aria-label="Approval request from the agent">
      <AskTitle>Approval requested{toolName ? `: ${toolName}` : ""}</AskTitle>
      {inputText && (
        <ToolCallBlock content={null} text={inputText} />
      )}
      {!denying ? (
        <AskActions>
          <Button type="button" size="sm" onClick={allow}>
            Allow
          </Button>
          {offersAllowSession && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={allowSession}
            >
              Allow for session
            </Button>
          )}
          <Button
            type="button"
            variant="secondary"
            size="sm"
            onClick={() => setDenying(true)}
          >
            Deny
          </Button>
        </AskActions>
      ) : (
        <>
          <DenyReasonField value={reason} onChange={setReason} />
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
              onClick={() => {
                setDenying(false);
                setReason("");
              }}
            >
              Cancel
            </Button>
          </AskActions>
        </>
      )}
    </AskSection>
  );
});

function resolvedOutcome(decision: ApprovalDecision, payload: unknown): AskOutcome {
  switch (decision.decision) {
    case "allow":
    case "allow_for_session":
      return "allowed";
    case "deny":
      return "denied";
    case "cancel":
      return "cancelled";
    case "provider_option":
      return hermesPermissionAllowed(payload, decision.option_id) ? "allowed" : "denied";
  }
}

function resolvedLabel(decision: ApprovalDecision): string {
  switch (decision.decision) {
    case "provider_option":
      return `Hermes permission: ${decision.option_id}`;
    case "allow":
      return "Allowed";
    case "allow_for_session":
      return "Allowed for session";
    case "deny":
      return `Denied${decision.message ? `: ${decision.message}` : ""}`;
    case "cancel":
      return "Cancelled";
  }
}

function readToolName(payload: unknown): string | null {
  if (!isRecord(payload)) return null;
  const name = payload["tool_name"];
  return typeof name === "string" ? name : null;
}

function readToolInput(payload: unknown): unknown {
  if (!isRecord(payload)) return null;
  if ("tool_input" in payload) return payload["tool_input"];
  if ("input" in payload) return payload["input"];
  return null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
