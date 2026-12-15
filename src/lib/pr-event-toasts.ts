import { useEffect, useRef } from "react";

import { getPullRequestChecks } from "@/tauri/commands";
import { handOffToAgent } from "@/lib/pr-agent-handoff";
import { detectPrEvents, snapshotRows, type PrSnapshot } from "@/lib/pr-events";
import { usePrOverview } from "@/lib/pr-overview-query";
import { publishPrLinkIndex } from "@/lib/pr-url";
import type { PrRow } from "@/lib/pr-overview";
import { resolveProvider } from "@/lib/source-control";
import { checkState } from "@/components/workspace/review/review-ui";
import { toast } from "@/lib/toast";
import { useUIStore } from "@/stores/ui-store";

function prRefOf(row: PrRow): string {
  const sigil = resolveProvider(row.providerKind).sigil;
  return `${row.repo ? row.repo : ""}${sigil}${row.number}`;
}

function openPage(row: PrRow): void {
  useUIStore
    .getState()
    .setShowPullRequests(true, { projectRoot: row.projectRoot, number: row.number });
}

function reviewRequestedToast(row: PrRow): void {
  toast.info(`Review requested · ${prRefOf(row)}`, {
    description: row.title,
    action: { label: "Open", onClick: () => openPage(row) },
  });
}

async function checksFailedToast(row: PrRow): Promise<void> {
  const failing = await getPullRequestChecks(row.projectRoot, row.number)
    .then((checks) => checks.find((c) => checkState(c.conclusion, c.status) === "fail") ?? null)
    .catch(() => null);

  const provider = resolveProvider(row.providerKind);
  const message = `CI failed on ${prRefOf(row)}`;

  if (!failing) {
    toast.error(message, {
      description: row.title,
      action: { label: "Open", onClick: () => openPage(row) },
    });
    return;
  }

  toast.error(message, {
    description: failing.name,
    action: {
      label: "Fix",
      onClick: () => {
        void handOffToAgent({
          pr: {
            number: row.number,
            title: row.title,
            url: row.url,
            head_branch: row.head_branch,
            base_branch: null,
          },
          task: { kind: "failing-check", checkName: failing.name },
          prRef: prRefOf(row),
          projectRoot: row.projectRoot,
          cwd: row.projectRoot,
          cli: provider.cli,
          providerKind: provider.kind,
        }).catch((err) => toast.error("Couldn't start the agent", { description: String(err) }));
      },
    },
  });
}

export function usePrEventToasts(): void {
  const { rows, viewerByRoot, carried } = usePrOverview(true);
  const previous = useRef<PrSnapshot | null>(null);
  const fired = useRef<ReadonlySet<string>>(new Set<string>());

  useEffect(() => {
    publishPrLinkIndex(rows);

    if (carried) return;

    const next = snapshotRows(rows, viewerByRoot);
    const result = detectPrEvents(previous.current, next, fired.current);
    previous.current = next;
    fired.current = result.fired;

    for (const event of result.events) {
      if (event.kind === "review-requested") reviewRequestedToast(event.row);
      else void checksFailedToast(event.row);
    }
  }, [rows, viewerByRoot, carried]);
}
