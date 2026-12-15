import { isRemoteClient } from "@/components/remote/is-remote-client";
import { useCallback, useState } from "react";

import {
  ArrowDownToLine,
  ChevronRight,
  GitCompareArrows,
  Plus,
  Radio,
  Trash2,
} from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";

import { cn } from "@/lib/utils";
import { Empty, EmptyDescription, EmptyTitle } from "@/components/ui/empty";
import { toast } from "@/lib/toast";
import { formatBytes } from "@/lib/format-bytes";
import { useElapsedSeconds } from "@/hooks/use-elapsed-seconds";
import { useAppStore } from "@/stores/app-store";
import { useUIStore } from "@/stores/ui-store";
import {
  workspacesAdoptProject,
  workspacesSyncNow,
  type WorkspaceSyncView,
} from "@/tauri/commands";

import { PullToDeviceDialog } from "./pull-to-device-dialog";
import { SweepDialog } from "./sweep-dialog";
import { runOpenOnHost } from "./open-on-host-action";
import {
  cardRowCount,
  useDeviceCards,
  type DeviceCard,
  type DeviceProject,
  type DeviceRow,
  type DeviceTone,
} from "./use-device-cards";
import { useSweepCandidates } from "./use-sweep-candidates";
import { Spinner } from "@/components/ui/spinner";
import { Button } from "@/components/ui/button";
import {
  StatusIndicator,
  StatusSymbol,
  type StatusKind,
} from "@/components/ui/status-indicator";

/** The hosted web client; the user picks the device there. */
const HOSTED_CLIENT_URL = "https://app.codemux.org";

/**
 * Body of the Devices page. One scroll column: the local one-liner with its
 * sweep chip, a card per configured device (its synced workspaces grouped by
 * project), then "Add device". Local workspaces are deliberately absent —
 * the sidebar owns them; this page moves work between machines.
 */
export function DevicesSection() {
  const cards = useDeviceCards();
  const loaded = useAppStore((s) => s.appState !== null);
  const localWorkspaceCount = useAppStore(
    (s) => s.appState?.workspaces.length ?? 0,
  );
  const setShowDevices = useUIStore((s) => s.setShowDevices);
  const setShowSettings = useUIStore((s) => s.setShowSettings);
  const setTransferError = useAppStore((s) => s.setWorkspacePushPullError);

  // Pull dialog: the sync row whose adoption is in progress; null = closed.
  const [pullRow, setPullRow] = useState<WorkspaceSyncView | null>(null);

  // Project-first pull: root + every worktree in one action.
  const [pullingProjectUid, setPullingProjectUid] = useState<string | null>(null);
  const handlePullProject = useCallback(
    async (projectUid: string, projectName: string) => {
      setPullingProjectUid(projectUid);
      try {
        const result = await workspacesAdoptProject(projectUid);
        if (result.failures.length > 0) {
          toast.error(
            `Pulled ${projectName} with ${result.failures.length} issue(s)`,
            {
              description: result.failures
                .map((f) => `${f.title}: ${f.error}`)
                .join("\n"),
            },
          );
          setTransferError(`Pull failed: ${projectName}`);
        } else {
          toast.success(`Pulled ${projectName} to this device`, {
            description: result.message,
          });
          setTransferError(null);
        }
        await workspacesSyncNow().catch(() => {});
      } catch (err) {
        toast.error(`Failed to pull ${projectName}`, {
          description: err instanceof Error ? err.message : String(err),
        });
        // Keeps the footer's device dot amber until a later transfer runs.
        setTransferError(`Pull failed: ${projectName}`);
      } finally {
        setPullingProjectUid(null);
      }
    },
    [setTransferError],
  );

  const remote = isRemoteClient();
  const closeDevices = useCallback(() => setShowDevices(false), [setShowDevices]);
  const openHostSettings = useCallback(() => {
    setShowDevices(false);
    setShowSettings(true, "hosts");
  }, [setShowDevices, setShowSettings]);

  if (!loaded) {
    return (
      <div className="flex h-full items-center justify-center gap-2 text-body-sm text-subtle-foreground">
        <Spinner className="size-3.5" aria-hidden />
        Loading devices…
      </div>
    );
  }

  return (
    <div data-devices className="thin-scrollbar h-full min-h-0 overflow-y-auto px-6 pb-6 pt-2">
      <div className="mx-auto flex max-w-[720px] flex-col gap-7">
        <div className="flex flex-col gap-3">
          <p className="text-label leading-4.5 text-subtle-foreground">
            {remote
              ? "View your synced workspaces here. Add devices and transfer work from the desktop app."
              : "Remote Control lets you use another device. This page moves work between them."}
          </p>
          <ThisDeviceRow workspaceCount={localWorkspaceCount} />
        </div>

        {cards.length === 0 ? (
          <EmptyDevices />
        ) : (
          cards.map((card) => (
            <DeviceCardView
              key={card.key}
              card={card}
              pullingProjectUid={pullingProjectUid}
              onPullProject={handlePullProject}
              onRequestPull={setPullRow}
              onOpened={closeDevices}
            />
          ))
        )}

        {!remote && <AddDeviceRow onClick={openHostSettings} />}
      </div>

      <PullToDeviceDialog
        syncRow={pullRow}
        onOpenChange={(open) => {
          if (!open) setPullRow(null);
        }}
      />
    </div>
  );
}

// ── This device ─────────────────────────────────────────────────

function ThisDeviceRow({ workspaceCount }: { workspaceCount: number }) {
  const label = isRemoteClient() ? "Paired desktop" : "This device";
  const [sweepOpen, setSweepOpen] = useState(false);
  // The action appears with the count as soon as the backend says which
  // settled worktrees qualify; the "~1.2 GB" fragment sums whatever sizes
  // it could measure.
  const { candidates, knownBytes } = useSweepCandidates();
  const count = candidates.length;

  return (
    <section
      aria-label={label}
      className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1.5"
    >
      <LaptopGlyph className="size-4 shrink-0 text-muted-foreground" />
      <span className="shrink-0 text-body font-semibold text-foreground">{label}</span>
      <span className="min-w-0 flex-[1_1_200px] truncate text-label text-subtle-foreground">
        {workspaceCount} {workspaceCount === 1 ? "workspace" : "workspaces"}
        {!isRemoteClient() && " · managed in the sidebar"}
      </span>
      {count > 0 && (
        <Button type="button" variant="outline" size="sm" onClick={() => setSweepOpen(true)}>
          <Trash2 aria-hidden />
          Sweep {count} settled
          {knownBytes !== null && knownBytes > 0 && (
            <span className="font-normal tabular-nums text-subtle-foreground">
              ~{formatBytes(knownBytes)}
            </span>
          )}
        </Button>
      )}
      <SweepDialog
        open={sweepOpen}
        onOpenChange={setSweepOpen}
        candidates={candidates}
        knownBytes={knownBytes}
      />
    </section>
  );
}

// ── Device ──────────────────────────────────────────────────────

/** Each device state as a status word, from the one vocabulary. */
const TONE_STATUS: Record<DeviceTone, StatusKind> = {
  online: "done",
  updating: "working",
  attention: "needs-you",
  offline: "idle",
  checking: "working",
};

function sentenceCase(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function DeviceCardView({
  card,
  pullingProjectUid,
  onPullProject,
  onRequestPull,
  onOpened,
}: {
  card: DeviceCard;
  pullingProjectUid: string | null;
  onPullProject: (projectUid: string, projectName: string) => void;
  onRequestPull: (row: WorkspaceSyncView) => void;
  onOpened: () => void;
}) {
  // A reachable device is one you can act on, so it starts open;
  // everything else folds to its header. A click overrides either default
  // until the page remounts.
  const reachable = card.tone === "online" || card.tone === "attention";
  const [expandedOverride, setExpandedOverride] = useState<boolean | null>(null);
  const expanded = expandedOverride ?? reachable;
  const toggle = () => setExpandedOverride(!expanded);

  const rowCount = cardRowCount(card);
  const projectCount = card.projects.length;
  const target = card.host?.ssh_target ?? null;
  const meta = [
    card.host && !card.serverId
      ? "not synced yet"
      : `${rowCount} ${rowCount === 1 ? "workspace" : "workspaces"}`,
    card.serverId
      ? `${projectCount} ${projectCount === 1 ? "project" : "projects"}`
      : null,
    card.diskBytes !== null ? formatBytes(card.diskBytes) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  // A degraded device says what is wrong in place of its meta line — that
  // is the only thing worth reading about it.
  const problem = card.tone === "attention" && card.statusDetail ? card.statusDetail : null;

  return (
    <section aria-label={card.name} className="flex flex-col gap-1.5">
      <div
        className="flex min-h-11 items-center gap-3"
        data-device-card-header={card.remoteControlServing ? "serving" : "idle"}
      >
        <button
          type="button"
          onClick={toggle}
          aria-expanded={expanded}
          aria-label={`${expanded ? "Collapse" : "Expand"} ${card.name}`}
          className="group/device flex min-w-0 flex-1 items-center gap-3 rounded-sm text-left"
        >
          <span className="flex w-4 shrink-0 justify-center">
            <ChevronRight
              aria-hidden
              className={cn(
                "size-3.5 text-subtle-foreground transition-[transform,color] duration-150 group-hover/device:text-foreground",
                expanded && "rotate-90",
              )}
            />
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span data-device-name className="flex min-w-0 items-center gap-2.5">
              <span
                className={cn(
                  "truncate text-body",
                  reachable ? "font-semibold text-foreground" : "text-subtle-foreground",
                )}
              >
                {card.name}
              </span>
              <span title={card.statusDetail ?? undefined} className="flex min-w-0">
                <StatusIndicator
                  status={TONE_STATUS[card.tone]}
                  label={sentenceCase(card.statusLabel)}
                  showLabel
                  size="sm"
                  className={cn("text-label", card.tone === "offline" && "font-normal")}
                />
              </span>
            </span>
            <span
              className={cn(
                "truncate text-label",
                problem ? "text-muted-foreground" : "text-subtle-foreground",
              )}
            >
              {problem ?? (
                <>
                  {target && <span className="font-mono text-caption">{target}</span>}
                  {target && meta && " · "}
                  {meta}
                </>
              )}
            </span>
          </span>
        </button>

        {card.remoteControlServing && (
          <>
            <span className="hidden shrink-0 items-center gap-1.5 text-label text-muted-foreground sm:inline-flex">
              <Radio aria-hidden className="size-3.5" />
              Remote Control serving
            </span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              title="Opens the Remote Control client in your browser"
              onClick={() => void openUrl(HOSTED_CLIENT_URL)}
            >
              Connect
            </Button>
          </>
        )}
      </div>

      {expanded && rowCount > 0 && (
        <div data-device-projects className="flex flex-col gap-1 pl-7">
          {card.projects.map((project, index) => (
            <ProjectCluster
              key={project.key}
              card={card}
              project={project}
              initiallyExpanded={index === 0}
              pulling={
                project.projectUid !== null &&
                pullingProjectUid === project.projectUid
              }
              onPullProject={onPullProject}
              onRequestPull={onRequestPull}
              onOpened={onOpened}
            />
          ))}
        </div>
      )}
      {expanded && rowCount === 0 && card.host && card.serverId && (
        <p className="pl-7 text-label text-subtle-foreground">
          Nothing on {card.name} yet — push a workspace here from its menu in
          the sidebar.
        </p>
      )}
    </section>
  );
}

// ── Project cluster ─────────────────────────────────────────────

function ProjectCluster({
  card,
  project,
  initiallyExpanded,
  pulling,
  onPullProject,
  onRequestPull,
  onOpened,
}: {
  card: DeviceCard;
  project: DeviceProject;
  initiallyExpanded: boolean;
  pulling: boolean;
  onPullProject: (projectUid: string, projectName: string) => void;
  onRequestPull: (row: WorkspaceSyncView) => void;
  onOpened: () => void;
}) {
  // The first project opens; the rest read as one-line headers until clicked.
  const [expanded, setExpanded] = useState(initiallyExpanded);

  return (
    <div className="flex flex-col">
      <div data-device-project-header className="flex h-7.5 items-center gap-2">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className="flex h-7.5 min-w-0 flex-1 items-center gap-1.5 rounded-sm text-left text-label text-muted-foreground transition-colors duration-100 hover:text-foreground"
        >
          <ChevronRight
            aria-hidden
            className={cn(
              "size-3.5 shrink-0 text-subtle-foreground transition-transform duration-150",
              expanded && "rotate-90",
            )}
          />
          <span className="truncate font-semibold">{project.name}</span>
          <span className="tabular-nums text-subtle-foreground">{project.rows.length}</span>
        </button>
        {!isRemoteClient() && expanded && project.projectUid && (
          <Button
            type="button"
            variant="secondary"
            size="xs"
            disabled={pulling}
            onClick={() => onPullProject(project.projectUid!, project.name)}
            title="Pull this project's repo root and all its worktrees to this device"
          >
            {pulling ? (
              <Spinner className="size-3" aria-hidden />
            ) : (
              <ArrowDownToLine aria-hidden />
            )}
            Pull project
          </Button>
        )}
      </div>
      {expanded && (
        <ul className="flex flex-col">
          {project.rows.map((row) => (
            <WorkspaceRow
              key={row.sync.id}
              row={row}
              card={card}
              onRequestPull={onRequestPull}
              onOpened={onOpened}
            />
          ))}
        </ul>
      )}
    </div>
  );
}

// ── Workspace row ───────────────────────────────────────────────

function WorkspaceRow({
  row,
  card,
  onRequestPull,
  onOpened,
}: {
  row: DeviceRow;
  card: DeviceCard;
  onRequestPull: (row: WorkspaceSyncView) => void;
  onOpened: () => void;
}) {
  const { sync } = row;
  const [opening, setOpening] = useState(false);
  // Opening in place needs an SSH route, so only configured hosts offer it.
  const canOpenOnHost = card.host !== null;

  // A pull keyed on this row's server id is in flight. The row watches its
  // own key so an unrelated transfer never re-renders the whole page.
  const pullStartedAt = useAppStore((s) =>
    s.workspacePushPullInFlight === `pending-adopt-${sync.server_id}`
      ? s.workspacePushPullStartedAt
      : null,
  );
  const elapsedSec = useElapsedSeconds(pullStartedAt);

  const handleOpen = async () => {
    if (opening) return;
    setOpening(true);
    try {
      await runOpenOnHost(sync, card.name, onOpened);
    } finally {
      setOpening(false);
    }
  };

  const kindLabel =
    sync.workspace_kind === "main"
      ? "repo root"
      : sync.workspace_kind === "worktree"
        ? "worktree"
        : null;

  return (
    <li
      className="group/row flex h-8 items-center gap-2.5 rounded-control pl-5 pr-2 transition-colors duration-100 hover:bg-sel"
      data-device-sync-row
    >
      <span className="min-w-0 shrink truncate text-body-sm font-medium text-foreground">
        {sync.title}
      </span>
      {kindLabel && (
        <span className="shrink-0 text-caption text-subtle-foreground">{kindLabel}</span>
      )}
      {row.divergedLabel && (
        <span
          title={`Same branch has different commits on ${row.divergedLabel}`}
          className="flex shrink-0 items-center gap-1 text-caption font-semibold text-foreground"
        >
          <GitCompareArrows aria-hidden className="size-3" />
          Diverged
        </span>
      )}
      <span data-device-branch className="min-w-0 flex-1 truncate text-right font-mono text-caption text-subtle-foreground">
        {sync.git_branch ?? ""}
      </span>
      {pullStartedAt !== null ? (
        <span className="flex shrink-0 items-center gap-1.5 text-label font-medium text-foreground">
          <StatusSymbol status="working" size="sm" labelled={false} />
          Pulling
          {elapsedSec !== null && (
            <span className="font-normal tabular-nums text-subtle-foreground">{elapsedSec}s</span>
          )}
        </span>
      ) : !isRemoteClient() && (
        // Revealed on hover or focus, so a long list is not a column of
        // repeated buttons; always shown where there is no hover.
        <span className="flex shrink-0 items-center opacity-0 transition-opacity duration-100 group-hover/row:opacity-100 group-focus-within/row:opacity-100 pointer-coarse:opacity-100">
          {canOpenOnHost && (
            <Button
              type="button"
              variant="secondary"
              size="xs"
              disabled={opening}
              onClick={() => void handleOpen()}
            >
              {opening ? <Spinner className="size-3" aria-hidden /> : `Open on ${card.name}`}
            </Button>
          )}
          <Button
            type="button"
            variant="ghost"
            size="xs"
            onClick={() => onRequestPull(sync)}
          >
            Pull here
          </Button>
        </span>
      )}
    </li>
  );
}

// ── Add device / empty state ────────────────────────────────────

function AddDeviceRow({ onClick }: { onClick: () => void }) {
  return (
    <Button
      type="button"
      variant="outline"
      title="Opens Settings, Hosts"
      className="self-start"
      onClick={onClick}
    >
      <Plus aria-hidden />
      Add device
    </Button>
  );
}

function EmptyDevices() {
  return (
    <Empty className="px-6">
      <EmptyTitle>No devices yet</EmptyTitle>
      <EmptyDescription>
        {isRemoteClient()
          ? "Open Settings → Connections on your desktop to add one."
          : "Add a device — your home desktop, an always-on box, or a cloud server — then push work to it from any workspace's menu."}
      </EmptyDescription>
    </Empty>
  );
}

// ── Glyphs ──────────────────────────────────────────────────────

function LaptopGlyph({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      aria-hidden
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      className={className}
    >
      <rect x="2.5" y="3" width="11" height="7" rx="1.2" />
      <path d="M1 12.5h14" />
    </svg>
  );
}
