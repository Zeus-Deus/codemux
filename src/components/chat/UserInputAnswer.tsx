import { memo } from "react";

import type { PermissionRequestItem } from "@/lib/agent-chat/types";
import { AskResolvedLine } from "./ask";
import { Eyebrow } from "@/components/ui/eyebrow";
import { USER_INPUT_SKIPPED_MESSAGE } from "./ComposerPendingInputPanel";

export const UserInputAnswer = memo(function UserInputAnswer({
  item,
}: {
  item: PermissionRequestItem;
}) {
  const lines = extractAnswerLines(item);

  if (lines.length === 0) {
    return (
      <AskResolvedLine outcome="cancelled">{unansweredLabel(item)}</AskResolvedLine>
    );
  }

  const showHeaders = lines.length > 1;

  return (
    <div className="flex justify-end">
      <div className="flex max-w-[78%] flex-col items-end gap-1">
        <div className="conversation-text flex flex-col gap-2 rounded-lg bg-soft px-3.5 py-2.5 leading-relaxed text-foreground">
          {lines.map((line, i) => (
            <div key={i} className="flex flex-col gap-0.5">
              {showHeaders && line.header ? (
                <Eyebrow>
                  {line.header}
                </Eyebrow>
              ) : null}
              <div className="select-text whitespace-pre-wrap break-words">
                {line.value}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
});

function unansweredLabel(item: PermissionRequestItem): string {
  if (item.resolution.state !== "resolved") return "Answered";
  const { decision } = item.resolution;
  if (decision.decision === "deny") {
    return decision.message === USER_INPUT_SKIPPED_MESSAGE
      ? "Skipped"
      : "Not answered";
  }
  if (decision.decision === "cancel") return "Not answered";
  return "Answered";
}

interface AnswerLine {
  header: string | null;
  value: string;
}

function extractAnswerLines(item: PermissionRequestItem): AnswerLine[] {
  if (item.resolution.state !== "resolved") return [];
  const { decision } = item.resolution;
  if (decision.decision !== "allow") return [];

  const answers = readAnswers(decision.updated_input);
  if (!answers) return [];

  const headerByQuestion = buildHeaderMap(item.payload);

  return Object.entries(answers)
    .filter(
      ([, value]) => typeof value === "string" && value.trim().length > 0,
    )
    .map(([question, value]) => ({
      header: headerByQuestion.get(question) ?? null,
      value: value as string,
    }));
}

function readAnswers(input: unknown): Record<string, unknown> | null {
  if (!isRecord(input)) return null;
  const answers = input["answers"];
  if (!isRecord(answers)) return null;
  return answers;
}

function buildHeaderMap(payload: unknown): Map<string, string> {
  const map = new Map<string, string>();
  if (!isRecord(payload)) return map;
  const questions = payload["questions"];
  if (!Array.isArray(questions)) return map;
  for (const q of questions) {
    if (!isRecord(q)) continue;
    const question = q["question"];
    const header = q["header"];
    if (typeof question === "string" && typeof header === "string") {
      map.set(question, header);
    }
  }
  return map;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
