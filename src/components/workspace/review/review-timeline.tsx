import { useMemo, useState } from "react";
import { ChevronDown, ListFilter } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { toast } from "@/lib/toast";
import { activateTab } from "@/tauri/commands";
import { activateWorkspaceInteraction } from "@/lib/perf/instrumented-activate";
import type { AgentRunRecord } from "@/stores/pr-agent-runs-store";
import type { PrTimelineEvent } from "@/tauri/types";
import type { ChecksSummary, TimelineEntry, TimelineFilter } from "@/lib/pr-timeline";
import {
  groupDigits,
  plural,
  relativeAge,
  shortAge,
  tzBody,
  tzBodyLg,
  tzEyebrow,
  tzMeta,
  tzMetaNum,
} from "./review-ui";

type DotTone = "neutral" | "strong" | "warn" | "bad" | "green" | "ember" | "violet";

function Dot({ tone, spinning }: { tone: DotTone; spinning?: boolean }) {
  if (spinning) {
    return (
      <span
        aria-hidden
        data-testid="timeline-dot-spinner"
        className="size-2.5 flex-none rounded-full border-[1.6px] border-foreground border-r-transparent motion-safe:animate-spin"
      />
    );
  }
  return (
    <span
      aria-hidden
      data-tone={tone}
      className={cn(
        "size-2.5 flex-none rounded-full",
        tone === "neutral" && "border-[1.5px] border-line-strong bg-background",
        tone === "strong" && "bg-muted-foreground",
        tone === "warn" && "bg-needs-you",
        tone === "bad" && "bg-bad",
        tone === "green" && "bg-ok",
        tone === "ember" && "bg-foreground",
        tone === "violet" && "bg-accent-violet",
      )}
    />
  );
}

function Row({
  tone,
  spinning,
  last,
  emberRail,
  children,
  testId,
}: {
  tone: DotTone;
  spinning?: boolean;
  last: boolean;
  emberRail?: boolean;
  children: React.ReactNode;
  testId: string;
}) {
  return (
    <div className="flex gap-2.5" data-testid={testId}>
      <div className="flex w-4.5 flex-none flex-col items-center">
        <Dot tone={tone} spinning={spinning} />
        {!last && (
          <span
            aria-hidden
            data-testid="timeline-rail"
            data-rail-tone={emberRail ? "ember" : "neutral"}
            className={cn(
              "mt-1 w-[1.5px] flex-1 rounded-full",
              emberRail ? "bg-muted-foreground" : "bg-line",
            )}
          />
        )}
      </div>
      <div className={cn("flex flex-1 flex-col gap-[3px]", !last && "pb-3.5")}>
        {children}
      </div>
    </div>
  );
}

const Actor = ({ name }: { name: string | null }) => (
  <span className="font-semibold text-foreground">{name ?? "Someone"}</span>
);

const Line = ({ children }: { children: React.ReactNode }) => (
  <span className={cn("text-muted-foreground", tzBodyLg)}>{children}</span>
);

const Meta = ({ children }: { children: React.ReactNode }) => (
  <span className={cn("text-muted-foreground", tzMeta)}>{children}</span>
);

function QuotedCard({ anchor, body }: { anchor?: string | null; body: string }) {
  if (!anchor && !body) return null;
  return (
    <div className="flex max-w-[760px] flex-col gap-1 rounded-md bg-popover px-3 py-2">
      {anchor && (
        <span className={cn("font-mono text-muted-foreground", tzEyebrow)}>{anchor}</span>
      )}
      {body && (
        <span className={cn("whitespace-pre-wrap leading-relaxed text-muted-foreground", tzBody)}>
          {body}
        </span>
      )}
    </div>
  );
}

function verdictWording(verdict: string): { verb: string; tone: DotTone } {
  switch (verdict.toUpperCase()) {
    case "APPROVED":
      return { verb: "approved these changes", tone: "green" };
    case "CHANGES_REQUESTED":
      return { verb: "requested changes", tone: "warn" };
    case "DISMISSED":
      return { verb: "had a review dismissed", tone: "neutral" };
    default:
      return { verb: "reviewed this", tone: "neutral" };
  }
}

function runVerb(kind: AgentRunRecord["kind"]): string {
  if (kind === "review-thread") return "addressed this thread";
  if (kind === "failing-check") return "fixed a failing check";
  return "resolved conflicts";
}

function HostEntry({
  event,
  last,
  showChecksReran,
}: {
  event: PrTimelineEvent;
  last: boolean;
  showChecksReran: boolean;
}) {
  const age = relativeAge(event.created_at);
  const testId = `timeline-entry-${event.kind}`;

  switch (event.kind) {
    case "opened":
      return (
        <Row tone="neutral" last={last} testId={testId}>
          <Line>
            <Actor name={event.actor} /> opened this pull request
          </Line>
          <Meta>
            {[event.commits != null ? plural(event.commits, "commit") : null, age]
              .filter(Boolean)
              .join(" · ")}
          </Meta>
        </Row>
      );

    case "reviewed": {
      const { verb, tone } = verdictWording(event.verdict);
      return (
        <Row tone={tone} last={last} testId={testId}>
          <Line>
            <Actor name={event.actor} /> {verb}
          </Line>
          <QuotedCard anchor={event.anchor} body={event.body} />
          {age && <Meta>{age}</Meta>}
        </Row>
      );
    }

    case "commented":
      return (
        <Row tone="neutral" last={last} testId={testId}>
          <Line>
            <Actor name={event.actor} /> commented
          </Line>
          <QuotedCard body={event.body} />
          {age && <Meta>{age}</Meta>}
        </Row>
      );

    case "committed":
      return (
        <Row tone="neutral" last={last} testId={testId}>
          <Line>
            Pushed{" "}
            <span className={cn("font-mono text-foreground", tzMetaNum)}>
              {event.sha.slice(0, 7)}
            </span>
            {event.message && <span className="text-muted-foreground"> {event.message}</span>}
          </Line>
          <Meta>{[age, showChecksReran ? "checks re-ran" : null].filter(Boolean).join(" · ")}</Meta>
        </Row>
      );

    case "head_ref_force_pushed":
      return (
        <Row tone="strong" last={last} testId={testId}>
          <Line>
            <Actor name={event.actor} /> force-pushed
            {event.sha && (
              <>
                {" to "}
                <span className={cn("font-mono text-foreground", tzMetaNum)}>
                  {event.sha.slice(0, 7)}
                </span>
              </>
            )}
          </Line>
          <Meta>{[age, showChecksReran ? "checks re-ran" : null].filter(Boolean).join(" · ")}</Meta>
        </Row>
      );

    case "merged":
      return (
        <Row tone="violet" last={last} testId={testId}>
          <Line>
            <Actor name={event.actor} /> merged this pull request
          </Line>
          {age && <Meta>{age}</Meta>}
        </Row>
      );

    case "closed":
    case "reopened":
      return (
        <Row tone={event.kind === "closed" ? "bad" : "neutral"} last={last} testId={testId}>
          <Line>
            <Actor name={event.actor} />{" "}
            {event.kind === "closed" ? "closed this" : "reopened this"}
          </Line>
          {age && <Meta>{age}</Meta>}
        </Row>
      );

    case "review_requested":
      return (
        <Row tone="neutral" last={last} testId={testId}>
          <Line>
            <Actor name={event.actor} /> requested a review
            {event.reviewer && <> from <Actor name={event.reviewer} /></>}
          </Line>
          {age && <Meta>{age}</Meta>}
        </Row>
      );

    case "renamed":
      return (
        <Row tone="neutral" last={last} testId={testId}>
          <Line>
            <Actor name={event.actor} /> changed the title to “{event.to}”
          </Line>
          {age && <Meta>{age}</Meta>}
        </Row>
      );

    case "other":
      return (
        <Row tone="neutral" last={last} testId="timeline-entry-other">
          <Line>
            <Actor name={event.actor} /> {event.label}
          </Line>
          {age && <Meta>{age}</Meta>}
        </Row>
      );
  }
}

function AgentEntry({
  run,
  last,
  onOpenThread,
}: {
  run: AgentRunRecord;
  last: boolean;
  onOpenThread: (run: AgentRunRecord) => void;
}) {
  const age = relativeAge(new Date(run.createdAt).toISOString());
  const stats =
    run.files != null
      ? [
          plural(run.files, "file"),
          run.additions != null ? `+${groupDigits(run.additions)}` : null,
          run.deletions != null ? `−${groupDigits(run.deletions)}` : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : null;
  const openTarget = run.threadTabId
    ? run.promptNotSent ? "terminal" : "thread"
    : "workspace";

  return (
    <Row tone="ember" emberRail last={last} testId="timeline-entry-agent">
      <Line>
        <span className="font-semibold text-foreground">{run.promptNotSent ? "Launch command sent" : "Agent run"}</span> ·{" "}
        {run.promptNotSent ? "task not sent" : runVerb(run.kind)}
      </Line>
      <div className="flex max-w-[760px] flex-col gap-1.5 rounded-md bg-popover px-3 py-2">
        <span className={cn("leading-relaxed text-muted-foreground", tzBody)}>
          {run.summary}
        </span>
        {run.promptNotSent && (
          <span className={cn("text-muted-foreground", tzMeta)}>
            The prepared prompt is in Drafts. Paste it only after the agent's input appears.
          </span>
        )}
        <div className="flex items-center gap-1.5">
          {stats && (
            <span className={cn("font-mono text-muted-foreground", tzEyebrow)}>{stats}</span>
          )}
          <span className="flex-1" />
          <button
            type="button"
            data-testid={`timeline-open-${openTarget}`}
            onClick={() => onOpenThread(run)}
            className={cn(
              "rounded-sm border-0 bg-transparent px-2 py-1 text-foreground outline-none transition-colors duration-150 hover:bg-sel focus-visible:ring-2 focus-visible:ring-ring/60",
              tzMeta,
            )}
          >
            Open {openTarget}
          </button>
        </div>
      </div>
      <Meta>
        {[age, run.workspaceTitle ? `in ${run.workspaceTitle}` : null]
          .filter(Boolean)
          .join(" · ")}
      </Meta>
    </Row>
  );
}

function ChecksEntry({ checks }: { checks: ChecksSummary }) {
  return (
    <Row
      tone={checks.failed > 0 ? "bad" : "green"}
      spinning={checks.spinning}
      last
      testId="timeline-entry-checks"
    >
      <Line>{checks.sentence}</Line>
      <Meta>now</Meta>
    </Row>
  );
}

export function TimelineFilterPicker({
  value,
  onChange,
}: {
  value: TimelineFilter;
  onChange: (next: TimelineFilter) => void;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          data-testid="timeline-filter"
          className={cn(
            "flex items-center gap-1 border-0 bg-transparent py-1 text-muted-foreground outline-none transition-colors duration-150 hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/60",
            tzMetaNum,
          )}
        >
          <ListFilter className="hidden size-4" aria-hidden />
          <span>{value === "host" ? "Host only" : "Everything"}</span>
          <ChevronDown className="size-3" aria-hidden />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-32">
        <DropdownMenuItem onSelect={() => onChange("everything")}>
          Everything
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onChange("host")}>Host only</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export interface ReviewTimelineProps {
  entries: TimelineEntry[];
  loading: boolean;
  staleAgeMs: number | null;
}

export function ReviewTimeline({ entries, loading, staleAgeMs }: ReviewTimelineProps) {
  const [opening, setOpening] = useState<string | null>(null);

  const newestPushId = useMemo(() => {
    for (let i = entries.length - 1; i >= 0; i--) {
      const entry = entries[i];
      if (
        entry.type === "host" &&
        (entry.event.kind === "committed" || entry.event.kind === "head_ref_force_pushed")
      ) {
        return entry.id;
      }
    }
    return null;
  }, [entries]);

  const hasChecksRow = entries.some((e) => e.type === "checks");

  const openThread = async (run: AgentRunRecord) => {
    if (opening) return;
    setOpening(run.id);
    try {
      await activateWorkspaceInteraction(run.workspaceId);
      if (run.threadTabId) await activateTab(run.workspaceId, run.threadTabId);
    } catch (err) {
      const target = run.threadTabId
        ? run.promptNotSent ? "terminal" : "thread"
        : "workspace";
      toast.failure(`Couldn't open that ${target}`, err);
    } finally {
      setOpening(null);
    }
  };

  if (loading && entries.length === 0) {
    return (
      <div
        className={cn("px-3.5 py-3 text-muted-foreground", tzBody)}
        data-testid="timeline-loading"
      >
        Loading history…
      </div>
    );
  }

  return (
    <div className="flex flex-col px-3.5 py-3" data-testid="review-timeline">
      {staleAgeMs != null && (
        <p className={cn("pb-2 text-muted-foreground", tzMeta)} data-testid="timeline-stale">
          Showing history from {shortAge(staleAgeMs)} ago
        </p>
      )}
      {entries.map((entry, index) => {
        const last = index === entries.length - 1;
        if (entry.type === "checks") return <ChecksEntry key={entry.id} checks={entry.checks} />;
        if (entry.type === "agent") {
          return (
            <AgentEntry
              key={entry.id}
              run={entry.run}
              last={last}
              onOpenThread={(run) => void openThread(run)}
            />
          );
        }
        return (
          <HostEntry
            key={entry.id}
            event={entry.event}
            last={last}
            showChecksReran={hasChecksRow && entry.id === newestPushId}
          />
        );
      })}
    </div>
  );
}
