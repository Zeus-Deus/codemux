import { projectRemotePanes } from "@/remote/pane-selection";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { loadRemoteWorkspace, saveRemoteWorkspace } from "@/remote/client-view";
import { useMemo } from "react";
import { create } from "zustand";
import type {
  ActiveWorkspaceDelta,
  AppStateDelta,
  AppStateSnapshot,
  PaneNodeSnapshot,
  WorkspaceSnapshot,
} from "@/tauri/types";
import { basename, tailSegments, segmentCount } from "@/lib/path";
import { shareStructural } from "@/lib/structural-share";
import type { HostView } from "@/tauri/commands";

interface AppStore {
  appState: AppStateSnapshot | null;
  fullSnapshotCount: number;
  remoteActiveWorkspaceId: string | null;
  setRemoteActiveWorkspace: (workspaceId: string) => void;
  /** Cached `$HOME` string from the `get_home_dir` Tauri call. Null
   *  until hydrated at App mount. Consumers (project-group selector,
   *  lazy-draft home detection) should treat null as "not yet known"
   *  and fall back to today's path-basename grouping. */
  homeDir: string | null;
  workspacePushPullInFlight: string | null;
  workspacePushPullStartedAt: number | null;
  workspacePushPullError: { title: string; at: number } | null;
  pendingActiveWorkspaceId: string | null;
  pendingActivationAt: number | null;
  lastSeenRevision: number;
  backendInstance: string | null;
  resyncInFlight: boolean;
  resyncRequestId: number;
  deltaBuffer: Map<number, AppStateDelta>;
  gapWindowId: number;
  expireGapWindow: (windowId: number) => void;
  setAppState: (snapshot: AppStateSnapshot, mode?: "bootstrap") => void;
  applyAppStateDelta: (
    revision: number,
    delta: AppStateDelta,
    instance?: string,
  ) => void;
  requestResync: () => void;
  endResync: () => void;
  setHomeDir: (homeDir: string) => void;
  setWorkspacePushPullInFlight: (workspaceId: string | null) => void;
  setWorkspacePushPullError: (title: string | null) => void;
  beginPendingActivation: (workspaceId: string) => void;
  clearPendingActivation: (workspaceId?: string) => void;
}

export function applyDeltaToSnapshot(
  snapshot: AppStateSnapshot,
  delta: AppStateDelta,
  revision: number,
): AppStateSnapshot {
  switch (delta.domain) {
    case "workspace_git": {
      const index = snapshot.workspaces.findIndex(
        (w) => w.workspace_id === delta.workspace_id,
      );
      if (index === -1) return snapshot;
      const workspace = snapshot.workspaces[index];
      const git = delta.git;
      const unchanged =
        (workspace.is_git ?? true) === git.is_git &&
        workspace.git_branch === git.git_branch &&
        workspace.git_ahead === git.git_ahead &&
        workspace.git_behind === git.git_behind &&
        workspace.git_additions === git.git_additions &&
        workspace.git_deletions === git.git_deletions &&
        workspace.git_changed_files === git.git_changed_files;
      if (unchanged) return snapshot;
      const workspaces = snapshot.workspaces.slice();
      workspaces[index] = { ...workspace, ...git };
      return { ...snapshot, workspaces, snapshot_revision: revision };
    }
    case "detected_ports":
      // The backend change-gates this domain, so a deep compare here would
      // only duplicate that gate; the identity check covers re-application.
      if (snapshot.detected_ports === delta.ports) return snapshot;
      return { ...snapshot, detected_ports: delta.ports, snapshot_revision: revision };
    case "pane_status": {
      const current = snapshot.pane_statuses[delta.pane_id];
      if (delta.status === null) {
        if (current === undefined) return snapshot;
        const pane_statuses = { ...snapshot.pane_statuses };
        delete pane_statuses[delta.pane_id];
        return { ...snapshot, pane_statuses, snapshot_revision: revision };
      }
      if (current === delta.status) return snapshot;
      return {
        ...snapshot,
        pane_statuses: { ...snapshot.pane_statuses, [delta.pane_id]: delta.status },
        snapshot_revision: revision,
      };
    }
    case "active_workspace":
      return applyActiveWorkspaceDelta(snapshot, delta, revision);
    default:
      return snapshot;
  }
}

function applyActiveWorkspaceDelta(
  snapshot: AppStateSnapshot,
  delta: ActiveWorkspaceDelta,
  revision: number,
): AppStateSnapshot {
  const targetIndex = snapshot.workspaces.findIndex(
    (w) => w.workspace_id === delta.workspace_id,
  );
  if (targetIndex === -1) return snapshot;

  let workspaces: WorkspaceSnapshot[] | null = null;
  const patchWorkspace = (
    index: number,
    patch: Partial<WorkspaceSnapshot>,
  ): void => {
    const current = (workspaces ?? snapshot.workspaces)[index];
    let changed = false;
    for (const key of Object.keys(patch) as (keyof WorkspaceSnapshot)[]) {
      if (current[key] !== patch[key]) {
        changed = true;
        break;
      }
    }
    if (!changed) return;
    workspaces ??= snapshot.workspaces.slice();
    workspaces[index] = { ...current, ...patch };
  };

  patchWorkspace(targetIndex, {
    last_visited_at: delta.last_visited_at,
    notification_count: 0,
  });
  if (
    delta.previous_workspace_id !== null &&
    delta.previous_workspace_id !== delta.workspace_id &&
    delta.previous_last_visited_at !== null
  ) {
    const previousIndex = snapshot.workspaces.findIndex(
      (w) => w.workspace_id === delta.previous_workspace_id,
    );
    if (previousIndex !== -1) {
      patchWorkspace(previousIndex, {
        last_visited_at: delta.previous_last_visited_at,
      });
    }
  }

  let pane_statuses: AppStateSnapshot["pane_statuses"] | null = null;
  for (const paneId of delta.cleared_review_pane_ids) {
    if ((pane_statuses ?? snapshot.pane_statuses)[paneId] === undefined) continue;
    pane_statuses ??= { ...snapshot.pane_statuses };
    delete pane_statuses[paneId];
  }

  let notifications: AppStateSnapshot["notifications"] | null = null;
  snapshot.notifications.forEach((n, i) => {
    if (n.workspace_id !== delta.workspace_id || n.read) return;
    notifications ??= snapshot.notifications.slice();
    notifications[i] = { ...n, read: true };
  });

  const activeChanged = snapshot.active_workspace_id !== delta.workspace_id;
  if (
    !activeChanged &&
    workspaces === null &&
    pane_statuses === null &&
    notifications === null
  ) {
    return snapshot;
  }
  return {
    ...snapshot,
    active_workspace_id: delta.workspace_id,
    ...(workspaces !== null ? { workspaces } : null),
    ...(pane_statuses !== null ? { pane_statuses } : null),
    ...(notifications !== null ? { notifications } : null),
    snapshot_revision: revision,
  };
}

export const DELTA_REORDER_WINDOW_MS = 100;

export const DELTA_BUFFER_LIMIT = 64;

const EMPTY_DELTA_BUFFER: Map<number, AppStateDelta> = new Map();

let gapWindowSeq = 0;

/**
 * Apply every buffered delta that continues the sequence from
 * `lastSeenRevision`, in revision order, and report what is left.
 *
 * Contiguity is deliberate. `lastSeenRevision` means "everything up to here has
 * been applied"; skipping a revision because its neighbours happen to be
 * buffered would break that invariant silently — the domains are absolute
 * writes, but a skipped revision may belong to a *different* domain, and
 * nothing would ever notice it was missed. Leftovers keep the window open
 * instead, which converges on a resync.
 *
 * Pure — exported for unit tests.
 */
export function drainDeltaBuffer(
  appState: AppStateSnapshot,
  lastSeenRevision: number,
  buffer: Map<number, AppStateDelta>,
): {
  appState: AppStateSnapshot;
  lastSeenRevision: number;
  buffer: Map<number, AppStateDelta>;
} {
  if (buffer.size === 0) return { appState, lastSeenRevision, buffer };
  let next = appState;
  let revision = lastSeenRevision;
  let remaining: Map<number, AppStateDelta> | null = null;
  for (;;) {
    const delta = buffer.get(revision + 1);
    if (delta === undefined) break;
    remaining ??= new Map(buffer);
    revision += 1;
    remaining.delete(revision);
    next = applyDeltaToSnapshot(next, delta, revision);
  }
  if (remaining === null && hasStaleEntries(buffer, revision)) remaining = new Map(buffer);
  if (remaining !== null) {
    for (const buffered of remaining.keys()) {
      if (buffered <= revision) remaining.delete(buffered);
    }
  }
  const settled = remaining ?? buffer;
  return {
    appState: next,
    lastSeenRevision: revision,
    buffer: settled.size === 0 ? EMPTY_DELTA_BUFFER : settled,
  };
}

function bufferDelta(
  state: Pick<
    AppStore,
    "deltaBuffer" | "gapWindowId" | "resyncInFlight" | "resyncRequestId"
  >,
  revision: number,
  delta: AppStateDelta,
): Partial<AppStore> {
  if (state.deltaBuffer.size >= DELTA_BUFFER_LIMIT) {
    return {
      deltaBuffer: EMPTY_DELTA_BUFFER,
      gapWindowId: 0,
      ...(state.resyncInFlight
        ? null
        : { resyncInFlight: true, resyncRequestId: state.resyncRequestId + 1 }),
    };
  }
  const deltaBuffer = new Map(state.deltaBuffer);
  deltaBuffer.set(revision, delta);
  return {
    deltaBuffer,
    gapWindowId: state.resyncInFlight
      ? 0
      : state.gapWindowId !== 0
        ? state.gapWindowId
        : ++gapWindowSeq,
  };
}

function isRestartedBackend(
  instance: string | undefined,
  current: string | null,
): boolean {
  if (!instance) return false;
  return current !== null && current !== instance;
}

function hasStaleEntries(buffer: Map<number, AppStateDelta>, revision: number): boolean {
  for (const buffered of buffer.keys()) {
    if (buffered <= revision) return true;
  }
  return false;
}

const CLEAR_PENDING_ACTIVATION = {
  pendingActiveWorkspaceId: null,
  pendingActivationAt: null,
} as const;

export function confirmsPending(
  state: Pick<AppStore, "pendingActiveWorkspaceId">,
  next: Pick<AppStateSnapshot, "active_workspace_id">,
): boolean {
  return (
    !isRemoteClient() &&
    state.pendingActiveWorkspaceId !== null &&
    next.active_workspace_id === state.pendingActiveWorkspaceId
  );
}

function reconcileRemoteSelection(
  state: Pick<AppStore, "remoteActiveWorkspaceId">,
  next: AppStateSnapshot,
) {
  if (!isRemoteClient()) return {};
  const current = state.remoteActiveWorkspaceId ?? loadRemoteWorkspace();
  const exists = (id: string | null) => next.workspaces.some((w) => w.workspace_id === id);
  const id = exists(current)
    ? current!
    : state.remoteActiveWorkspaceId === null && exists(next.active_workspace_id)
      ? next.active_workspace_id
      : next.workspaces[0]?.workspace_id ?? "";
  if (id !== state.remoteActiveWorkspaceId) saveRemoteWorkspace(id);
  return { remoteActiveWorkspaceId: id };
}

export const useAppStore = create<AppStore>((set) => ({
  appState: null,
  fullSnapshotCount: 0,
  remoteActiveWorkspaceId: null,
  setRemoteActiveWorkspace: (workspaceId) => set((state) => {
    if (!state.appState?.workspaces.some((w) => w.workspace_id === workspaceId)) return state;
    saveRemoteWorkspace(workspaceId);
    return { remoteActiveWorkspaceId: workspaceId };
  }),
  homeDir: null,
  workspacePushPullInFlight: null,
  workspacePushPullStartedAt: null,
  workspacePushPullError: null,
  pendingActiveWorkspaceId: null,
  pendingActivationAt: null,
  lastSeenRevision: 0,
  backendInstance: null,
  resyncInFlight: false,
  resyncRequestId: 0,
  deltaBuffer: EMPTY_DELTA_BUFFER,
  gapWindowId: 0,
  setAppState: (snapshot, mode) =>
    set((state) => {
      const revision = snapshot.snapshot_revision ?? 0;
      const restarted = isRestartedBackend(
        snapshot.snapshot_instance,
        state.backendInstance,
      );
      if (restarted) {
        state = {
          ...state,
          lastSeenRevision: 0,
          deltaBuffer: EMPTY_DELTA_BUFFER,
          gapWindowId: 0,
        };
      }
      if (
        revision > 0 &&
        (revision < state.lastSeenRevision ||
          (revision === state.lastSeenRevision && mode !== "bootstrap"))
      ) return state;

      const shared = state.appState
        ? shareStructural(state.appState, snapshot)
        : snapshot;
      const baseline = revision > 0 ? revision : state.lastSeenRevision;
      const drained = drainDeltaBuffer(shared, baseline, state.deltaBuffer);
      const confirmed = confirmsPending(state, drained.appState);

      return {
        ...reconcileRemoteSelection(state, drained.appState),
        appState: projectRemotePanes(drained.appState),
        fullSnapshotCount: state.fullSnapshotCount + 1,
        lastSeenRevision: drained.lastSeenRevision,
        deltaBuffer: drained.buffer,
        ...(snapshot.snapshot_instance
          ? { backendInstance: snapshot.snapshot_instance }
          : null),
        gapWindowId:
          drained.buffer.size === 0
            ? 0
            : state.gapWindowId !== 0
              ? state.gapWindowId
              : ++gapWindowSeq,
        ...(confirmed ? CLEAR_PENDING_ACTIVATION : null),
      };
    }),
  applyAppStateDelta: (revision, delta, instance) =>
    set((state) => {
      if (state.appState === null) return state;
      if (isRestartedBackend(instance, state.backendInstance)) {
        return {
          lastSeenRevision: 0,
          deltaBuffer: EMPTY_DELTA_BUFFER,
          gapWindowId: 0,
          ...(state.resyncInFlight
            ? null
            : {
                resyncInFlight: true,
                resyncRequestId: state.resyncRequestId + 1,
              }),
        };
      }
      if (revision <= state.lastSeenRevision) return state;
      if (state.resyncInFlight) return bufferDelta(state, revision, delta);
      if (revision !== state.lastSeenRevision + 1) {
        return bufferDelta(state, revision, delta);
      }
      const applied = applyDeltaToSnapshot(state.appState, delta, revision);
      const drained = drainDeltaBuffer(applied, revision, state.deltaBuffer);
      const confirmed = confirmsPending(state, drained.appState);
      return {
        ...reconcileRemoteSelection(state, drained.appState),
        appState: projectRemotePanes(drained.appState),
        lastSeenRevision: drained.lastSeenRevision,
        deltaBuffer: drained.buffer,
        gapWindowId: drained.buffer.size === 0 ? 0 : state.gapWindowId,
        ...(confirmed ? CLEAR_PENDING_ACTIVATION : null),
      };
    }),
  expireGapWindow: (windowId) =>
    set((state) => {
      if (state.gapWindowId !== windowId) return state;
      if (state.resyncInFlight) return { gapWindowId: 0 };
      return {
        gapWindowId: 0,
        resyncInFlight: true,
        resyncRequestId: state.resyncRequestId + 1,
      };
    }),
  requestResync: () =>
    set((state) =>
      state.resyncInFlight
        ? state
        : {
            resyncInFlight: true,
            resyncRequestId: state.resyncRequestId + 1,
            gapWindowId: 0,
          },
    ),
  endResync: () =>
    set((state) => {
      if (!state.resyncInFlight) return state;
      if (state.deltaBuffer.size === 0 || state.appState === null) {
        return { resyncInFlight: false };
      }
      const drained = drainDeltaBuffer(
        state.appState,
        state.lastSeenRevision,
        state.deltaBuffer,
      );
      return {
        resyncInFlight: false,
        ...reconcileRemoteSelection(state, drained.appState),
        appState: projectRemotePanes(drained.appState),
        lastSeenRevision: drained.lastSeenRevision,
        deltaBuffer: drained.buffer,
        gapWindowId:
          drained.buffer.size === 0
            ? 0
            : state.gapWindowId !== 0
              ? state.gapWindowId
              : ++gapWindowSeq,
      };
    }),
  setHomeDir: (homeDir) => set({ homeDir }),
  beginPendingActivation: (workspaceId) =>
    set({
      pendingActiveWorkspaceId: workspaceId,
      pendingActivationAt: Date.now(),
    }),
  clearPendingActivation: (workspaceId) =>
    set((state) => {
      if (state.pendingActiveWorkspaceId === null) return state;
      if (workspaceId !== undefined && state.pendingActiveWorkspaceId !== workspaceId) {
        return state;
      }
      return { pendingActiveWorkspaceId: null, pendingActivationAt: null };
    }),
  setWorkspacePushPullInFlight: (workspaceId) =>
    set((state) => ({
      workspacePushPullInFlight: workspaceId,
      workspacePushPullStartedAt: workspaceId === null ? null : Date.now(),
      workspacePushPullError:
        workspaceId === null ? state.workspacePushPullError : null,
    })),
  setWorkspacePushPullError: (title) =>
    set({
      workspacePushPullError: title === null ? null : { title, at: Date.now() },
    }),
}));

/**
 * The workspace the UI should be showing: the optimistic pending selection
 * when there is one, otherwise whatever the last snapshot said.
 *
 * The pending id only wins while its workspace is present in the snapshot we
 * already hold — that is the whole optimistic-paint condition. All the data
 * the pane tree needs (surfaces, panes, session ids) is already in the
 * renderer, so the target can mount from local state in the click's own task;
 * a pending id we know nothing about (a freshly created workspace, a stale id
 * for a workspace that has since been closed) has nothing to paint and must
 * defer to the backend.
 *
 * Pure function of the store slice — safe inside a zustand selector, and
 * exported for unit tests.
 */
export function selectActiveWorkspaceId(s: {
  appState: AppStateSnapshot | null;
  pendingActiveWorkspaceId?: string | null;
  remoteActiveWorkspaceId?: string | null;
}): string | null {
  const pending = s.pendingActiveWorkspaceId ?? null;
  if (
    pending !== null &&
    s.appState?.workspaces.some((w) => w.workspace_id === pending)
  ) {
    return pending;
  }
  if (isRemoteClient()) return s.remoteActiveWorkspaceId ?? null;
  return s.appState?.active_workspace_id ?? null;
}

function selectActiveWorkspace(s: {
  appState: AppStateSnapshot | null;
  pendingActiveWorkspaceId?: string | null;
  remoteActiveWorkspaceId?: string | null;
}): WorkspaceSnapshot | null {
  if (!s.appState) return null;
  const id = selectActiveWorkspaceId(s);
  if (id === null) return null;
  return s.appState.workspaces.find((w) => w.workspace_id === id) ?? null;
}

export function useActiveWorkspace(): WorkspaceSnapshot | null {
  return useAppStore(selectActiveWorkspace);
}

export function useActiveWorkspaceId(): string | null {
  return useAppStore(selectActiveWorkspaceId);
}

export function useActiveWorkspaceCwd(): string | null {
  return useAppStore((s) => selectActiveWorkspace(s)?.cwd ?? null);
}

export function useActiveWorkspaceProjectRoot(): string | null {
  return useAppStore((s) => selectActiveWorkspace(s)?.project_root ?? null);
}

export function useHomeDir(): string | null {
  return useAppStore((s) => s.homeDir);
}

function collectTerminalSessions(
  node: PaneNodeSnapshot,
  workspaceId: string,
  out: Map<string, string>,
): void {
  if (node.kind === "terminal") {
    out.set(node.session_id, workspaceId);
    return;
  }
  if (node.kind === "split") {
    for (const child of node.children) {
      collectTerminalSessions(child, workspaceId, out);
    }
  }
}

export function buildSessionWorkspaceIndex(
  appState: AppStateSnapshot | null,
): Map<string, string> {
  const index = new Map<string, string>();
  if (!appState) return index;
  for (const ws of appState.workspaces) {
    for (const surface of ws.surfaces) {
      collectTerminalSessions(surface.root, ws.workspace_id, index);
    }
  }
  return index;
}

const sessionWorkspaceIndexCache = new WeakMap<
  AppStateSnapshot,
  Map<string, string>
>();

function getCachedSessionWorkspaceIndex(
  appState: AppStateSnapshot | null,
): Map<string, string> {
  if (!appState) return new Map();
  const cached = sessionWorkspaceIndexCache.get(appState);
  if (cached) return cached;
  const fresh = buildSessionWorkspaceIndex(appState);
  sessionWorkspaceIndexCache.set(appState, fresh);
  return fresh;
}

export function getSessionWorkspaceId(sessionId: string): string | null {
  const { appState } = useAppStore.getState();
  const index = getCachedSessionWorkspaceIndex(appState);
  return index.get(sessionId) ?? null;
}

export function useWorkspaceCwdForSession(sessionId: string): string | null {
  return useAppStore((s) => {
    if (!s.appState) return null;
    const workspaceId = getCachedSessionWorkspaceIndex(s.appState).get(
      sessionId,
    );
    if (!workspaceId) return null;
    return (
      s.appState.workspaces.find((w) => w.workspace_id === workspaceId)?.cwd ??
      null
    );
  });
}

function collectPaneIds(
  node: PaneNodeSnapshot,
  workspaceId: string,
  out: Map<string, string>,
): void {
  if (!out.has(node.pane_id)) out.set(node.pane_id, workspaceId);
  if (node.kind === "split") {
    for (const child of node.children) collectPaneIds(child, workspaceId, out);
  }
}

export function buildPaneWorkspaceIndex(
  appState: AppStateSnapshot | null,
): Map<string, string> {
  const index = new Map<string, string>();
  if (!appState) return index;
  for (const ws of appState.workspaces) {
    for (const surface of ws.surfaces) {
      collectPaneIds(surface.root, ws.workspace_id, index);
    }
  }
  return index;
}

const paneWorkspaceIndexCache = new WeakMap<
  AppStateSnapshot,
  Map<string, string>
>();

function getCachedPaneWorkspaceIndex(
  appState: AppStateSnapshot | null,
): Map<string, string> {
  if (!appState) return new Map();
  const cached = paneWorkspaceIndexCache.get(appState);
  if (cached) return cached;
  const fresh = buildPaneWorkspaceIndex(appState);
  paneWorkspaceIndexCache.set(appState, fresh);
  return fresh;
}

export function findWorkspaceIdForPane(
  state: { appState: AppStateSnapshot | null },
  paneId: string,
): string | null {
  if (!state.appState) return null;
  return getCachedPaneWorkspaceIndex(state.appState).get(paneId) ?? null;
}

export interface ProjectGroup {
  projectName: string;
  projectPath: string;
  workspaces: WorkspaceSnapshot[];
}

export function resolveProjectRoot(ws: {
  project_root?: string | null;
  cwd: string;
}): string {
  return ws.project_root || ws.cwd;
}

export function projectDisplayName(
  projectPath: string,
  homeDir: string | null,
): string {
  return homeDir !== null && projectPath === homeDir
    ? "Home"
    : basename(projectPath);
}

function groupHostId(workspaces: WorkspaceSnapshot[]): number | null | undefined {
  let hostId: number | null | undefined = undefined;
  for (const ws of workspaces) {
    const h = ws.host_id ?? null;
    if (hostId === undefined) hostId = h;
    else if (hostId !== h) return undefined;
  }
  return hostId;
}

export function groupWorkspacesByProject(
  workspaces: WorkspaceSnapshot[],
  homeDir: string | null,
  hostNameById?: ReadonlyMap<number, string> | null,
): ProjectGroup[] {
  const groups = new Map<string, { name: string; path: string; workspaces: WorkspaceSnapshot[] }>();

  for (const ws of workspaces) {
    const projectPath = resolveProjectRoot(ws);
    const projectName = projectDisplayName(projectPath, homeDir);

    if (!groups.has(projectPath)) {
      groups.set(projectPath, { name: projectName, path: projectPath, workspaces: [] });
    }
    groups.get(projectPath)!.workspaces.push(ws);
  }

  const result = Array.from(groups.values()).map((g) => ({
    projectName: g.name,
    projectPath: g.path,
    workspaces: g.workspaces,
  }));

  const byName = new Map<string, typeof result>();
  for (const g of result) {
    const list = byName.get(g.projectName);
    if (list) list.push(g);
    else byName.set(g.projectName, [g]);
  }

  for (const colliding of byName.values()) {
    if (colliding.length < 2) continue;

    for (const g of colliding) {
      const hostId = groupHostId(g.workspaces);
      const hostName = hostId != null ? hostNameById?.get(hostId) ?? null : null;
      if (hostName) g.projectName = `${g.projectName} · ${hostName}`;
    }

    const unique = (gs: typeof colliding) =>
      new Set(gs.map((g) => g.projectName)).size === gs.length;
    if (unique(colliding)) continue;

    const maxSegments = Math.max(...colliding.map((g) => segmentCount(g.projectPath)));
    for (let n = 2; n <= maxSegments; n++) {
      const tails = colliding.map((g) => tailSegments(g.projectPath, n));
      if (new Set(tails).size === colliding.length) {
        colliding.forEach((g, i) => {
          if (tails[i].includes("/")) g.projectName = tails[i];
        });
        break;
      }
    }
  }

  return result;
}

export function useProjectGroupedWorkspaces(
  workspaces: WorkspaceSnapshot[],
  homeDir: string | null,
  hosts?: HostView[],
): ProjectGroup[] {
  return useMemo(() => {
    const hostNameById = hosts
      ? new Map(hosts.map((h) => [h.id, h.name] as const))
      : null;
    return groupWorkspacesByProject(workspaces, homeDir, hostNameById);
  }, [workspaces, homeDir, hosts]);
}
