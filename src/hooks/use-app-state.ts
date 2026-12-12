import { invoke } from "@tauri-apps/api/core";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { useEffect, useRef, useCallback } from "react";
import { getAppState } from "@/tauri/commands";
import { onAppStateChanged, onAppStateDelta, onAppStateRevision } from "@/tauri/events";
import { useAppStore, DELTA_REORDER_WINDOW_MS } from "@/stores/app-store";
import { useTauriEvent } from "./use-tauri-event";
import {
  isInteractionTraceEnabled,
  markOpenInteraction,
  markStartup,
} from "@/lib/perf/interaction-trace";
import type {
  AppStateSnapshot,
  RevisionedDelta,
  RevisionHeartbeat,
} from "@/tauri/types";

/**
 * Whether an incoming snapshot is the one that confirms the optimistic
 * selection, and so must bypass the emit debounce. Pure — exported for tests.
 */
export function confirmsPendingActivation(
  payload: Pick<AppStateSnapshot, "active_workspace_id">,
  pendingActiveWorkspaceId: string | null,
): boolean {
  return (
    pendingActiveWorkspaceId !== null &&
    payload.active_workspace_id === pendingActiveWorkspaceId
  );
}

// Desktop tabs are selected by the backend. The remote viewer keeps its
// own selection, so a change on the host isn't a navigation event there.
function changesVisibleTab(current: AppStateSnapshot | null, next: AppStateSnapshot): boolean {
  const id = next.active_workspace_id;
  if (!id || current?.active_workspace_id !== id || isRemoteClient()) return false;
  const before = current.workspaces.find(w => w.workspace_id === id);
  const after = next.workspaces.find(w => w.workspace_id === id);
  return !!before && !!after && before.active_tab_id !== after.active_tab_id;
}

/** Cheap cardinality only. Full payload bytes are computed on demand by the
 * copy-diagnostics report; serializing here would add a full-snapshot
 * JSON.stringify to the exact state-event/commit hot path being measured. */
function tracedPayloadMeta(payload: AppStateSnapshot): Record<string, number> | undefined {
  if (!isInteractionTraceEnabled()) return undefined;
  return { workspaceCount: payload.workspaces.length };
}

export function useAppStateInit(skip = false) {
  const remoteWorkspaceId = useAppStore((s) => s.remoteActiveWorkspaceId);
  const remoteBackend = useAppStore((s) => s.backendInstance);
  useEffect(() => {
    if (skip || !isRemoteClient() || !remoteWorkspaceId) return;
    void invoke("touch_workspace", { workspaceId: remoteWorkspaceId }).catch(console.error);
  }, [skip, remoteWorkspaceId, remoteBackend]);

  const setAppState = useAppStore((s) => s.setAppState);
  const applyAppStateDelta = useAppStore((s) => s.applyAppStateDelta);
  const resyncRequestId = useAppStore((s) => s.resyncRequestId);
  const gapWindowId = useAppStore((s) => s.gapWindowId);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingCommitRef = useRef<{ payload: AppStateSnapshot; commit: () => void } | null>(null);

  useEffect(() => () => {
    if (debounceRef.current !== null) clearTimeout(debounceRef.current);
    debounceRef.current = null;
    pendingCommitRef.current = null;
  }, [skip]);

  // Run a snapshot that is still sitting in the coalescing window, now.
  //
  // It was delivered BEFORE whatever prompted the flush and carries a lower
  // revision, so committing it afterwards would leave `lastSeenRevision`
  // behind the stream and make the next delta look like a gap. The debounce
  // is a render-cost optimization; it must never reorder the revision stream.
  const flushPendingSnapshot = useCallback(() => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    const pending = pendingCommitRef.current;
    pendingCommitRef.current = null;
    pending?.commit();
  }, []);

  // Deltas and heartbeats require a baseline. Keep trying after a transient
  // startup failure until the fetch or a pushed snapshot supplies one.
  useEffect(() => {
    if (skip) return;
    let cancelled = false;
    let receivedSnapshot = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Sign-out retains the old workspace. Only a full snapshot accepted during
    // this session completes startup, whether it was fetched or pushed.
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.fullSnapshotCount === previous.fullSnapshotCount || !state.appState) return;
      receivedSnapshot = true;
      unsubscribe();
      clearTimeout(timer);
      markStartup("initial-snapshot-ready", tracedPayloadMeta(state.appState));
    });
    const fetchInitial = async (retryDelay: number) => {
      try {
        const snapshot = await getAppState();
        // An unrevisioned reply cannot be ordered against a snapshot already received.
        if (cancelled || (!snapshot.snapshot_revision && receivedSnapshot)) return;
        setAppState(snapshot, receivedSnapshot ? undefined : "bootstrap");
      } catch (err) {
        if (cancelled || receivedSnapshot) return;
        console.error("Failed to fetch app state:", err);
      }
      if (!receivedSnapshot && !cancelled) {
        timer = setTimeout(() => void fetchInitial(Math.min(retryDelay * 2, 30_000)), retryDelay);
      }
    };
    void fetchInitial(1_000);
    return () => {
      cancelled = true;
      unsubscribe();
      clearTimeout(timer);
    };
  }, [setAppState, skip]);

  // Subscribe to state changes with a 16ms debounce. The backend already
  // coalesces app-state mutations, so the previous full-snapshot
  // JSON.stringify dedup was paying a multi-KB serialize cost on every
  // tick to catch the rare identical-payload case. Dropping it lets
  // Zustand's selector-level reference equality at the component layer
  // handle no-op fan-out — workspace state can grow with each opened
  // surface/pane/session, so the stringify scaled with usage and was
  // a real freeze contributor under sustained backend churn.
  //
  // Reference stability is now restored *without* stringifying: `setAppState`
  // (src/stores/app-store.ts) runs `shareStructural(prev, next)`, a single
  // O(n) structural-sharing walk that allocates no strings and reuses prev
  // references for every unchanged subtree. Background snapshots share a
  // 16 ms coalescing window.
  //
  // The two `markOpenInteraction` calls are the delivery/commit boundary of an
  // in-flight interaction trace.
  // They are no-ops unless a trace is open, and scoping them to the snapshot's
  // own `active_workspace_id` keeps an unrelated streaming emit from claiming
  // the stamp.
  //
  // Apply workspace confirmations and changes to the visible tab immediately.
  // A stream of background updates can otherwise reset the timer indefinitely.
  const handleStateChanged = useCallback(
    (payload: AppStateSnapshot) => {
      // The store can only reject snapshots older than a committed revision.
      // A late tab selection must not supersede a newer one still in the timer.
      const queued = pendingCommitRef.current?.payload;
      if (
        queued?.snapshot_revision &&
        payload.snapshot_revision &&
        queued.snapshot_instance === payload.snapshot_instance &&
        queued.snapshot_revision > payload.snapshot_revision
      ) {
        return;
      }
      const target = payload.active_workspace_id ?? undefined;
      markOpenInteraction("snapshot-received", {
        target,
        meta: tracedPayloadMeta(payload),
      });
      const commit = () => {
        debounceRef.current = null;
        pendingCommitRef.current = null;
        setAppState(payload);
        // Stamp with what actually committed, not what the payload said: a
        // buffered `active_workspace` delta drained on top of this snapshot
        // moves the active id past the payload's own, and the trace waiting
        // on that target closes here — there is no later message for it.
        const committedTarget =
          useAppStore.getState().appState?.active_workspace_id ?? target;
        markOpenInteraction("state-committed", { target: committedTarget });
      };
      if (debounceRef.current) {
        clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
      const { appState, pendingActiveWorkspaceId } = useAppStore.getState();
      if (
        confirmsPendingActivation(payload, pendingActiveWorkspaceId) ||
        (pendingActiveWorkspaceId === null && changesVisibleTab(appState, payload))
      ) {
        commit();
        return;
      }
      pendingCommitRef.current = { payload, commit };
      debounceRef.current = setTimeout(commit, 16);
    },
    [setAppState],
  );

  // Deltas bypass the debounce: they are a few hundred bytes and touch one
  // domain, so the coalescing window would only add latency to a change the
  // renderer can absorb in a single targeted commit.
  //
  // An `active_workspace` delta is the activation's confirming message —
  // the same role the full snapshot used to play — so it carries the same
  // two trace marks. `snapshot-received` is the phase name the trace schema
  // keys its `state-event` / `commit` spans on; it now means "the confirming
  // state event", whatever its vehicle. `state-committed` is stamped only if
  // the store actually advanced past this revision: a delta that had to be
  // buffered behind a reorder gap has not committed yet, and whichever
  // snapshot or delta later drains it stamps the close instead.
  const handleDelta = useCallback(
    (payload: RevisionedDelta) => {
      flushPendingSnapshot();
      const activation =
        payload.delta.domain === "active_workspace" ? payload.delta : null;
      if (activation !== null) {
        markOpenInteraction("snapshot-received", {
          target: activation.workspace_id,
          meta: isInteractionTraceEnabled() ? { delta: true } : undefined,
        });
      }
      applyAppStateDelta(payload.revision, payload.delta, payload.instance);
      if (
        activation !== null &&
        useAppStore.getState().lastSeenRevision >= payload.revision
      ) {
        markOpenInteraction("state-committed", { target: activation.workspace_id });
      }
    },
    [applyAppStateDelta, flushPendingSnapshot],
  );

  // The heartbeat carries no state — only "the backend is at revision N". If
  // we are behind it, an emit never reached us (a dropped event, or a mutation
  // path that stamped without emitting) and only a full snapshot can say by
  // how much.
  const handleRevision = useCallback(
    (payload: RevisionHeartbeat) => {
      flushPendingSnapshot();
      const { appState, lastSeenRevision, backendInstance, requestResync } =
        useAppStore.getState();
      if (appState === null) return; // the boot fetch is the baseline
      // A heartbeat from a DIFFERENT backend process means the counter
      // restarted, so `payload.revision > lastSeenRevision` is the wrong
      // question — after a restart it is almost always false, which is
      // precisely why a reconnected page used to sit frozen with a heartbeat
      // arriving every minute and never triggering the resync that would have
      // healed it. Any instance change is a resync, whatever the numbers say.
      if (
        payload.instance &&
        backendInstance !== null &&
        backendInstance !== payload.instance
      ) {
        requestResync();
        return;
      }
      if (payload.revision > lastSeenRevision) requestResync();
    },
    [flushPendingSnapshot],
  );

  // One timer per reorder window. `gapWindowId` is non-zero only while a delta
  // is waiting on a revision that has not arrived; it keeps its value while the
  // window stays open (so the window is measured from the first out-of-order
  // delta, not restarted by each one) and returns to 0 the moment the buffer
  // drains — which unmounts this timer without it ever firing. When it does
  // fire, the missing revision never came and the gap is real.
  useEffect(() => {
    if (skip || gapWindowId === 0) return;
    const timer = setTimeout(() => {
      useAppStore.getState().expireGapWindow(gapWindowId);
    }, DELTA_REORDER_WINDOW_MS);
    return () => clearTimeout(timer);
  }, [gapWindowId, skip]);

  // Single-flight full resync. `resyncRequestId` only moves when the store
  // opens a resync window (gap or heartbeat-behind), and `endResync` closes it
  // whether the fetch resolved or rejected — a rejected one must not wedge the
  // delta path permanently shut.
  useEffect(() => {
    if (skip || resyncRequestId === 0) return;
    let cancelled = false;
    const endOwnedResync = () => {
      const state = useAppStore.getState();
      if (state.resyncRequestId === resyncRequestId) state.endResync();
    };
    getAppState()
      .then((snapshot) => {
        if (!cancelled) setAppState(snapshot);
      })
      .catch((err) => console.error("Failed to resync app state:", err))
      .finally(() => {
        if (!cancelled) endOwnedResync();
      });
    return () => {
      cancelled = true;
      // A retired fetch no longer owns the baseline. Release its window so
      // a resumed listener can retry, without closing a newer request's window.
      endOwnedResync();
    };
  }, [resyncRequestId, setAppState, skip]);

  useTauriEvent(onAppStateChanged, handleStateChanged, [handleStateChanged], !skip);
  useTauriEvent(onAppStateDelta, handleDelta, [handleDelta], !skip);
  useTauriEvent(onAppStateRevision, handleRevision, [handleRevision], !skip);
}
