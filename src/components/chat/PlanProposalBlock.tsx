import { memo, useState } from "react";

import { Button } from "@/components/ui/button";
import type { PermissionRequestItem } from "@/lib/agent-chat/types";

import { AskActions, AskEyebrow, AskResolvedLine, AskSection, AskTitle } from "./ask";
import { ChatMarkdown } from "./ChatMarkdown";
import { ToolCallBlock } from "./ToolCallBlock";
import { isRecord } from "@/lib/is-record";
import { safeStringify } from "@/lib/agent-chat/tool-fields";

interface Props {
  item: PermissionRequestItem;
  onAccept: () => void | Promise<void>;
  onReject: () => void | Promise<void>;
}

export const PlanProposalBlock = memo(function PlanProposalBlock({
  item,
  onAccept,
  onReject,
}: Props) {
  const [submitted, setSubmitted] = useState(false);

  if (item.resolution.state !== "pending") {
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

function extractPlanText(payload: unknown): string | null {
  if (!isRecord(payload)) {
    return typeof payload === "string" ? (payload as string) : null;
  }
  const plan = payload["plan"];
  return typeof plan === "string" ? plan : null;
}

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
  switch (state) {
    case "responding":
      return "Submitting decision…";
    case "resolved":
      return "Plan handled";
    case "pending":
      return "";
  }
}
