import { useMemo, type Ref } from "react";
import type { PermissionRequestItem } from "@/lib/agent-chat/types";
import { useEaseInOnce } from "@/hooks/use-ease-in-once";
import { QuestionForm, type Question, type QuestionAnswer } from "./QuestionForm";

export interface AskUserQuestionOutput {
  questions: unknown;
  answers: Record<string, QuestionAnswer>;
}

/** What the agent is told when the user skips its question. */
export const USER_INPUT_SKIPPED_MESSAGE =
  "The user skipped this question and will answer in the chat instead. Stop and wait for their message.";

/** Preserve structured selections until the provider's reply boundary. */
export function ComposerPendingInputPanel({
  item,
  panelRef,
  onSubmit,
  onSkip,
}: {
  item: PermissionRequestItem;
  panelRef?: Ref<HTMLDivElement>;
  onSubmit: (output: AskUserQuestionOutput) => void | Promise<void>;
  onSkip?: () => void;
}) {
  const questions = useMemo(
    () => extractQuestions(item.payload),
    [item.payload],
  );
  // The panel remounts on tab and session switches; a request seen before
  // renders in place instead of easing in again.
  const ease = useEaseInOnce(item.id);
  // A resolved request renders nothing; the transcript marker owns it.
  if (item.resolution.state !== "pending") return null;
  // Eases up into place so the composer moving to make room reads as the
  // agent asking something, not a layout jump.
  return (
    <div
      data-testid="pending-input-panel"
      ref={panelRef}
      tabIndex={panelRef ? -1 : undefined}
      className={
        ease
          ? "animate-in fade-in-0 slide-in-from-bottom-2 duration-150 ease-out"
          : undefined
      }
    >
      <QuestionForm
        questions={questions}
        active={item.resolution.state === "pending"}
        onSkip={onSkip}
        onSubmit={(answers) =>
          onSubmit({
            questions: isRecord(item.payload)
              ? (item.payload.questions ?? [])
              : [],
            answers: Object.fromEntries(
              questions.map((q, i) => [q.question, answers[i]]),
            ),
          })
        }
      />
    </div>
  );
}

export function extractQuestions(payload: unknown): Question[] {
  if (!isRecord(payload)) return [];
  const raw = payload["questions"];
  if (!Array.isArray(raw)) return [];
  const out: Question[] = [];
  for (const q of raw) {
    if (!isRecord(q)) continue;
    const question =
      typeof q["question"] === "string" ? (q["question"] as string) : "";
    if (!question) continue;
    const header = typeof q["header"] === "string" ? (q["header"] as string) : "";
    const multiSelect = q["multiSelect"] === true;
    const allowOther = q["allowOther"] !== false;
    const optsRaw = q["options"];
    const options: Question["options"] = [];
    if (Array.isArray(optsRaw)) {
      for (const o of optsRaw) {
        if (!isRecord(o)) continue;
        const label =
          typeof o["label"] === "string" ? (o["label"] as string) : "";
        if (!label) continue;
        const description =
          typeof o["description"] === "string"
            ? (o["description"] as string)
            : "";
        const preview =
          typeof o["preview"] === "string" && (o["preview"] as string).length > 0
            ? (o["preview"] as string)
            : null;
        options.push({ label, description, preview });
      }
    }
    out.push({ header, question, multiSelect, allowOther, options });
  }
  return out;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
