import { InlineButton } from "@/components/ui/button";
import {
  Bot,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  EllipsisVertical,
  Hourglass,
  ListTodo,
  MessageCircleQuestion,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";

import { ProviderLogoStack } from "@/components/ui/provider-logo-stack";
import { StatusSymbol } from "@/components/ui/status-indicator";
import { AnimatedHeight } from "@/components/ui/animated-height";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  formatClockTime,
  formatGoalAge,
  type ThreadGoal,
} from "@/lib/agent-chat/goal";
import type { TaskChipSummary } from "@/lib/agent-chat/task-summary";
import { cn } from "@/lib/utils";
import type { AgentChatProviderKind } from "@/tauri/types";

import { COMPOSER_STRIP_SURFACE } from "./composer-surface";
import { TickingText } from "./TickingText";
import { Eyebrow } from "@/components/ui/eyebrow";

/** Which occupant leads the collapsed strip. Lower wins. Delegations sit
 *  just ahead of running subagents: both are background work, and a
 *  delegation is the one the parent will continue from. */
export const STRIP_PRIORITY = {
  approval: 0,
  error: 1,
  usage: 2,
  childInput: 2.5,
  monitoring: 3,
  delegation: 4,
  running: 5,
  finished: 6,
  queued: 7,
} as const;

export type StripOccupantKind = keyof typeof STRIP_PRIORITY;

/** The only coloured thing in a row. The surface itself stays neutral. */
export type StripMark =
  | { kind: "running" }
  /** Who is doing the work: one provider mark, or up to two overlapping. */
  | { kind: "providers"; providers: AgentChatProviderKind[] }
  | { kind: "monitoring" }
  | { kind: "waiting" }
  | { kind: "input" }
  | { kind: "finished" }
  | { kind: "queued" }
  | { kind: "error" }
  | { kind: "usage" };

export interface StripAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
  /** `solid` is the row's one decision (the goal-style Resume); `quiet` is
   *  a text-only secondary. Default: the standard filled chip. */
  tone?: "solid" | "quiet";
  testId?: string;
  /** Accessible name when the visible label alone is ambiguous ("Retry"). */
  ariaLabel?: string;
}

/** One row. Slots are fixed so every occupant lines up on the same grid:
 *  20px mark | 12px semibold label | mono 11px detail (truncates) |
 *  optional mono 11px elapsed | one 26px action chip. */
export interface StripRow {
  id: string;
  mark: StripMark;
  label: string;
  labelLink?: {label: string; onClick: () => void};
  detailLinks?: Array<{label: string; onClick: () => void}>;
  detail?: string | null;
  /** Explanation that must stay readable instead of truncating with detail. */
  note?: string | null;
  /** A detail that is a pure function of the clock (a countdown), repainted
   *  on its own interval without re-rendering the strip. */
  liveDetail?: {
    compute: (now: number) => string;
    intervalMs: number;
    testId?: string;
  } | null;
  /** Static trailing meta in the elapsed slot, e.g. `at 23:41`. */
  meta?: string | null;
  elapsed?: (now: number) => string;
  /** Sits before `action` (e.g. a quiet Cancel beside Try now). */
  secondaryAction?: StripAction | null;
  action?: StripAction | null;
  /** False for a row that only heads the items below it (delegation's
   *  "Stop all"), so the `+n` counts never include it. */
  countsAsItem?: boolean;
  /** Announce the row to assistive tech when it appears (`role="status"`). */
  announce?: boolean;
}

export interface StripOccupant {
  kind: StripOccupantKind;
  /** The single row shown while the strip is collapsed and this occupant
   *  leads it (e.g. "3 subagents running"). */
  summary: StripRow;
  /** One row per pending item, shown while the strip is open (running
   *  subagents flatten to one row each). */
  rows: StripRow[];
  /** Live work. The row's own spinner carries it; kept so occupants can
   *  say so without the strip guessing from the mark. */
  live?: boolean;
}

/**
 * The thread's standing `/goal`. Every action is text: Resume and Clear
 * send a phrase through the normal send path, Copy and Jump never send.
 */
export interface StripGoal {
  goal: ThreadGoal;
  /** The literal text Resume sends, shown in the `sends` box. */
  resumePhrase: string;
  onResume: () => void;
  /** Put `resumePhrase` in the composer instead of sending it. */
  onEditResume: () => void;
  onClear: () => void;
  onCopy: () => void;
  /** Scroll to the turn that set the goal. `null` once that turn has left
   *  the loaded transcript. */
  onJump?: (() => void) | null;
  /** Interrupted only: where the run stopped, read off the transcript. */
  stopped?: {
    at: number | null;
    /** Opening words of the last reply, for `stopped after "…"`. */
    after: string | null;
    onJump: (() => void) | null;
  } | null;
}

/** One strip row's resting height. Exported so the occupant row, the goal
 *  row and the tests all read the same value from one place. */
export const STRIP_ROW_HEIGHT = "h-7.5";

/** Rows are 30px; four fit before the list scrolls (4 × 30 + 3 × 2). */
const OPEN_MAX_HEIGHT = "max-h-31.5";

const STRIP_FOCUS = "outline-none focus-visible:ring-2 focus-visible:ring-ring/60";
/** The standard row action: a 24px button that reads as one (a 1px ring). */
const STRIP_CHIP = cn(
  "inline-flex h-6 shrink-0 items-center justify-center gap-1 rounded-control px-2 text-label font-medium text-foreground ring-1 ring-inset ring-line-strong transition-[background-color] duration-100 hover:bg-sel",
  STRIP_FOCUS,
);
/** Quiet text action (Copy, Clear beside Resume). */
const GOAL_CHIP = cn(
  "inline-flex h-6 shrink-0 items-center justify-center gap-1 rounded-control px-2 text-label font-medium text-muted-foreground transition-[color,background-color] duration-100 hover:bg-sel hover:text-foreground",
  STRIP_FOCUS,
);
/** Clear when it is the strongest action in the row. */
const GOAL_CHIP_OUTLINE = STRIP_CHIP;
/** Hide and the `+n` toggle: quiet text with a trailing chevron. */
const GOAL_CHIP_FILLED = cn(GOAL_CHIP, "tabular-nums");
/** The resting chevron and the overflow trigger: icon only. */
const GOAL_ICON_BUTTON = cn(
  "inline-flex size-6 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-[color,background-color] duration-100 hover:bg-sel hover:text-foreground",
  STRIP_FOCUS,
);
/** Resume is the one ink-filled control in the strip: only an interrupted
 *  goal or a lifted usage limit asks for that decision. */
const GOAL_RESUME = cn(
  "inline-flex h-6 shrink-0 items-center justify-center rounded-control bg-foreground px-2.5 text-label font-semibold text-background transition-[background-color] duration-100 hover:bg-foreground/90",
  STRIP_FOCUS,
);
const GOAL_META =
  "shrink-0 whitespace-nowrap text-caption tabular-nums text-subtle-foreground";
const GOAL_LINK = cn(
  "inline-flex shrink-0 items-center gap-1 rounded-sm transition-colors duration-100 hover:text-foreground",
  STRIP_FOCUS,
);
const GOAL_MENU_ITEM = "h-7.5 rounded-sm px-2 py-0 text-body-sm";

/**
 * The one strip docked above the composer box: quiet rows on the panel,
 * each a symbol, a plain label and one fact, lined up with the box's own
 * text. Nothing boxes it in.
 *
 * Occupants compete for one slot. Collapsed, the strip is exactly one row:
 * the highest-priority occupant, plus a "+n" chip counting everything
 * else. Opening it lists every pending item in place — the transcript
 * gives way, nothing floats. Only the user opens or closes it (the chip or
 * Escape); arrivals and completions never touch that state, and the list
 * emptying is the one automatic close.
 *
 * A goal outranks every occupant: it always holds the visible row and the
 * rest count into its `+n`. Opening a goal-led strip drills into the goal
 * rather than listing occupants; the drill-in names what else is pending,
 * and that line opens the occupant list beneath it.
 */
export function ComposerStrip({
  occupants,
  goal = null,
  queue = null,
  tasks = null,
}: {
  occupants: ReadonlyArray<StripOccupant | null | undefined | false>;
  goal?: StripGoal | null;
  /** The follow-up queue's own section, drawn first in the same shell. It
   *  never competes for the occupant slot: queued turns stay listed while
   *  anything else is going on. */
  queue?: React.ReactNode;
  /** The provider's plan. Like the queue it has its own row, drawn above
   *  everything else, so it never folds into another occupant's `+n`. */
  tasks?: StripTasks | null;
}) {
  const all = occupants
    .filter((o): o is StripOccupant => !!o && o.rows.length > 0)
    .sort((a, b) => STRIP_PRIORITY[a.kind] - STRIP_PRIORITY[b.kind]);
  // A pending approval or a usage-limit stop is a decision, not background
  // activity, so a goal never folds it into `+n`: it takes its own row
  // above the goal.
  const isDecision = (o: StripOccupant) =>
    o.kind === "approval" || o.kind === "usage";
  const pinned = goal ? all.filter(isDecision) : [];
  const present = goal ? all.filter((o) => !isDecision(o)) : all;
  const rows = present.flatMap((occupant) =>
    occupant.rows.map((row) => ({ row, kind: occupant.kind })),
  );
  const total = rows.filter(({ row }) => row.countsAsItem !== false).length;
  const hasGoal = goal !== null;

  const listId = useId();
  const [open, setOpen] = useState(false);
  const [goalOpen, setGoalOpen] = useState(false);

  useEffect(() => {
    if (total === 0) setOpen(false);
  }, [total]);

  useEffect(() => {
    if (!hasGoal) setGoalOpen(false);
  }, [hasGoal]);

  const anyOpen = open || goalOpen;
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!anyOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      // Anything that already consumed Escape (a composer popup closing)
      // keeps it.
      if (e.key !== "Escape" || e.defaultPrevented) return;
      // Under a utility page the workspace is `inert`; the page owns
      // Escape, and claiming it here would leave the page open.
      if (rootRef.current?.closest("[inert]")) return;
      e.preventDefault();
      setOpen(false);
      setGoalOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [anyOpen]);

  if (total === 0 && !goal && !queue && !tasks) return null;
  const pinnedRows = pinned.flatMap((occupant) =>
    occupant.rows.map((row) => ({ row, kind: occupant.kind })),
  );

  const lead = present[0];

  const rest = total - 1;
  const toggle =
    !goal && (open || rest > 0) ? (
      <button
        type="button"
        data-testid="composer-strip-toggle"
        aria-expanded={open}
        aria-controls={listId}
        aria-label={open ? "Collapse pending activity" : `Show ${rest} more`}
        title={open ? "Collapse" : `Show ${rest} more`}
        onClick={() => setOpen((cur) => !cur)}
        className={cn(GOAL_CHIP, "min-w-6 px-1.5 tabular-nums")}
      >
        {open ? (
          <ChevronDown className="size-3" aria-hidden />
        ) : (
          `+${rest}`
        )}
      </button>
    ) : null;

  return (
    <div
      ref={rootRef}
      data-testid="composer-strip"
      data-open={open || undefined}
      data-lead={goal ? "goal" : (lead?.kind ?? "queue")}
      // Fades in when something first docks here. Opacity only, so the
      // transcript never reflows for it.
      className="relative z-0 w-full px-1.5 pb-1.5 animate-in fade-in-0 duration-250 ease-drawer"
    >
      <div
        data-testid="composer-strip-shell"
        className={cn("relative flex flex-col gap-0.5", COMPOSER_STRIP_SURFACE)}
      >
        {tasks && <TasksRowView tasks={tasks} />}
        {queue}
        {!goal && total === 0 ? null : goal ? (
          <ul aria-label="Pending activity" className="relative flex flex-col">
            {pinnedRows.map(({ row, kind }) => (
              <StripRowView key={row.id} row={row} kind={kind} trailing={null} />
            ))}
            <GoalRowView
              strip={goal}
              open={goalOpen}
              onToggle={() => {
                setGoalOpen((cur) => !cur);
                setOpen(false);
              }}
              others={total}
              summary={occupantSummary(present)}
              listOpen={open}
              listId={listId}
              onToggleList={() => setOpen((cur) => !cur)}
            />
            {goalOpen && open && (
              <li>
                <ul
                  id={listId}
                  aria-label="Other activity"
                  className={cn(
                    "flex flex-col gap-0.5 overflow-y-auto thin-scrollbar [scrollbar-gutter:stable]",
                    OPEN_MAX_HEIGHT,
                  )}
                >
                  {rows.map(({ row, kind }) => (
                    <StripRowView
                      key={row.id}
                      row={row}
                      kind={kind}
                      trailing={null}
                    />
                  ))}
                </ul>
              </li>
            )}
          </ul>
        ) : (
          <AnimatedHeight>
            <ul
              id={listId}
              aria-label="Pending activity"
              className={cn(
                "relative flex flex-col gap-0.5",
                open &&
                  `${OPEN_MAX_HEIGHT} overflow-y-auto thin-scrollbar`,
              )}
            >
              {(open ? rows : [{ row: lead.summary, kind: lead.kind }]).map(
                ({ row, kind }, index) => (
                  <StripRowView
                    key={row.id}
                    row={row}
                    kind={kind}
                    trailing={index === 0 ? toggle : null}
                  />
                ),
              )}
            </ul>
          </AnimatedHeight>
        )}
      </div>
    </div>
  );
}

export interface StripTasks {
  summary: TaskChipSummary;
  /** Whether the Tasks panel the row opens is showing. */
  open: boolean;
  onToggle: () => void;
}

/** Past this many steps the progress bar fills continuously instead of
 *  drawing one segment per step. */
const MAX_TASK_SEGMENTS = 8;

/**
 * The plan's row: the step it is on, `done/total`, and a progress bar.
 * The whole row opens the Tasks panel, which lists every step.
 */
function TasksRowView({ tasks }: { tasks: StripTasks }) {
  const { completed, total, running, current } = tasks.summary;
  const done = completed === total;
  return (
    <button
      type="button"
      data-testid="composer-strip-tasks"
      aria-pressed={tasks.open}
      aria-label={`Tasks: ${completed} of ${total} complete. ${current}`}
      title={tasks.open ? "Hide tasks" : "Show tasks"}
      onClick={tasks.onToggle}
      className={cn(
        "relative flex w-full shrink-0 items-center gap-2.5 rounded-sm px-1.5 text-left outline-none transition-[background-color] duration-100 hover:bg-sel aria-pressed:bg-sel focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/60",
        STRIP_ROW_HEIGHT,
      )}
    >
      <span className="flex size-4 shrink-0 items-center justify-center">
        {running ? (
          <StatusSymbol status="working" labelled={false} />
        ) : done ? (
          <StatusSymbol status="done" labelled={false} />
        ) : (
          <ListTodo className="size-3.5 text-muted-foreground" aria-hidden />
        )}
      </span>
      <span className="shrink-0 text-body-sm font-medium text-foreground">
        Tasks
      </span>
      <span className="min-w-0 flex-1 truncate text-label text-muted-foreground">
        {current}
      </span>
      <span className="shrink-0 text-caption tabular-nums text-subtle-foreground">
        {completed}/{total}
      </span>
      <TaskProgress completed={completed} total={total} />
    </button>
  );
}

function TaskProgress({ completed, total }: { completed: number; total: number }) {
  const fill = completed === total ? "bg-ok" : "bg-muted-foreground";
  if (total > MAX_TASK_SEGMENTS) {
    return (
      <span className="h-1 w-12 shrink-0 overflow-hidden rounded-full bg-line-strong" aria-hidden>
        <span
          className={cn("block h-full rounded-full", fill)}
          style={{ width: `${(completed / total) * 100}%` }}
        />
      </span>
    );
  }
  return (
    <span className="flex shrink-0 items-center gap-0.5" aria-hidden>
      {Array.from({ length: total }, (_, i) => (
        <span
          key={i}
          className={cn("h-1 w-2 rounded-full", i < completed ? fill : "bg-line-strong")}
        />
      ))}
    </span>
  );
}

/** "2 subagents running · 1 message queued", in strip priority order. */
function occupantSummary(present: StripOccupant[]): string | null {
  const parts = present.map((o) => {
    const n = o.rows.filter((row) => row.countsAsItem !== false).length;
    switch (o.kind) {
      case "delegation":
        return `${n} delegated task${n === 1 ? "" : "s"} running`;
      case "running":
        return `${n} subagent${n === 1 ? "" : "s"} running`;
      case "queued":
        return `${n} message${n === 1 ? "" : "s"} queued`;
      case "finished":
        return "subagents finished";
      case "monitoring":
        return "monitoring";
      case "error":
        return o.summary.label.toLowerCase();
      case "usage":
        return "usage limit";
      case "approval":
        return `${n} approval${n === 1 ? "" : "s"} needed`;
    }
  });
  return parts.length > 0 ? parts.join(" · ") : null;
}

function StripRowView({
  row,
  kind,
  trailing,
}: {
  row: StripRow;
  kind: StripOccupantKind;
  trailing: React.ReactNode;
}) {
  return (
    <li
      data-testid="composer-strip-row"
      data-kind={kind}
      data-row-id={row.id}
      className="shrink-0"
    >
      <div
        role={row.announce ? "status" : undefined}
        className={cn(
          "flex shrink-0 items-center gap-2.5 px-1.5",
          STRIP_ROW_HEIGHT,
        )}
      >
        <span className="flex size-4 shrink-0 items-center justify-center">
          <StripMarkView mark={row.mark} />
        </span>
        <span className="max-w-[40%] shrink-0 truncate whitespace-nowrap text-body-sm font-medium text-foreground">
          {row.label}{row.labelLink && <> <InlineButton aria-label={`Open subagent ${row.labelLink.label}`} onClick={row.labelLink.onClick}>{row.labelLink.label}</InlineButton></>}
        </span>
        {row.liveDetail ? (
          <TickingText
            testId={row.liveDetail.testId}
            className="min-w-0 flex-1 truncate text-label text-subtle-foreground tabular-nums"
            compute={row.liveDetail.compute}
            intervalMs={row.liveDetail.intervalMs}
          />
        ) : (
          <span
            className="min-w-0 flex-1 truncate text-label text-subtle-foreground"
            title={row.detail ?? undefined}
          >
            {row.detailLinks ? row.detailLinks.map((link, i) => <span key={i}>{i > 0 && ", "}<InlineButton aria-label={`Open subagent ${link.label}`} onClick={link.onClick}>{link.label}</InlineButton></span>) : row.detail}
          </span>
        )}
        {row.meta && (
          <span className="shrink-0 whitespace-nowrap text-caption text-subtle-foreground tabular-nums">
            {row.meta}
          </span>
        )}
        {row.elapsed && (
          <TickingText
            className="shrink-0 whitespace-nowrap text-caption text-subtle-foreground tabular-nums"
            compute={row.elapsed}
          />
        )}
        {row.secondaryAction && (
          <StripActionButton action={row.secondaryAction} />
        )}
        {row.action && <StripActionButton action={row.action} />}
        {trailing}
      </div>
      {row.note && (
        <p
          data-testid="composer-strip-usage-explanation"
          className="pb-2 pl-8 pr-3 text-label leading-relaxed text-muted-foreground"
        >
          {row.note}
        </p>
      )}
    </li>
  );
}

function StripActionButton({ action }: { action: StripAction }) {
  return (
    <button
      type="button"
      data-testid={action.testId ?? "composer-strip-action"}
      disabled={action.disabled}
      title={action.title}
      aria-label={action.ariaLabel}
      onClick={action.onClick}
      className={cn(
        action.tone === "solid"
          ? GOAL_RESUME
          : action.tone === "quiet"
            ? GOAL_CHIP
            : STRIP_CHIP,
        "disabled:pointer-events-none disabled:text-subtle-foreground",
      )}
    >
      {action.label}
    </button>
  );
}

/**
 * The goal row. Collapsed it is one strip row, so a goal appearing never
 * changes the strip's height. Green marks that a goal is standing, never
 * how it is going: Codemux can't see the provider's loop, so the row shows
 * only what the user set and when.
 */
function GoalRowView({
  strip,
  open,
  onToggle,
  others,
  summary,
  listOpen,
  listId,
  onToggleList,
}: {
  strip: StripGoal;
  open: boolean;
  onToggle: () => void;
  /** Occupant rows counted into `+n`. */
  others: number;
  summary: string | null;
  listOpen: boolean;
  listId: string;
  onToggleList: () => void;
}) {
  const { goal } = strip;
  const interrupted = goal.status === "interrupted";
  const detailsId = useId();
  const setAt = goal.setAt;
  const stopped = interrupted ? (strip.stopped ?? null) : null;
  const stoppedAt = stopped?.at ?? null;

  const jump = interrupted && stopped?.onJump
    ? { label: "Jump to last activity", onClick: stopped.onJump }
    : strip.onJump
      ? { label: "Jump to message", onClick: strip.onJump }
      : null;
  const note = interrupted
    ? stopped?.after
      ? `stopped after "${stopped.after}"`
      : "stopped before the run finished"
    : null;

  return (
    <li
      data-testid="composer-strip-goal"
      data-kind="goal"
      data-status={goal.status}
      data-open={open || undefined}
      className="flex shrink-0 flex-col"
    >
      <div className={cn("flex items-center gap-2 px-1.5", STRIP_ROW_HEIGHT)}>
        <span className="flex size-4 shrink-0 items-center justify-center">
          {interrupted ? (
            <GoalPauseGlyph className="text-needs-you" />
          ) : (
            <GoalTargetGlyph className="text-ok" />
          )}
        </span>
        <button
          type="button"
          data-testid="composer-strip-goal-toggle"
          aria-expanded={open}
          aria-controls={open ? detailsId : undefined}
          onClick={onToggle}
          className={cn(
            "flex min-w-0 flex-1 items-center gap-2.5 self-stretch rounded-sm text-left",
            STRIP_FOCUS,
          )}
        >
          <span
            className={cn(
              "shrink-0 whitespace-nowrap text-body-sm",
              interrupted ? "font-semibold text-needs-you" : "font-medium text-foreground",
            )}
          >
            {interrupted ? "Goal interrupted" : "Goal"}
          </span>
          {!open ? (
            <span
              className="min-w-0 flex-1 truncate text-label text-subtle-foreground"
              title={goal.text}
            >
              {goal.text}
            </span>
          ) : interrupted ? (
            stoppedAt !== null && (
              <TickingText
                testId="composer-strip-goal-meta"
                className={GOAL_META}
                compute={(now) =>
                  `stopped ${formatClockTime(stoppedAt)} · idle ${formatGoalAge(now - stoppedAt)}`
                }
                intervalMs={15_000}
              />
            )
          ) : (
            <TickingText
              testId="composer-strip-goal-meta"
              className={GOAL_META}
              compute={(now) =>
                `set ${formatClockTime(setAt)} · ${formatGoalAge(now - setAt)} ago`
              }
              intervalMs={15_000}
            />
          )}
        </button>
        {open ? (
          <>
            {interrupted ? (
              <button
                type="button"
                data-testid="composer-strip-goal-resume"
                onClick={strip.onResume}
                className={GOAL_RESUME}
              >
                Resume
              </button>
            ) : (
              <button type="button" onClick={strip.onCopy} className={GOAL_CHIP}>
                Copy
              </button>
            )}
            <button
              type="button"
              onClick={strip.onClear}
              className={interrupted ? GOAL_CHIP : GOAL_CHIP_OUTLINE}
            >
              Clear
            </button>
            <button
              type="button"
              onClick={onToggle}
              className={GOAL_CHIP_FILLED}
            >
              Hide
              <ChevronDown className="size-3" aria-hidden />
            </button>
          </>
        ) : (
          <>
            {interrupted ? (
              <>
                <button
                  type="button"
                  data-testid="composer-strip-goal-resume"
                  title={`Sends “${strip.resumePhrase}”`}
                  onClick={strip.onResume}
                  className={GOAL_RESUME}
                >
                  Resume
                </button>
                <GoalOverflowMenu strip={strip} />
              </>
            ) : (
              <TickingText
                testId="composer-strip-goal-age"
                className={GOAL_META}
                compute={(now) => formatGoalAge(now - setAt)}
                intervalMs={15_000}
              />
            )}
            {others > 0 ? (
              <button
                type="button"
                data-testid="composer-strip-goal-more"
                aria-expanded={false}
                aria-label={`Show goal and ${others} more`}
                title={`Show goal and ${others} more`}
                onClick={onToggle}
                className={GOAL_CHIP_FILLED}
              >
                <span className="tabular-nums">+{others}</span>
                <ChevronUp className="size-3" aria-hidden />
              </button>
            ) : (
              !interrupted && (
                <button
                  type="button"
                  aria-label="Show goal"
                  title="Show goal"
                  onClick={onToggle}
                  className={GOAL_ICON_BUTTON}
                >
                  <ChevronUp className="size-3" aria-hidden />
                </button>
              )
            )}
          </>
        )}
      </div>
      {open && (
        <div
          id={detailsId}
          data-testid="composer-strip-goal-details"
          className="flex flex-col gap-2 pt-px pr-2.5 pb-1 pl-8"
        >
          <p className="max-h-25 overflow-y-auto whitespace-pre-wrap break-words text-body-sm leading-relaxed text-foreground thin-scrollbar">
            {goal.text}
          </p>
          {interrupted && (
            <div
              data-testid="composer-strip-goal-sends"
              className="flex min-w-0 items-center gap-2 rounded-md bg-popover px-2.5 py-1.5"
            >
              <Eyebrow className="shrink-0">
                Sends
              </Eyebrow>
              <code
                className="min-w-0 flex-1 truncate font-mono text-label text-foreground"
                title={strip.resumePhrase}
              >
                {strip.resumePhrase}
              </code>
              <button
                type="button"
                onClick={strip.onEditResume}
                className={cn(
                  "shrink-0 rounded-sm text-label text-muted-foreground transition-colors duration-100 hover:text-foreground",
                  STRIP_FOCUS,
                )}
              >
                edit before sending
              </button>
            </div>
          )}
          {(jump || note || summary) && (
            <div className="flex min-w-0 items-center gap-2.5 text-label text-subtle-foreground">
              {jump && (
                <button type="button" onClick={jump.onClick} className={GOAL_LINK}>
                  {jump.label}
                  <ChevronRight className="size-3" aria-hidden />
                </button>
              )}
              {[note, summary]
                .filter((part): part is string => !!part)
                .map((part, index) => (
                  <span
                    key={part}
                    className="flex min-w-0 items-center gap-2.5"
                  >
                    {(jump || index > 0) && (
                      <span aria-hidden>·</span>
                    )}
                    {part === summary ? (
                      <button
                        type="button"
                        data-testid="composer-strip-goal-others"
                        aria-expanded={listOpen}
                        aria-controls={listOpen ? listId : undefined}
                        onClick={onToggleList}
                        className={cn(
                          "min-w-0 truncate rounded-sm text-left transition-colors duration-100 hover:text-foreground",
                          STRIP_FOCUS,
                        )}
                      >
                        {part}
                      </button>
                    ) : (
                      <span className="min-w-0 truncate">{part}</span>
                    )}
                  </span>
                ))}
            </div>
          )}
        </div>
      )}
    </li>
  );
}

function GoalOverflowMenu({ strip }: { strip: StripGoal }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="composer-strip-goal-menu"
          aria-label="Goal actions"
          title="Goal actions"
          className={GOAL_ICON_BUTTON}
        >
          <EllipsisVertical className="size-3" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" side="top" className="w-44">
        <DropdownMenuItem className={GOAL_MENU_ITEM} onSelect={strip.onCopy}>
          Copy goal text
        </DropdownMenuItem>
        <DropdownMenuItem
          className={GOAL_MENU_ITEM}
          disabled={!strip.onJump}
          onSelect={() => strip.onJump?.()}
        >
          Jump to message
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem className={GOAL_MENU_ITEM} onSelect={strip.onClear}>
          Clear goal
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** Canvas-12 target: a ring with a filled centre. */
function GoalTargetGlyph({ className }: { className?: string }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      className={className}
      aria-hidden
    >
      <circle cx="8" cy="8" r="6" />
      <circle cx="8" cy="8" r="2.4" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** Canvas-12 pause: the same ring with two bars. */
function GoalPauseGlyph({ className }: { className?: string }) {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      className={className}
      aria-hidden
    >
      <circle cx="8" cy="8" r="6" />
      <path d="M6.4 5.8v4.4M9.6 5.8v4.4" strokeLinecap="round" />
    </svg>
  );
}

function StripMarkView({ mark }: { mark: StripMark }) {
  switch (mark.kind) {
    case "running":
      return <StatusSymbol status="working" labelled={false} />;
    case "providers": {
      if (mark.providers.length === 0) {
        return <Bot className="size-3.5 text-muted-foreground" aria-hidden />;
      }
      // Up to two overlapping marks, the last on top.
      return <ProviderLogoStack providers={mark.providers.slice(0, 2)} />;
    }
    case "input":
      return <MessageCircleQuestion className="size-3.5 text-needs-you" aria-hidden />;
    case "waiting":
      // The agent idles while its subagents work: live work, not a
      // question for the person.
      return <StatusSymbol status="working" labelled={false} />;
    case "monitoring":
      // Calm background presence: the eye, never a pulse.
      return (
        <span data-testid="composer-strip-monitoring-dot" className="flex">
          <StatusSymbol status="monitoring" labelled={false} />
        </span>
      );
    case "finished":
      return <StatusSymbol status="done" labelled={false} />;
    case "queued":
      return <Clock className="size-3.5 text-muted-foreground" aria-hidden />;
    case "usage":
      // Resumes on its own once the limit resets: quiet, not a call to act.
      return <Hourglass className="size-3.5 text-muted-foreground" aria-hidden />;
    case "error":
      return <StatusSymbol status="failed" labelled={false} />;
  }
}
