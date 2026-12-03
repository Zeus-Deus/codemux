import { useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import type { ApprovalDecision } from "@/tauri/events";

import { AskActions, AskSection, AskTitle } from "./ask";
import { ToolCallBlock } from "./ToolCallBlock";

export function isHermesPermission(payload: unknown): boolean {
  return !!payload && typeof payload === "object" && (payload as { _codemuxProvider?: string })._codemuxProvider === "hermes";
}

/** A permission request answered with one of the agent's own options, sent
 *  as its exact id: every Hermes request, and an Antigravity request that
 *  offers no "allow once" (a generic Allow could not be honoured there). */
export function isExactOptionPermission(payload: unknown): boolean {
  return isHermesPermission(payload) ||
    (!!payload && typeof payload === "object" && (payload as { _codemuxExactOptions?: boolean })._codemuxExactOptions === true);
}
export function HermesPermissionOptions({
  payload,
  onDecide,
  title,
  summary,
  fallbackInput = null,
  inputText,
}: {
  payload: unknown;
  onDecide: (decision: ApprovalDecision) => void;
  title?: string;
  /** The transcript's own line for the call ("Ran npm test"). Shown under
   *  the title so a request that names nothing still says what it covers. */
  summary?: ReactNode;
  /** The call's input as the transcript holds it, shown when the request
   *  itself carries none. */
  fallbackInput?: string | null;
  /** Resolved input from the linked card, including details from both messages. */
  inputText?: string | null;
}) {
  const submitted = useRef(false);
  const [disabled, setDisabled] = useState(false);
  const p = payload as { options?: Array<{ optionId: string; name: string; kind: string }>; toolCall?: { title?: string; rawInput?: unknown } };
  const hermes = isHermesPermission(payload);
  // Outside Hermes these options come from an agent whose "always" choice
  // can be saved in its own settings, beyond this chat.
  const lasting = !hermes && (p.options ?? []).some(o => o.kind === "allow_always");
  const preview = inputText === undefined
    ? p.toolCall?.rawInput != null ? JSON.stringify(p.toolCall.rawInput, null, 2) : fallbackInput
    : inputText;
  const choose = (decision: ApprovalDecision) => { if (submitted.current) return; submitted.current = true; setDisabled(true); onDecide(decision); };
  return <AskSection aria-label="Approval request with the agent's own choices">
    <AskTitle>{title ?? p.toolCall?.title ?? (hermes ? "Hermes requests permission" : "Permission requested")}</AskTitle>
    {summary && <p data-testid="permission-tool-summary" className="min-w-0 truncate text-body-sm text-muted-foreground">{summary}</p>}
    {preview && <ToolCallBlock content={null} text={preview} />}
    <AskActions>{(p.options ?? []).filter(o => typeof o.optionId === "string" && typeof o.name === "string").map(o => <Button type="button" variant="outline" size="sm" disabled={disabled} key={o.optionId} onClick={() => choose({ decision: "provider_option", option_id: o.optionId })}>{o.name}</Button>)}<Button type="button" variant="secondary" size="sm" disabled={disabled} onClick={() => choose({ decision: "cancel" })}>Cancel</Button></AskActions>
    {lasting && <p className="text-label text-subtle-foreground text-pretty">The agent offers no one-time approval here. An “always” choice can be saved in the agent’s own settings and apply beyond this chat.</p>}
  </AskSection>;
}

export function hermesPermissionAllowed(payload: unknown, optionId: string): boolean {
  if (!isExactOptionPermission(payload)) return false;
  const p = payload as { options?: Array<{ optionId: string; kind: string }> };
  return (p.options ?? []).some(o => o.optionId === optionId && (o.kind === "allow_once" || o.kind === "allow_always"));
}
