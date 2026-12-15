import { memo, useMemo, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ChevronDown } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { Skeleton } from "@/components/ui/skeleton";
import { StatusSymbol } from "@/components/ui/status-indicator";
import { Eyebrow } from "@/components/ui/eyebrow";
import { cn } from "@/lib/utils";
import { toast } from "@/lib/toast";
import { getCheckLogExcerpt } from "@/tauri/commands";
import type { CheckInfo } from "@/tauri/types";
import {
  btnCard,
  btnEmber,
  checkState,
  spinnerRing,
  tzBody,
  tzLog,
  tzMeta,
  tzMetaNum,
  type CheckState,
} from "./review-ui";

const CHECK_STATUS = {
  pass: { kind: "done", word: "Passed" },
  fail: { kind: "failed", word: "Failed" },
  running: { kind: "working", word: "Running" },
  neutral: { kind: "idle", word: "Skipped" },
} as const;

const StateDot = memo(function StateDot({ state }: { state: CheckState }) {
  return <StatusSymbol status={CHECK_STATUS[state].kind} labelled={false} />;
});

const SEGMENT_TONE: Record<CheckState, string> = {
  pass: "bg-ok",
  fail: "bg-bad",
  running: "bg-[linear-gradient(90deg,var(--color-muted-foreground)_55%,var(--color-line-strong)_55%)]",
  neutral: "bg-line-strong",
};

interface Props {
  checks: CheckInfo[];
  isLoading?: boolean;
  cwd: string;
  prNumber: number;
  onFixWithAgent?: (check: CheckInfo, logExcerpt: string) => Promise<unknown>;
  handoffCaption?: string;
}

export function ReviewChecks({
  checks,
  isLoading = false,
  cwd,
  prNumber,
  onFixWithAgent,
  handoffCaption,
}: Props) {
  const { passed, states, notGreen } = useMemo(() => {
    const states = checks.map((c) => checkState(c.conclusion, c.status));
    return {
      states,
      passed: states.filter((s) => s === "pass").length,
      notGreen: checks
        .map((check, i) => ({ check, state: states[i] }))
        .filter(({ state }) => state === "fail" || state === "running"),
    };
  }, [checks]);

  if (checks.length === 0) {
    if (isLoading) {
      return (
        <div className="flex flex-col gap-1.5" data-testid="review-checks">
          <Skeleton className="h-[3px] w-40" />
          <Skeleton className="h-6 w-2/3" />
        </div>
      );
    }
    return (
      <p className={cn("text-subtle-foreground", tzBody)} data-testid="review-checks">
        No checks reported.
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-1.5" data-testid="review-checks">
      <div className="flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <Eyebrow>Checks</Eyebrow>
          <span className={cn("tabular-nums text-subtle-foreground", tzMetaNum)}>
            {passed} of {checks.length} passed
          </span>
        </div>
        <span className="flex gap-0.5" data-testid="checks-rail">
          {states.map((state, i) => (
            <span
              key={checks[i].name}
              title={checks[i].name}
              data-testid="checks-rail-segment"
              className={cn(
                "h-1 max-w-[64px] flex-1 rounded-full",
                SEGMENT_TONE[state],
              )}
            />
          ))}
        </span>
      </div>

      {notGreen.map(({ check, state }) => (
        <CheckRow
          key={check.name}
          check={check}
          state={state}
          cwd={cwd}
          prNumber={prNumber}
          onFixWithAgent={onFixWithAgent}
          handoffCaption={handoffCaption}
        />
      ))}
    </div>
  );
}

function CheckRow({
  check,
  state,
  cwd,
  prNumber,
  onFixWithAgent,
  handoffCaption,
}: {
  check: CheckInfo;
  state: CheckState;
  cwd: string;
  prNumber: number;
  onFixWithAgent?: (check: CheckInfo, logExcerpt: string) => Promise<unknown>;
  handoffCaption?: string;
}) {
  const [expanded, setExpanded] = useState(state === "fail");
  const failing = state === "fail";

  const excerptQuery = useQuery({
    queryKey: ["pr", "check-log", cwd, prNumber, check.name] as const,
    queryFn: () => getCheckLogExcerpt(cwd, prNumber, check.name),
    enabled: failing && expanded,
    staleTime: 60_000,
    retry: false,
  });
  const excerpt = excerptQuery.data?.trim() ?? "";
  const [handingOff, setHandingOff] = useState(false);

  const fixWithAgent = () => {
    if (!onFixWithAgent || handingOff) return;
    setHandingOff(true);
    onFixWithAgent(check, excerpt)
      .catch((err) => toast.failure("Couldn't hand the check to an agent", err))
      .finally(() => setHandingOff(false));
  };

  const openLog = () => {
    if (!check.detail_url) return;
    openUrl(check.detail_url).catch((err) => toast.failure("Couldn't open the link", err));
  };

  return (
    <div
      className="flex flex-col gap-2"
      data-testid={`check-row-${check.name}`}
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className="-mx-2 flex h-8 items-center gap-2 rounded-sm px-2 text-left transition-colors duration-100 hover:bg-sel"
      >
        <StateDot state={state} />
        <span
          className={cn(
            "min-w-0 truncate text-foreground",
            failing ? "font-semibold" : "font-medium",
            tzBody,
          )}
        >
          {check.name}
        </span>
        <span className={cn("shrink-0", failing ? "text-bad" : "text-muted-foreground", tzMeta)}>
          {CHECK_STATUS[state].word}
        </span>
        <span className="flex-1" />
        {check.elapsed_time && (
          <span className={cn("shrink-0 font-mono tabular-nums text-subtle-foreground", tzMeta)}>
            {check.elapsed_time}
          </span>
        )}
        <ChevronDown
          className={cn(
            "size-3.5 shrink-0 text-muted-foreground transition-transform duration-150",
            expanded && "rotate-180",
          )}
        />
      </button>

      {expanded && failing && (
        <div className="flex flex-col gap-1.5">
          {excerpt && (
            <pre
              className={cn(
                "overflow-hidden whitespace-pre-wrap break-all rounded-md bg-popover px-3 py-2.5 font-mono leading-[1.7] text-muted-foreground",
                tzLog,
              )}
            >
              {excerpt}
            </pre>
          )}
          {(onFixWithAgent || check.detail_url) && (
            <div className="flex items-center gap-1.5">
              {onFixWithAgent && (
                <button
                  type="button"
                  className={btnEmber}
                  data-testid={`fix-with-agent-${check.name}`}
                  onClick={fixWithAgent}
                  disabled={handingOff}
                >
                  {handingOff ? (
                    <>
                      <span aria-hidden className={spinnerRing} />
                      Starting agent
                    </>
                  ) : (
                    "Fix with agent"
                  )}
                </button>
              )}
              {check.detail_url && (
                <button type="button" className={btnCard} onClick={openLog}>
                  Full log
                </button>
              )}
              {onFixWithAgent && handoffCaption && (
                <span className={cn("min-w-0 flex-1 pl-1 text-subtle-foreground", tzMeta)}>
                  {handoffCaption}
                </span>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
