import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Terminal } from "lucide-react";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "@/components/ui/hover-card";
import { ProjectTag } from "@/components/ui/project-tag";
import { ProviderLogoStack } from "@/components/ui/provider-logo-stack";
import { StatusIndicator } from "@/components/ui/status-indicator";
import { providerLabel } from "@/components/chat/provider-logo";
import {
  isPrOnCurrentBranch,
  normalizePrState,
  PrStatusIcon,
  prStatusTextClass,
} from "@/components/github/pr-status-icon";
import { openExternalUrl } from "@/lib/open-url";
import {
  prSetComposition,
  prSetSummary,
  stackGroups,
  workspacePrs,
  type WorkspacePrRef,
} from "@/lib/workspace-prs";
import { useAppStore, useHomeDir } from "@/stores/app-store";
import { useHosts } from "@/stores/hosts-store";
import { getWorkspaceProviders } from "@/lib/pane-status";
import { shortenPath } from "@/lib/shorten-path";
import { useCoarseClock } from "@/lib/use-coarse-clock";
import {
  formatElapsed,
  useSidebarDensityStore,
} from "@/stores/sidebar-density-store";
import {
  isHoverCardGroupActive,
  registerOpenHoverCard,
  useHoverCardGroupActive,
} from "@/lib/hover-card-group";
import { useProjectAppearance } from "./use-project-appearance";
import { WorkspaceMenuOpenContext } from "./workspace-menu-open-context";
import { SidebarDragContext } from "./sidebar-drag-context";
import { cn } from "@/lib/utils";
import type { ActivePaneStatus, WorkspaceSnapshot } from "@/tauri/types";
import {
  providerForWorkspace,
  providerHostLabel,
  providerRef,
} from "@/lib/source-control";

export interface HoverCardRepo {
  name: string;
  path: string;
}

interface Props {
  workspace: WorkspaceSnapshot;
  repo: HoverCardRepo;
  status: ActivePaneStatus | null;
  deviceName?: string;
  children: React.ReactNode;
}

const OPEN_DELAY_MS = 400;
const CLOSE_DELAY_MS = 100;

function rectContains(rect: DOMRect, point: { x: number; y: number }) {
  return (
    point.x >= rect.left &&
    point.x <= rect.right &&
    point.y >= rect.top &&
    point.y <= rect.bottom
  );
}

export function WorkspaceHoverCard({
  workspace,
  repo,
  status,
  deviceName,
  children,
}: Props) {
  const groupActive = useHoverCardGroupActive();
  const suppressUntilPointerLeave = useRef(false);
  const dragging = useContext(SidebarDragContext);
  const menuOpen = useContext(WorkspaceMenuOpenContext) || dragging;
  const menuOpenRef = useRef(menuOpen);
  const [{ open, instant }, setCardState] = useState({
    open: false,
    instant: false,
  });

  const handleOpenChange = useCallback((next: boolean) => {
    if (next && (suppressUntilPointerLeave.current || menuOpenRef.current)) {
      return;
    }
    // Read the store directly rather than closing over `groupActive`: this
    // fires from Radix's own timer, and the answer must be the phase as it
    // stands right now, before this card joins it below. Read OUTSIDE the
    // updater because updaters must be pure — React is free to re-run one
    // (StrictMode, a concurrent retry), and a second read could land after
    // this very card has joined the phase.
    const wasActive = isHoverCardGroupActive();
    setCardState((prev) => ({
      open: next,
      instant: next ? wasActive : prev.instant,
    }));
  }, []);

  const triggerRef = useRef<HTMLElement | null>(null);
  const setTriggerNode = useCallback((node: HTMLElement | null) => {
    triggerRef.current = node;
  }, []);
  const lastPointer = useRef<{ x: number; y: number } | null>(null);
  const releaseOnPointerEnter = useRef(false);
  useEffect(() => {
    menuOpenRef.current = menuOpen;
    if (!menuOpen) {
      const point = lastPointer.current;
      const rect = point ? triggerRef.current?.getBoundingClientRect() : undefined;
      lastPointer.current = null;
      if (!point || (rect && !rectContains(rect, point))) {
        releaseOnPointerEnter.current = true;
      }
      return;
    }
    suppressUntilPointerLeave.current = true;
    releaseOnPointerEnter.current = false;
    setCardState((prev) => ({ ...prev, open: false }));
    const track = (event: PointerEvent) => {
      lastPointer.current = { x: event.clientX, y: event.clientY };
    };
    window.addEventListener("pointermove", track, { capture: true, passive: true });
    return () => window.removeEventListener("pointermove", track, { capture: true });
  }, [menuOpen]);

  useEffect(() => {
    if (!open) return;
    return registerOpenHoverCard(() =>
      setCardState((prev) => ({ ...prev, open: false })),
    );
  }, [open]);

  return (
    <HoverCard
      open={open && !menuOpen}
      onOpenChange={handleOpenChange}
      openDelay={groupActive ? 0 : OPEN_DELAY_MS}
      closeDelay={CLOSE_DELAY_MS}
    >
      <HoverCardTrigger
        asChild
        ref={setTriggerNode}
        onPointerDownCapture={(event) => {
          suppressUntilPointerLeave.current = true;
          releaseOnPointerEnter.current = false;
          lastPointer.current = { x: event.clientX, y: event.clientY };
          setCardState((prev) => ({ ...prev, open: false }));
        }}
        onPointerEnter={() => {
          if (!releaseOnPointerEnter.current || menuOpenRef.current) return;
          releaseOnPointerEnter.current = false;
          suppressUntilPointerLeave.current = false;
        }}
        onPointerLeave={() => {
          if (menuOpenRef.current) return;
          suppressUntilPointerLeave.current = false;
          lastPointer.current = null;
        }}
        onBlur={(event) => {
          if (menuOpenRef.current) return;
          const next = event.relatedTarget;
          if (next instanceof Node && event.currentTarget.contains(next)) return;
          releaseOnPointerEnter.current = false;
          suppressUntilPointerLeave.current = false;
        }}
      >
        {children}
      </HoverCardTrigger>
      <HoverCardContent
        side="right"
        align="start"
        sideOffset={10}
        entrance="subtle"
        data-instant={instant ? "" : undefined}
        // Pointer events stay enabled so the path and branch can be selected
        // and copied. Radix keeps the card open while the cursor crosses into
        // it, and side="right" floats it over the main pane — never between
        // the cursor and another sidebar row. The one exception is supersede:
        // reaching another row retires this card even mid-selection, because a
        // card held open over the row the user has moved on to is worse.
        className="w-[300px] p-0"
      >
        <WorkspaceHoverCardBody
          workspace={workspace}
          repo={repo}
          status={status}
          deviceName={deviceName}
        />
      </HoverCardContent>
    </HoverCard>
  );
}

/** The card's contents, split out so its stores are only subscribed while a
 *  card is actually open — Radix unmounts closed content, so a sidebar of 20
 *  workspaces pays for zero of these hooks at rest. Exported so tests can
 *  assert on the rows without driving Radix's hover timers. */
export function WorkspaceHoverCardBody({
  workspace,
  repo,
  status,
  deviceName,
}: {
  workspace: WorkspaceSnapshot;
  repo: HoverCardRepo;
  status: ActivePaneStatus | null;
  deviceName?: string;
}) {
  const appearance = useProjectAppearance(repo.path);
  const homeDir = useHomeDir();
  const hosts = useHosts();
  const detectedPorts = useAppStore((s) => s.appState?.detected_ports);
  const ports = useMemo(
    () =>
      (detectedPorts ?? []).filter(
        (p) => p.workspace_id === workspace.workspace_id,
      ),
    [detectedPorts, workspace.workspace_id],
  );
  const runningProcessCount = useMemo(() => {
    const pids = new Set<number>();
    const dockerPorts = new Set<number>();
    for (const p of ports) {
      if (p.pid !== 0) pids.add(p.pid);
      else if (p.source === "docker") dockerPorts.add(p.port);
    }
    return pids.size + dockerPorts.size;
  }, [ports]);
  const statusSince = useSidebarDensityStore(
    (s) => s.statusSince[workspace.workspace_id],
  );
  const settledAt = useSidebarDensityStore(
    (s) => s.settledAt[workspace.workspace_id],
  );

  const providers = getWorkspaceProviders(workspace.surfaces);
  const prState = normalizePrState(workspace.pr_state);
  const scProvider = providerForWorkspace(workspace);
  const prHost = hostOf(workspace.pr_url);
  const prHeadBranch = workspace.pr_head_branch ?? null;
  const prs = workspacePrs(workspace);
  const hasPrSet = prs.length > 1;
  const issue = workspace.linked_issue;

  // Elapsed since the current state began. Stamped client-side (the backend
  // sends no status-changed-at), so it reads "just now" after an app restart.
  // Ticks on the shared coarse (~30s) clock so a pointer resting on the card
  // never shows a frozen "4m" — and since Radix unmounts closed content, the
  // interval only runs while a card is actually open.
  const stateSince =
    status !== null ? (statusSince?.at ?? null) : (settledAt ?? null);
  const now = useCoarseClock(stateSince != null);
  const elapsed = stateSince != null ? formatElapsed(now - stateSince) : null;

  const isGit = workspace.is_git !== false;
  const hasUncommitted =
    workspace.git_additions > 0 || workspace.git_deletions > 0;

  const isRemote = deviceName != null || workspace.host_id != null;
  const host = isRemote
    ? (hosts.find((h) => h.id === workspace.host_id) ?? null)
    : null;
  const location =
    deviceName ?? (isRemote ? (host?.name ?? "Another device") : "This device");

  const path = workspace.worktree_path ?? workspace.remote_cwd ?? workspace.cwd;

  return (
    <div className="flex flex-col py-3">
      <div className="flex flex-col gap-1 px-3.5 pb-2">
        <div className="flex min-w-0 items-center gap-1.5 text-label">
          <ProjectTag name={repo.name} color={appearance.customColor} />
          <span className="min-w-0 flex-1 truncate font-medium text-subtle-foreground">
            {repo.name}
          </span>
          <StatusIndicator
            status={status ?? "idle"}
            showLabel
            size="sm"
            className="shrink-0"
          />
          {elapsed && (
            <span className="shrink-0 text-caption tabular-nums text-subtle-foreground">
              {elapsed}
            </span>
          )}
        </div>
        <h2 className="text-body font-semibold leading-[1.35] text-pretty text-foreground">
          {workspace.title}
        </h2>
        {issue && (
          <p className="text-label leading-snug text-subtle-foreground">
            <span className="font-mono text-caption">#{issue.number}</span> {issue.title}
          </p>
        )}
      </div>

      <div className="flex flex-col">
        {isGit && workspace.git_branch && (
          <DetailRow label="Branch" value={workspace.git_branch} muted code />
        )}
        {isGit && hasUncommitted && (
          <DetailRow
            label="Uncommitted"
            value={
              <>
                <span className="text-ok">+{workspace.git_additions}</span>{" "}
                <span className="text-bad">−{workspace.git_deletions}</span>
              </>
            }
            code
          />
        )}
        {isGit && workspace.git_changed_files > 0 && (
          <DetailRow
            label="Changed files"
            value={String(workspace.git_changed_files)}
            muted
          />
        )}
        {isGit && workspace.git_ahead > 0 && (
          <DetailRow
            label="Ahead"
            value={`↑${workspace.git_ahead}`}
            valueClassName="text-ok"
          />
        )}
        {isGit && workspace.git_behind > 0 && (
          <DetailRow
            label="Behind"
            value={`↓${workspace.git_behind}`}
          />
        )}
        {isGit &&
          !hasUncommitted &&
          workspace.git_changed_files === 0 &&
          workspace.git_branch && (
            <DetailRow label="Working tree" value="clean" muted />
          )}
        {hasPrSet ? (
          <PrSetRows prs={prs} provider={scProvider} />
        ) : (
          prState && (
            <DetailRow
              label={scProvider.nounTitle}
              value={`${providerRef(scProvider, workspace.pr_number)} · ${prState}`}
              code
              valueClassName={prStatusTextClass(workspace.pr_state) ?? undefined}
            />
          )
        )}
        {prState &&
          !hasPrSet &&
          !isPrOnCurrentBranch(prHeadBranch, workspace.git_branch) && (
          <DetailRow
            label={`${scProvider.shortNoun} branch`}
            value={prHeadBranch!}
            muted
            code
          />
        )}
        {issue && (
          <DetailRow
            label="Issue"
            value={`#${issue.number} · ${issue.state}`}
            code
            valueClassName={
              issue.state === "Open" ? "text-ok" : "text-muted-foreground"
            }
          />
        )}
        {ports.length > 0 && (
          <DetailRow
            label={ports.length === 1 ? "Port" : "Ports"}
            value={ports
              .slice(0, 3)
              .map((p) => `:${p.port}`)
              .join(" ")
              .concat(ports.length > 3 ? ` +${ports.length - 3}` : "")}
            code
            valueClassName="text-status-remote"
          />
        )}
        {providers.length > 0 && (
          <DetailRow
            label="Agent"
            value={
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <ProviderLogoStack providers={providers} size="sm" />
                <span className="truncate">{providers.map(providerLabel).join(", ")}</span>
              </span>
            }
          />
        )}
        <DetailRow
          label="Location"
          value={location}
          valueClassName={isRemote ? "text-status-remote" : undefined}
          muted={!isRemote}
        />
        {workspace.provider_kind && (
          <DetailRow
            label="Hosting"
            value={providerHostLabel(scProvider, prHost)}
            muted
          />
        )}
        {workspace.notifications_muted && (
          <DetailRow label="Notifications" value="muted" muted />
        )}
        {runningProcessCount > 0 && (
          <DetailRow
            label={runningProcessCount === 1 ? "Process" : "Processes"}
            value={
              <span
                role="img"
                aria-label={`${runningProcessCount} running ${runningProcessCount === 1 ? "process" : "processes"}`}
                className="inline-flex items-center gap-1.5 text-ok"
              >
                <Terminal aria-hidden="true" className="size-3 shrink-0" />
                <span>{runningProcessCount} running</span>
              </span>
            }
          />
        )}
      </div>

      <p className="px-3.5 pt-2 break-all font-mono text-caption leading-relaxed text-subtle-foreground">
        {shortenPath(path, homeDir)}
      </p>
    </div>
  );
}

function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

const PR_SET_VISIBLE = 10;

function PrSetRows({
  prs,
  provider,
}: {
  prs: readonly WorkspacePrRef[];
  provider: ReturnType<typeof providerForWorkspace>;
}) {
  const summary = prSetSummary(prs);
  const groups = stackGroups(prs);
  const ordered = groups.flatMap((group) =>
    group.map((pr, index) => ({
      pr,
      linksDown: index > 0,
      linksUp: index < group.length - 1,
    })),
  );
  const visible = ordered.slice(0, PR_SET_VISIBLE);
  const hidden = ordered.length - visible.length;
  // A stack cut off by the cap ends its rail at the last glyph shown rather
  // than dangling into the "+N more" line.
  if (hidden > 0) {
    visible[visible.length - 1] = {
      ...visible[visible.length - 1],
      linksUp: false,
    };
  }
  const singleStack = groups.length === 1 && summary.total > 1;
  return (
    <div data-pr-set>
      <DetailRow
        label={
          singleStack
            ? `Stack of ${summary.total}`
            : `${summary.total} ${provider.nounPlural}`
        }
        value={prSetComposition(summary)}
        muted
      />
      <ul className="flex flex-col pb-1 pl-23 pr-1.5">
        {visible.map(({ pr, linksDown, linksUp }) => (
          <li key={pr.number} className="relative">
            {linksDown && (
              <span
                aria-hidden
                data-pr-stack-rail
                className="pointer-events-none absolute left-[13.5px] top-0 bottom-[calc(50%+7px)] w-px bg-line-strong"
              />
            )}
            {linksUp && (
              <span
                aria-hidden
                data-pr-stack-rail
                className="pointer-events-none absolute left-[13.5px] top-[calc(50%+7px)] bottom-0 w-px bg-line-strong"
              />
            )}
            <button
              type="button"
              data-pr-set-row={pr.number}
              disabled={!pr.url}
              onClick={(e) => {
                e.stopPropagation();
                if (pr.url) void openExternalUrl(pr.url, { event: e });
              }}
              aria-label={`${providerRef(provider, pr.number)} · ${normalizePrState(pr.state) ?? pr.state}${pr.head_branch ? ` · ${pr.head_branch}` : ""}`}
              className={cn(
                "flex h-7 w-full min-w-0 items-center gap-2 rounded-sm px-2 text-left font-mono text-caption",
                pr.url ? "hover:bg-sel" : "cursor-default",
              )}
            >
              <PrStatusIcon state={pr.state} size={3} className="shrink-0" />
              <span
                className={cn(
                  "shrink-0 tabular-nums",
                  prStatusTextClass(pr.state) ?? "text-foreground",
                )}
              >
                {providerRef(provider, pr.number)}
              </span>
              {pr.head_branch && (
                <span className="min-w-0 flex-1 truncate text-right text-muted-foreground">
                  {pr.head_branch}
                </span>
              )}
            </button>
          </li>
        ))}
        {hidden > 0 && (
          <li className="px-2 py-1 text-right text-label tabular-nums text-subtle-foreground">
            +{hidden} more
          </li>
        )}
      </ul>
    </div>
  );
}

function DetailRow({
  label,
  value,
  valueClassName,
  muted,
  code,
}: {
  label: string;
  value: React.ReactNode;
  valueClassName?: string;
  muted?: boolean;
  code?: boolean;
}) {
  return (
    <div className="flex min-h-7 items-center gap-2.5 px-3.5 text-label">
      <span className="w-19 shrink-0 text-subtle-foreground">{label}</span>
      <span
        className={cn(
          "min-w-0 flex-1 truncate tabular-nums",
          code && "font-mono text-caption",
          valueClassName ?? (muted ? "text-muted-foreground" : "text-foreground"),
        )}
      >
        {value}
      </span>
    </div>
  );
}
