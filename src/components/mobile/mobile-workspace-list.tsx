import { LegendList, type LegendListRef } from "@legendapp/list/react";
import { useLayoutEffect, useMemo, useRef } from "react";
import { AlarmClockOff, CheckCheck, CircleX, Paperclip, Pin, Search, SquarePen, Undo2, X } from "lucide-react";
import { isSnoozeable } from "@/components/layout/inbox-lifecycle-rules";
import {
  buildSidebarDraftCatalog,
  useUnsentDraftRows,
  type SidebarDraftRowData,
} from "@/components/layout/sidebar-draft-block";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { ProjectTag } from "@/components/ui/project-tag";
import { basename } from "@/lib/path";
import {
  getWorkspaceStatus,
  STATUS_DOT_CLASS,
  STATUS_LABEL,
  STATUS_TEXT_CLASS,
} from "@/lib/pane-status";
import { cn } from "@/lib/utils";
import { useAppStore, useHomeDir, useProjectGroupedWorkspaces } from "@/stores/app-store";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import { useHostsStore } from "@/stores/hosts-store";
import { useMobileNavigationStore } from "@/stores/mobile-navigation-store";
import { selectSidebarShowGitStats, useSettingsStore } from "@/stores/settings-store";
import { useSidebarInboxStore } from "@/stores/sidebar-inbox-store";
import type { WorkspaceSnapshot } from "@/tauri/types";
import { MobileInstall } from "./mobile-install";

const filters = [
  ["all", "All"],
  ["attention", "Needs you"],
  ["working", "Working"],
  ["settled", "Settled"],
] as const;

const NO_WORKSPACES: WorkspaceSnapshot[] = [];

export function MobileWorkspaceList({
  onOpen,
  onCreate,
  onInstall,
}: {
  onOpen: (id: string) => void;
  onCreate: () => void;
  onInstall: () => void;
}) {
  const workspaces = useAppStore((s) => s.appState?.workspaces);
  const statuses = useAppStore((s) => s.appState?.pane_statuses);
  const homeDir = useHomeDir();
  // Only project drafts need the sidebar's project and host name lookup.
  const needsProjects = useChatDraftStore((s) =>
    Object.values(s.draftsById).some((draft) => draft.target.kind !== "home"),
  );
  const hosts = useHostsStore((s) => needsProjects ? s.hosts : undefined);
  const groups = useProjectGroupedWorkspaces(needsProjects && workspaces ? workspaces : NO_WORKSPACES, homeDir, hosts);
  const catalog = useMemo(() => buildSidebarDraftCatalog(groups, homeDir), [groups, homeDir]);
  const drafts = useUnsentDraftRows(catalog);
  const { confirm, dialog } = useConfirm();
  const settled = useSidebarInboxStore((s) => s.settled);
  const snoozed = useSidebarInboxStore((s) => s.snoozed);
  const showStats = useSettingsStore(selectSidebarShowGitStats);
  const filter = useMobileNavigationStore((s) => s.filter);
  const activeFilter = filter !== "all" && filters.find(([id]) => id === filter)?.[1];
  const search = useMobileNavigationStore((s) => s.search);
  const list = useRef<LegendListRef>(null);
  const initialOffset = useRef(useMobileNavigationStore.getState().scrollTop);
  const previous = useRef({ search, filter });
  const input = useRef<HTMLInputElement>(null);

  // The list unmounts while reading a chat. Save once on departure so a
  // long scroll never re-renders the shell or competes with the transcript.
  useLayoutEffect(() => {
    const node = list.current?.getScrollableNode();
    return () => {
      if (node) useMobileNavigationStore.setState({ scrollTop: node.scrollTop });
    };
  }, []);
  useLayoutEffect(() => {
    if (previous.current.search === search && previous.current.filter === filter) return;
    previous.current = { search, filter };
    list.current?.scrollToOffset({ offset: 0, animated: false });
  }, [search, filter]);

  const query = search.trim().toLowerCase();
  const rows = useMemo(() => {
    const settledIds = new Set(settled.map((s) => s.id));
    const snoozedIds = new Set(snoozed.map((s) => s.id));
    return (workspaces ?? []).map((w) => {
      const path = w.project_root ?? w.cwd;
      const live = getWorkspaceStatus(w.surfaces, statuses ?? {});
      const canSettle = w.pinned_at == null && isSnoozeable(live);
      const isSettled = canSettle && settledIds.has(w.workspace_id);
      const isSnoozed = canSettle && snoozedIds.has(w.workspace_id);
      const status = isSettled || isSnoozed ? null : live;
      const working = status === "working" || status === "monitoring";
      const files = showStats ? w.git_changed_files : 0;
      const rank = status === "permission" ? 0 : status === "review" ? 1 : isSettled || isSnoozed ? 3 : 2;
      return { w, path, status, rank, working, canSettle, isSettled, isSnoozed, files };
    }).sort((a, b) => a.rank - b.rank || Number(!!b.w.pinned_at) - Number(!!a.w.pinned_at));
  }, [workspaces, statuses, settled, snoozed, showStats]);
  const matches = useMemo(() => {
    const unsent = filter !== "all" ? [] : drafts.filter(({ preview, project }) =>
      !query || `${preview} ${project.name} ${project.path ?? ""}`.toLowerCase().includes(query),
    );
    const results = rows.filter(({ w, path, rank, working, isSettled, isSnoozed }) =>
      (filter === "all" || (filter === "attention" && rank < 2) ||
        (filter === "working" && working) || (filter === "settled" && (isSettled || isSnoozed))) &&
      (!query || `${w.title} ${path} ${w.git_branch ?? ""}`.toLowerCase().includes(query)),
    );
    return [...unsent, ...results];
  }, [drafts, rows, query, filter]);

  const discard = async (item: SidebarDraftRowData) => {
    if (await confirm({
      title: "Discard this draft?",
      description: `The unsent message and its attachments in ${item.project.name} will be lost.`,
      confirmLabel: "Discard draft",
      cancelLabel: "Keep draft",
      destructive: true,
    })) {
      useChatDraftStore.getState().discardDraft(item.draftId);
    }
  };

  return (
    <div className="mobile-list-page">
      <div className="mobile-search">
        <Search size={18} aria-hidden />
        {activeFilter && (
          <button
            className="mobile-search-filter"
            aria-label={`Clear ${activeFilter} filter`}
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => useMobileNavigationStore.setState({ filter: "all" })}
          >
            <span>{activeFilter}<X size={14} aria-hidden /></span>
          </button>
        )}
        <input
          ref={input}
          aria-label="Search workspaces"
          placeholder="Search workspaces"
          enterKeyHint="search"
          autoCorrect="off"
          autoCapitalize="none"
          spellCheck={false}
          value={search}
          onChange={(e) => useMobileNavigationStore.setState({ search: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur();
          }}
        />
        {search && (
          <button
            aria-label="Clear search"
            onPointerDown={(e) => e.preventDefault()}
            onClick={() => {
              useMobileNavigationStore.setState({ search: "" });
              input.current?.focus({ preventScroll: true });
            }}
          >
            <CircleX size={18} />
          </button>
        )}
      </div>
      <div className="mobile-filters" role="group" aria-label="Filter workspaces">
        {filters.map(([id, label]) => (
          <button
            key={id}
            aria-pressed={filter === id}
            onClick={() => useMobileNavigationStore.setState({ filter: id })}
          >
            {label}
          </button>
        ))}
      </div>
      <LegendList
        ref={list}
        role="main"
        className="mobile-home"
        data={matches}
        // Filtering reuses row objects but changes their accessible position and count.
        extraData={matches}
        keyExtractor={(item) => "draftId" in item ? `draft:${item.draftId}` : item.w.workspace_id}
        estimatedItemSize={70}
        estimatedListSize={{ height: window.innerHeight, width: window.innerWidth }}
        initialScrollOffset={initialOffset.current || undefined}
        recycleItems={false}
        renderItem={({ item, index }) => {
          if ("draftId" in item) return (
            <article
              className="mobile-workspace"
              data-divider={index > 0 || undefined}
              aria-posinset={index + 1}
              aria-setsize={matches.length}
            >
              <button
                className="mobile-workspace-open"
                onClick={() => {
                  useChatDraftStore.getState().setActiveDraft(item.draftId);
                  useMobileNavigationStore.getState().setHome(false);
                }}
              >
                <span className="mobile-draft-icon" aria-hidden><SquarePen size={19} /></span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{item.preview}</span>
                  <span className="mobile-project-meta text-muted-foreground">
                    <span className="text-status-working">Draft</span>
                    <span> · </span>
                    <span className="truncate">{item.project.name}</span>
                    {item.attachmentCount > 0 && (
                      <span className="ml-2 flex items-center gap-1">
                        <Paperclip size={13} aria-label="Attachments" />{item.attachmentCount}
                      </span>
                    )}
                  </span>
                </span>
              </button>
              <button
                className="mobile-settle"
                aria-label={`Discard draft ${item.preview}`}
                onClick={() => void discard(item)}
              >
                <X size={18} />
              </button>
            </article>
          );
          const { w, path, status, isSettled, isSnoozed, canSettle, files } = item;
          const project = basename(path);
          const action = isSnoozed ? "Wake" : isSettled ? "Unsettle" : "Settle";
          return (
            <article
              className="mobile-workspace"
              data-divider={index > 0 || undefined}
              aria-posinset={index + 1}
              aria-setsize={matches.length}
            >
              <button className="mobile-workspace-open" onClick={() => onOpen(w.workspace_id)}>
                <span className="mobile-project-icon" aria-hidden>
                  <ProjectTag name={project} />
                  {status && <span className={cn("mobile-project-status", STATUS_DOT_CLASS[status])} />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-1.5 font-medium">
                    <span className="truncate">{w.title}</span>
                    {!!w.pinned_at && <Pin size={13} className="shrink-0 text-muted-foreground" aria-label="Pinned" />}
                  </span>
                  <span className="mobile-project-meta text-muted-foreground">
                    <span className="truncate">{project}</span>
                    <span> · </span>
                    <span className={status ? STATUS_TEXT_CLASS[status] : undefined}>
                      {status ? STATUS_LABEL[status] : isSnoozed ? "Snoozed" : isSettled ? "Settled" : "Ready"}
                    </span>
                    {files > 0 && (
                      <span className="truncate"> · {files} {files === 1 ? "file" : "files"}</span>
                    )}
                  </span>
                </span>
              </button>
              {canSettle && (
                <button
                  className="mobile-settle"
                  title={action}
                  aria-label={`${action} ${w.title}`}
                  onClick={() => {
                    const inbox = useSidebarInboxStore.getState();
                    if (isSnoozed) inbox.unsnooze(w.workspace_id, "user");
                    else if (isSettled) inbox.unsettle(w.workspace_id, "user");
                    else inbox.settle(w.workspace_id, w.last_active_at ?? undefined);
                  }}
                >
                  {isSnoozed ? <AlarmClockOff size={17} /> : isSettled ? <Undo2 size={17} /> : <CheckCheck size={18} />}
                </button>
              )}
            </article>
          );
        }}
        ListEmptyComponent={
          <div className="mobile-empty">
            <p role="status">
              {query ? "No matching workspaces" : {
                all: "No workspaces yet",
                attention: "Nothing needs your attention",
                working: "No agents working right now",
                settled: "No settled workspaces",
              }[filter]}
            </p>
            {query && activeFilter ? (
              <button onClick={() => useMobileNavigationStore.setState({ filter: "all" })}>
                Search all workspaces
              </button>
            ) : query || filter !== "all" ? (
              <button onClick={() => useMobileNavigationStore.setState({ search: "", filter: "all" })}>
                Show all workspaces
              </button>
            ) : (
              <button className="mobile-primary" onClick={onCreate}>New workspace</button>
            )}
          </div>
        }
        ListFooterComponent={
          <div className="pb-[calc(24px+var(--mobile-safe-bottom))]">
            <MobileInstall onOpen={onInstall} />
          </div>
        }
      />
      {dialog}
    </div>
  );
}
