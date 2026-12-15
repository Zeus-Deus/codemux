import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { MobileSheetContent } from "@/components/mobile/mobile-sheet";
import { Sheet, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { Kbd } from "@/components/ui/kbd";
import { StatusSymbol } from "@/components/ui/status-indicator";
import { ChevronLeft, ChevronUp, Pencil } from "lucide-react";
import {
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/components/ui/hover-card";
import {
  Questionnaire,
  QuestionnaireActions,
  QuestionnaireChoice,
  QuestionnaireChoiceDescription,
  QuestionnaireChoices,
  QuestionnaireDescription,
  QuestionnaireError,
  QuestionnaireInput,
  QuestionnaireItem,
  QuestionnaireNext,
  QuestionnairePrevious,
  QuestionnaireProgress,
  QuestionnaireSubmit,
  QuestionnaireTitle,
} from "@/components/ui/questionnaire";
import { cn } from "@/lib/utils";

import { CHAT_COLUMN_INNER, CHAT_COLUMN_OUTER } from "./chat-column";
import { COMPOSER_OVERLAY_CARD } from "./composer-overlay";
import { Eyebrow } from "@/components/ui/eyebrow";

export type QuestionAnswer = string | string[];

/** Text-only provider contracts retain their existing display representation. */
export function questionAnswerText(answer: QuestionAnswer): string {
  return Array.isArray(answer) ? answer.join(", ") : answer;
}

interface Props {
  questions: Question[];
  onSubmit: (answers: QuestionAnswer[]) => void | Promise<void>;
  idPrefix?: string;
  active?: boolean;
  globalShortcuts?: boolean;
  /** Questions in the composer use a separate answer sheet on phones. */
  docked?: boolean;
  initialAnswers?: string[];
  onAnswersChange?: (answers: QuestionAnswer[]) => void;
  /** Dismiss the whole prompt so the user can answer in the chat instead.
   *  Absent: no Skip action is offered. */
  onSkip?: () => void;
}

const OTHER_LABEL = "Other";

/** Questionnaire items are addressed by *name*, and question text is not
 *  unique (the same prompt can legitimately repeat across questions), so
 *  the index is the identity and `q-<i>` is its wire name. */
const ITEM_NAME_PREFIX = "q-";
const itemNameFor = (index: number) => `${ITEM_NAME_PREFIX}${index}`;
function itemIndexFor(name: string): number {
  const parsed = Number.parseInt(name.slice(ITEM_NAME_PREFIX.length), 10);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Composer-attached panel for `request_kind: "user-input"`. The
 * panel lives with the composer (not inline in the transcript) and
 * follows the one-question-per-page interaction pattern (prev/next
 * paging, numbered option shortcuts, an always-visible "Something
 * else" free-text row, keyboard-driven).
 *
 * The interior is the shadcn Questionnaire component; the panel keeps
 * the composer-docked wrapper (chat column rails + rounded card) so the
 * two visually belong together. The panel does NOT alter the composer
 * itself — branch / worktree / model pickers render exactly as before
 * when the panel is mounted above them.
 *
 * Every question renders at once (the primitive hides the inactive ones
 * with `hidden` + `inert`); `qi` is the single source of truth for which
 * one is active and is wired to the primitive through the controlled
 * `item` / `onItemChange` pair.
 */
export function QuestionForm({
  questions,
  onSubmit,
  active: enabled = true,
  globalShortcuts = true,
  docked = false,
  initialAnswers = [],
  onAnswersChange,
  onSkip,
  idPrefix = "aq",
}: Props) {
  /** Root.items drives paging, validation *and* the auto-rendered
   *  shortcut chips: the primitive maps `shortcuts="numbers"` onto each
   *  item's `choices` in order, keyed by choice value. The values must
   *  therefore be the option labels we actually render, or the chips
   *  silently disappear and dev-mode logs a mismatch warning. */
  const rootItems = useMemo(
    () =>
      questions.map((q, i) => ({
        name: itemNameFor(i),
        required: true,
        choices: q.options.map((o) => ({ value: o.label })),
      })),
    [questions],
  );

  const mobile = useMobileLayout();
  const inSheet = mobile && docked;
  const [open, setOpen] = useState(false);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const [qi, setQi] = useState(0);
  const [picks, setPicks] = useState<Record<number, Set<string>>>(() => {
    const init: Record<number, Set<string>> = {};
    questions.forEach((_, i) => {
      init[i] = new Set(
        questions[i].options.some((o) => o.label === initialAnswers[i])
          ? [initialAnswers[i]]
          : [],
      );
    });
    return init;
  });
  const [otherText, setOtherText] = useState<Record<number, string>>(() =>
    Object.fromEntries(
      initialAnswers.map((a, i) => [
        i,
        questions[i]?.options.some((o) => o.label === a) ? "" : a,
      ]),
    ),
  );
  const [submitted, setSubmitted] = useState(false);
  const submittedRef = useRef(false);
  const formRef = useRef<HTMLFormElement | null>(null);

  // ------- Selection + answer helpers ---------------------------------

  const togglePick = useCallback(
    (index: number, label: string, multiSelect: boolean) => {
      setPicks((prev) => {
        const next = { ...prev };
        const cur = new Set(next[index] ?? []);
        if (multiSelect) {
          if (cur.has(label)) cur.delete(label);
          else cur.add(label);
        } else {
          // Single-select. Re-clicking the already-picked radio is a
          // no-op (standard radio behavior).
          if (cur.has(label) && cur.size === 1) return prev;
          cur.clear();
          cur.add(label);
        }
        next[index] = cur;
        return next;
      });
    },
    [],
  );

  const questionAnswered = useCallback(
    (i: number): boolean => {
      const q = questions[i];
      if (!q) return false;
      const p = picks[i];
      const free = q.allowOther ? (otherText[i] ?? "").trim() : "";
      // Typing into "Something else" counts as selecting Other even if
      // the user never explicitly clicked the row — the free-text row is
      // an answer in its own right.
      if (free.length > 0) return true;
      if (!p || p.size === 0) return false;
      // If Other is the only pick but no free text, the question isn't
      // considered answered yet.
      if (p.size === 1 && p.has(OTHER_LABEL)) return false;
      return true;
    },
    [questions, picks, otherText],
  );

  const allAnswered = useMemo(
    () => questions.every((_, i) => questionAnswered(i)),
    [questions, questionAnswered],
  );
  const currentAnswered = questionAnswered(qi);

  const collectAnswers = useCallback((): QuestionAnswer[] => {
    // Preserve question order; duplicate question titles are valid.
    const answers: QuestionAnswer[] = [];
    questions.forEach((q, i) => {
      const p = picks[i] ?? new Set<string>();
      const free = q.allowOther ? (otherText[i] ?? "").trim() : "";
      if (q.multiSelect) {
        const labels = [...p].filter((l) => l !== OTHER_LABEL);
        if (free) labels.push(free);
        answers[i] = labels;
      } else if (free) {
        answers[i] = free;
      } else {
        const [picked] = p;
        answers[i] = picked ?? "";
      }
    });
    return answers;
  }, [questions, picks, otherText]);
  useEffect(() => {
    onAnswersChange?.(collectAnswers());
  }, [collectAnswers, onAnswersChange]);

  // ------- Navigation -------------------------------------------------

  const isLast = qi === questions.length - 1;

  const goNext = useCallback(() => {
    setQi((i) => Math.min(questions.length - 1, i + 1));
  }, [questions.length]);

  const handleSubmit = useCallback(async () => {
    if (submittedRef.current || submitted || !allAnswered) return;
    submittedRef.current = true;
    setSubmitted(true);
    try {
      await onSubmit(collectAnswers());
    } catch {
      submittedRef.current = false;
      setSubmitted(false);
    }
  }, [submitted, allAnswered, collectAnswers, onSubmit]);

  const advanceOrSubmit = useCallback(() => {
    if (!currentAnswered) return;
    if (isLast) {
      void handleSubmit();
    } else {
      goNext();
    }
  }, [currentAnswered, isLast, handleSubmit, goNext]);

  /** The primitive owns submission: both the Submit button (`type=submit`)
   *  and its Cmd/Ctrl+Enter path funnel through the form. We never let the
   *  browser navigate — the payload is assembled from our own state. */
  const handleFormSubmit = useCallback(
    (e: FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      void handleSubmit();
    },
    [handleSubmit],
  );

  const handleItemChange = useCallback((name: string) => {
    setQi(itemIndexFor(name));
  }, []);

  // ------- Keyboard shortcuts (global, scoped to this pane) -----------
  //
  // The primitive already handles digits / arrows / Enter, but only for
  // events that originate *inside* its form. This document-level layer
  // keeps the panel drivable when nothing in particular has focus. It
  // never takes a key from a control (a sidebar button, a tree row, the
  // composer) or from another pane, so Enter there still does what it
  // says (see `ownsGlobalKeystroke`).

  const advanceOrSubmitRef = useRef(advanceOrSubmit);
  advanceOrSubmitRef.current = advanceOrSubmit;
  const togglePickRef = useRef(togglePick);
  togglePickRef.current = togglePick;

  useEffect(() => {
    if (!enabled || !globalShortcuts || questions.length === 0 || (inSheet && !open)) return;

    const handler = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return;
      const form = formRef.current;
      // A foreign modal owns shortcuts even when the key targets the document.
      const modal = document.querySelector('[role="dialog"]:not([aria-hidden="true"]):not([data-state="closed"]), [role="alertdialog"]:not([aria-hidden="true"]):not([data-state="closed"])');
      if (modal && (!form || !modal.contains(form))) return;
      if (!ownsGlobalKeystroke(e.target, form)) return;

      // Digit 1-9 → toggle Nth option on the current question.
      const digit = Number.parseInt(e.key, 10);
      if (!Number.isNaN(digit) && digit >= 1 && digit <= 9) {
        const q = questions[qi];
        if (!q) return;
        if (digit > q.options.length) return;
        const opt = q.options[digit - 1];
        if (!opt) return;
        e.preventDefault();
        togglePickRef.current(qi, opt.label, q.multiSelect);
        return;
      }

      if (e.key === "ArrowLeft") {
        e.preventDefault();
        setQi((i) => Math.max(0, i - 1));
        return;
      }
      if (e.key === "ArrowRight") {
        e.preventDefault();
        setQi((i) => Math.min(questions.length - 1, i + 1));
        return;
      }
      if (e.key === "Enter") {
        e.preventDefault();
        advanceOrSubmitRef.current();
        return;
      }
    };
    document.addEventListener("keydown", handler);
    return () => document.removeEventListener("keydown", handler);
  }, [enabled, globalShortcuts, questions, qi, inSheet, open]);

  useEffect(() => {
    if (inSheet && open && formRef.current) formRef.current.scrollTop = 0;
  }, [inSheet, open, qi]);

  // ------- Render -----------------------------------------------------

  if (!enabled) return null;

  if (questions.length === 0) {
    return (
      <div className={cn(CHAT_COLUMN_OUTER, "pb-2")}>
        <div className={cn(CHAT_COLUMN_INNER, COMPOSER_OVERLAY_CARD)}>
          <div className="rounded-lg bg-background px-4 py-3 text-label text-muted-foreground">
            AskUserQuestion with no questions.
          </div>
        </div>
      </div>
    );
  }

  const active = questions[qi]!;
  const nextDisabled = !currentAnswered;

  // Esc anywhere in the form skips the prompt, unless it would throw away
  // text typed into any question's "Something else". Decided from form
  // state, not the focused element: choice rows are native inputs whose
  // value is the option label, and focus may sit outside the text field.
  const handleSkipKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (inSheet || !onSkip || e.key !== "Escape" || e.defaultPrevented) return;
    if (Object.values(otherText).some((text) => text.trim())) return;
    e.preventDefault();
    onSkip();
  };

  const form = (
    <section
      aria-label="Question from the agent"
      className="rounded-lg bg-background py-3"
      onKeyDown={handleSkipKey}
    >
      <Questionnaire
        ref={formRef}
        items={rootItems}
        item={itemNameFor(qi)}
        onItemChange={handleItemChange}
        onSubmit={handleFormSubmit}
        shortcuts={mobile ? undefined : "numbers"}
        className="gap-3"
      >
        {/* Header row: the optional header on the left, compact
            pagination on the right. Rendered once, from the active
            question — every Item is mounted at all times, so a
            per-item eyebrow would duplicate it. */}
        <div className="-mb-2 flex items-baseline gap-2">
          <Eyebrow className="min-w-0 truncate">
            {active.header || "Input requested"}
          </Eyebrow>
          <QuestionnaireProgress className="ml-auto min-w-0 text-right text-caption font-normal text-subtle-foreground">
            {qi + 1} of {questions.length}
          </QuestionnaireProgress>
        </div>

        {questions.map((q, i) => (
          <QuestionnaireItem
            key={i}
            name={itemNameFor(i)}
            multiple={q.multiSelect}
            required
            className="gap-2"
          >
            <QuestionnaireTitle className="flex gap-2.25 font-sans text-lead font-semibold text-foreground [&:not(:has(~[data-slot=questionnaire-description]))]:mb-0">
              <StatusSymbol status="needs-you" labelled={false} className="mt-1 size-3.75" />
              <span className="min-w-0">{q.question}</span>
            </QuestionnaireTitle>
            {q.multiSelect && (
              <QuestionnaireDescription className="text-label text-subtle-foreground">
                Select one or more.
              </QuestionnaireDescription>
            )}

            <QuestionnaireChoices className="gap-1.5 pt-1">
              {q.options.map((opt, oi) => (
                <OptionChoice
                  key={`${i}-${oi}`}
                  questionIndex={i}
                  optionIndex={oi}
                  label={opt.label}
                  description={opt.description}
                  preview={opt.preview}
                  mobile={mobile}
                  checked={picks[i]?.has(opt.label) ?? false}
                  onToggle={() => togglePick(i, opt.label, q.multiSelect)}
                />
              ))}
            </QuestionnaireChoices>

            {/* Providers may restrict answers to advertised choices.
                When free text is allowed, typing here implicitly answers
                the question without an explicit selection. */}
            {q.allowOther && (
              <OtherRow
                questionIndex={i}
                idPrefix={idPrefix}
                placeholder={
                  q.options.length ? "Something else…" : "Your answer…"
                }
                value={otherText[i] ?? ""}
                onChange={(val) =>
                  setOtherText((prev) => ({ ...prev, [i]: val }))
                }
                onEnter={advanceOrSubmit}
                mobile={mobile}
              />
            )}

            <QuestionnaireError className="text-label" />
          </QuestionnaireItem>
        ))}

        <QuestionnaireActions className="min-h-0 gap-2 pt-1 sm:min-h-0">
          {/* Column 1 of the actions grid holds the back chevron plus
              the keyboard hints; the numbered chips on each row already
              advertise 1-9, so the hint only covers the arrow / Enter
              layer that has no on-screen affordance. */}
          <div className="col-start-1 row-start-1 flex min-w-0 items-center gap-2">
            <QuestionnairePrevious
              aria-label="Previous question"
              size="icon-sm"
              variant="ghost"
              className="min-h-0 text-muted-foreground sm:min-h-0"
            >
              <ChevronLeft className="size-3.5" />
            </QuestionnairePrevious>
            <div
              data-testid="aq-hints"
              className="flex flex-wrap items-center gap-x-3.5 gap-y-1 text-caption text-subtle-foreground"
            >
              <span>
                <Kbd>←</Kbd> <Kbd>→</Kbd> navigate
              </span>
              <span>
                <Kbd>Enter</Kbd> {isLast ? "send" : "next"}
              </span>
              {onSkip && (
                <span>
                  <Kbd>Esc</Kbd> skip
                </span>
              )}
            </div>
          </div>
          {onSkip && (
            <button
              type="button"
              data-testid="aq-skip"
              onClick={onSkip}
              className="col-start-2 row-start-1 h-7 rounded-control px-2 text-body-sm font-medium text-muted-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground"
            >
              {mobile ? "Answer in chat" : "Skip · answer in chat"}
            </button>
          )}
          <QuestionnaireNext
            size="sm"
            disabled={nextDisabled}
            className="min-h-0 sm:min-h-0"
          >
            Next
          </QuestionnaireNext>
          <QuestionnaireSubmit
            size="sm"
            disabled={submitted || nextDisabled}
            className="min-h-0 sm:min-h-0"
          >
            Send
          </QuestionnaireSubmit>
        </QuestionnaireActions>
      </Questionnaire>
    </section>
  );

  // The answers and page live above the sheet, so dismissing it to read
  // the conversation doesn't reset the form or send a Skip response.
  if (inSheet) {
    return (
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger asChild>
          <button type="button" className="mobile-question-trigger">
            <StatusSymbol status="needs-you" labelled={false} />
            <span className="min-w-0 flex-1">
              <span className="block font-semibold">{active.header || "Question from the agent"}</span>
              <span className="line-clamp-2 text-muted-foreground">{active.question}</span>
            </span>
            <ChevronUp size={18} aria-hidden />
          </button>
        </SheetTrigger>
        <MobileSheetContent
          className="mobile-question-sheet"
          aria-describedby={undefined}
          onDismiss={() => setOpen(false)}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            titleRef.current?.focus({ preventScroll: true });
          }}
        >
          <SheetHeader>
            <SheetTitle ref={titleRef} tabIndex={-1}>Answer question</SheetTitle>
          </SheetHeader>
          {form}
        </MobileSheetContent>
      </Sheet>
    );
  }

  return (
    <div className={cn(CHAT_COLUMN_OUTER, "pb-2")}>
      <div className={cn(CHAT_COLUMN_INNER, COMPOSER_OVERLAY_CARD)}>{form}</div>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Subcomponents
// ---------------------------------------------------------------------------

/**
 * An answer row: a boxed choice, 50px tall, with its number key leading. The
 * selected row takes the raised fill and an ink-filled key; the radio or
 * checkbox dot stays only where there is no number key (past nine).
 */
const CHOICE_CLASS = cn(
  "min-h-12.5 items-center gap-3 rounded-md border-transparent bg-transparent px-3 py-1.75 ring-1 ring-inset ring-line-strong hover:bg-sel dark:bg-transparent",
  "data-checked:border-transparent data-checked:bg-popover dark:data-checked:bg-popover",
  "[&>[data-slot=questionnaire-choice-indicator]]:translate-y-0 [&>[data-slot=questionnaire-choice-indicator]]:border-line-strong",
  "data-checked:[&>[data-slot=questionnaire-choice-indicator]]:border-foreground data-checked:[&>[data-slot=questionnaire-choice-indicator]]:bg-foreground data-checked:[&>[data-slot=questionnaire-choice-indicator]]:text-background",
  "[&_[data-slot=questionnaire-choice-indicator-dot]]:bg-background",
  "[&[data-shortcut]>[data-slot=questionnaire-choice-indicator]]:hidden",
  "[&>[data-slot=questionnaire-choice-shortcut]]:order-first [&>[data-slot=questionnaire-choice-shortcut]]:ms-0 [&>[data-slot=questionnaire-choice-shortcut]]:translate-y-0 [&>[data-slot=questionnaire-choice-shortcut]]:rounded-sm [&>[data-slot=questionnaire-choice-shortcut]]:border-0 [&>[data-slot=questionnaire-choice-shortcut]]:bg-line-strong [&>[data-slot=questionnaire-choice-shortcut]]:text-caption [&>[data-slot=questionnaire-choice-shortcut]]:font-normal [&>[data-slot=questionnaire-choice-shortcut]]:text-foreground",
  "data-checked:[&>[data-slot=questionnaire-choice-shortcut]]:bg-foreground data-checked:[&>[data-slot=questionnaire-choice-shortcut]]:text-background",
);

interface OptionChoiceProps {
  mobile: boolean;
  questionIndex: number;
  optionIndex: number;
  label: string;
  description: string;
  /** Optional `option.preview` from the SDK. When non-null the row is
   *  wrapped in a HoverCard so the user can preview the underlying
   *  payload before committing to the choice. */
  preview: string | null;
  checked: boolean;
  onToggle: () => void;
}

/**
 * A selectable option row. The primitive renders a `<label>` wrapping a
 * positioned native radio/checkbox (type comes from the Item's
 * `multiple`), so role semantics, focus-visible rings and the numbered
 * shortcut chip all come for free.
 */
function OptionChoice({
  mobile,
  questionIndex,
  optionIndex,
  label,
  description,
  preview,
  checked,
  onToggle,
}: OptionChoiceProps) {
  const choice = (
    <QuestionnaireChoice
      value={label}
      checked={checked}
      onChange={onToggle}
      data-testid={`aq-option-${questionIndex}-${optionIndex}`}
      className={CHOICE_CLASS}
    >
      <span className="text-body font-semibold leading-snug text-foreground">{label}</span>
      {/* The registry's description slot: besides the muted styling it is
          what the indicator / shortcut chip alignment classes key off
          (`group-has-data-[slot=questionnaire-choice-description]`), so a
          raw span here would misalign both by a fraction of a spacing unit. */}
      {description && (
        <QuestionnaireChoiceDescription className="text-label leading-snug text-subtle-foreground">
          {description}
        </QuestionnaireChoiceDescription>
      )}
    </QuestionnaireChoice>
  );

  if (!preview) return choice;

  if (mobile) {
    return (
      <div>
        {choice}
        <details className="text-body-sm text-muted-foreground">
          <summary className="flex min-h-11 items-center px-3 font-medium">Preview {label}</summary>
          <pre className="whitespace-pre-wrap px-3 pb-2 font-mono">{preview}</pre>
        </details>
      </div>
    );
  }

  return (
    <HoverCard openDelay={300}>
      {/* `asChild` clones the Choice element: the primitive merges the
          extra props (and the ref) straight through onto its `<label>`,
          so the hover target is the whole row. */}
      <HoverCardTrigger asChild>{choice}</HoverCardTrigger>
      <HoverCardContent
        align="start"
        side="right"
        className="w-80"
        data-testid={`aq-option-preview-${questionIndex}-${optionIndex}`}
      >
        <Eyebrow className="mb-1">
          Preview
        </Eyebrow>
        <pre className="whitespace-pre-wrap break-words font-mono text-body-sm leading-5 text-foreground">
          {preview}
        </pre>
      </HoverCardContent>
    </HoverCard>
  );
}

interface OtherRowProps {
  mobile: boolean;
  idPrefix: string;
  placeholder: string;
  questionIndex: number;
  value: string;
  onChange: (next: string) => void;
  onEnter: () => void;
}

/**
 * Always-visible "Something else" row. Pencil affordance on the left,
 * inline text input on the right. No radio — typing auto-answers the
 * question. Enter inside the field advances/submits so the user can
 * answer the whole panel without leaving the keyboard; the explicit
 * handler (rather than the primitive's native Enter path) keeps that
 * working even when a choice is also selected.
 */
function OtherRow({
  mobile,
  questionIndex,
  value,
  onChange,
  onEnter,
  idPrefix,
  placeholder,
}: OtherRowProps) {
  const handleKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
    // The primitive's form-level handler bails on `defaultPrevented`, so
    // this replaces (never duplicates) its Enter behavior. Shift+Enter is
    // swallowed rather than forwarded: it has always been inert in this
    // field, and letting it reach the form would advance/submit.
    e.preventDefault();
    if (e.shiftKey) return;
    if (mobile) e.currentTarget.blur();
    else onEnter();
  };
  return (
    <div className="relative flex w-full items-center">
      <QuestionnaireInput
        id={`${idPrefix}-${questionIndex}-other`}
        data-testid={`aq-other-${questionIndex}`}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={handleKeyDown}
        enterKeyHint={mobile ? "done" : undefined}
        placeholder={placeholder}
        className="h-8.5 min-h-0 rounded-md border-line-strong bg-popover ps-8 text-body sm:min-h-0 md:text-body dark:bg-popover"
      />
      <Pencil
        aria-hidden
        className="pointer-events-none absolute start-2.5 top-1/2 size-3.5 -translate-y-1/2 text-subtle-foreground"
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Anything whose own Enter, arrows or digits mean something. */
const KEYBOARD_CONTROL = [
  "button",
  "a[href]",
  "input",
  "textarea",
  "select",
  '[contenteditable]:not([contenteditable="false"])',
  '[role="button"]',
  '[role="link"]',
  '[role="menuitem"]',
  '[role="treeitem"]',
  '[role="option"]',
  '[role="tab"]',
  '[role="checkbox"]',
  '[role="radio"]',
  '[role="switch"]',
  '[role="gridcell"]',
].join(",");

/**
 * Whether the question form's document-level shortcuts may act on a key
 * aimed at `target`: nothing focused at all, or a passive spot (the
 * transcript, the pane background) inside the same chat pane. Inside the
 * form the primitive's own handling is authoritative, so the two layers
 * never apply one keystroke twice.
 */
export function ownsGlobalKeystroke(
  target: EventTarget | null,
  form: HTMLFormElement | null,
): boolean {
  if (!(target instanceof Element)) return true;
  if (target === document.body || target === document.documentElement) {
    return true;
  }
  if (form?.contains(target)) return false;
  if (target.closest(KEYBOARD_CONTROL)) return false;
  const pane = form?.closest("[data-agent-chat-pane]");
  return pane != null && pane.contains(target);
}

export interface Question {
  header: string;
  question: string;
  multiSelect: boolean;
  allowOther: boolean;
  options: { label: string; description: string; preview: string | null }[];
}
