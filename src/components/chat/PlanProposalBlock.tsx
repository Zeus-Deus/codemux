import { memo, useState } from "react";

import { Button } from "@/components/ui/button";
import type { PermissionRequestItem } from "@/lib/agent-chat/types";

import { AskActions, AskEyebrow, AskResolvedLine, AskSection, AskTitle } from "./ask";
import { ChatMarkdown } from "./ChatMarkdown";
import { ToolCallBlock } from "./ToolCallBlock";

interface Props {
  /** Must be `request_kind === "plan"`. The payload is the
   *  `ExitPlanModeInput` the model emitted — a markdown `plan`
   *  string with optional `allowedPrompts`. */
  item: PermissionRequestItem;
  /** Accept & execute: flip permission mode to `default` live and
   *  send a synthetic "Proceed with the plan." turn. */
  onAccept: () => void | Promise<void>;
  /** Reject: parent sends a generic "Please revise the plan." turn. */
  onReject: () => void | Promise<void>;
}

/**
 * Specialized renderer for `request_kind: "plan"`. The generic
 * PermissionRequestBlock falls back to a JSON dump, which loses all
 * structure on a markdown plan. This component renders:
 *
 *   • a "Plan proposed" title carrying the needs-you symbol, like every
 *     other ask
 *   • the plan body via `ChatMarkdown` (headings, bullets, code
 *     blocks styled to match assistant prose)
 *   • an optional `allowedPrompts` summary line when the model
 *     declared the Bash prompts it needs
 *   • Accept / Reject buttons — both fire their handler immediately,
 *     matching Cursor / VS Code plan UIs (no follow-up feedback popup)
 *
 * Defensive fallback: if `payload.plan` is not a string (unexpected
 * SDK shape), the block renders the raw payload via ToolCallBlock so
 * nothing is silently dropped.
 */
export const PlanProposalBlock = memo(function PlanProposalBlock({
  item,
  onAccept,
  onReject,
}: Props) {
  const [submitted, setSubmitted] = useState(false);

  if (item.resolution.state !== "pending") {
    // Collapse to a terminal one-liner once resolution has landed,
    // matching PermissionRequestBlock's resolved/responding behavior
    // so the transcript doesn't keep showing interactive controls
    // after the user has acted.
    const state = item.resolution.state;
    return (
      <AskResolvedLine
        outcome={state === "failed" ? "info" : state === "responding" ? "pending" : "done"}
      >
        {item.resolution.state === "failed"
          ? item.resolution.message
          : resolvedLabel(item.resolution.state)}
      </AskResolvedLine>
    );
  }

  const planText = extractPlanText(item.payload);
  const { headline, body: plan } =
    planText === null ? { headline: null, body: null } : splitPlanHeadline(planText);
  const allowedPrompts = extractAllowedPrompts(item.payload);

  const submitAccept = async () => {
    if (submitted) return;
    setSubmitted(true);
    try {
      await onAccept();
    } catch {
      // Let the parent surface the error via toast; re-enable the
      // buttons so the user can retry.
      setSubmitted(false);
    }
  };
  const submitReject = async () => {
    if (submitted) return;
    setSubmitted(true);
    try {
      await onReject();
    } catch {
      setSubmitted(false);
    }
  };

  return (
    // `overflow-hidden` clips any stray protrusion (wide code, long
    // unbreakable tokens, list-marker overflow). Internal scroll surfaces
    // (`pre`, `table`) keep their own `overflow-x-auto`.
    <AskSection aria-label="Plan from the agent" className="overflow-hidden">
      {headline ? (
        <div className="flex min-w-0 flex-col gap-1">
          <AskEyebrow>Plan proposed</AskEyebrow>
          <AskTitle>{headline}</AskTitle>
        </div>
      ) : (
        <AskTitle>Plan proposed</AskTitle>
      )}

      {planText === null ? (
        // Unexpected SDK shape — show whatever we got rather than
        // swallow it.
        <ToolCallBlock content={null} text={safeStringify(item.payload)} />
      ) : plan ? (
        <div className="conversation-text break-words leading-relaxed text-foreground">
          <ChatMarkdown>{plan}</ChatMarkdown>
        </div>
      ) : null}

      {allowedPrompts.length > 0 && (
        <div className="flex flex-col gap-0.5 text-label text-subtle-foreground">
          <span>Will run:</span>
          {allowedPrompts.map((p, i) => (
            <span key={i} className="font-mono text-muted-foreground">
              {p.tool}: &ldquo;{p.prompt}&rdquo;
            </span>
          ))}
        </div>
      )}

      <AskActions>
        <Button
          type="button"
          size="sm"
          onClick={submitAccept}
          disabled={submitted}
        >
          Accept &amp; execute
        </Button>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={submitReject}
          disabled={submitted}
        >
          Reject
        </Button>
      </AskActions>
    </AskSection>
  );
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function extractPlanText(payload: unknown): string | null {
  if (!isRecord(payload)) {
    return typeof payload === "string" ? (payload as string) : null;
  }
  const plan = payload["plan"];
  return typeof plan === "string" ? plan : null;
}

/**
 * A plan that opens with a heading names itself: that heading becomes the
 * ask's title and the rest is the body. Inline markers are dropped from the
 * title because it renders as plain text.
 */
function splitPlanHeadline(plan: string): { headline: string | null; body: string } {
  const match = /^\s*#{1,6}[ \t]+([^\n]+?)[ \t#]*(?:\n|$)/.exec(plan);
  const headline = match?.[1].replace(/[`*_]/g, "").trim();
  if (!match || !headline) return { headline: null, body: plan };
  return { headline, body: plan.slice(match[0].length).trim() };
}

interface AllowedPrompt {
  tool: string;
  prompt: string;
}

function extractAllowedPrompts(payload: unknown): AllowedPrompt[] {
  if (!isRecord(payload)) return [];
  const raw = payload["allowedPrompts"];
  if (!Array.isArray(raw)) return [];
  const out: AllowedPrompt[] = [];
  for (const entry of raw) {
    if (!isRecord(entry)) continue;
    const tool = entry["tool"];
    const prompt = entry["prompt"];
    if (typeof tool === "string" && typeof prompt === "string") {
      out.push({ tool, prompt });
    }
  }
  return out;
}

function resolvedLabel(
  state: "pending" | "responding" | "resolved",
): string {
  // `pending` is handled above; this only fires for terminal states.
  switch (state) {
    case "responding":
      return "Submitting decision…";
    case "resolved":
      return "Plan handled";
    case "pending":
      return "";
  }
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function safeStringify(v: unknown): string {
  try {
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}
