import { LegendList } from "@legendapp/list/react";
import { ChevronRight, Lock } from "lucide-react";
import { memo, useCallback, useMemo } from "react";

import { Spinner } from "@/components/ui/spinner";
import { isInlineHtmlRender } from "@/lib/agent-chat/html-render";
import {
  isRunning,
  findSubagentView,
  subagentDepth,
  subagentLocations,
  subagentRowTitle,
  subagentStatusLabel,
  subagentActivityLine,
} from "@/lib/agent-chat/subagents";
import type {
  ChatViewItem,
  PermissionRequestItem,
  SubagentView as SubagentViewModel,
  ToolCallItem,
} from "@/lib/agent-chat/types";
import { cn } from "@/lib/utils";

import { ActivityBlock } from "./ActivityBlock";
import { DelegationCard } from "./DelegationCard";
import { SuggestedTasksCard } from "./SuggestedTasksCard";
import { AssistantMessage } from "./AssistantMessage";
import { ReasoningBlock } from "./ReasoningBlock";
import { isTaskSummaryTool, TaskSummaryCard } from "./TaskSummaryCard";
import { HtmlRenderFrame } from "./HtmlRenderFrame";
import { ToolCallCard } from "./ToolCallCard";
import { UserMessage } from "./UserMessage";
import { buildTranscriptSlots, type TranscriptSlot } from "./transcript-slots";
import { CHAT_COLUMN, CHAT_COLUMN_INNER, CHAT_COLUMN_OUTER } from "./chat-column";
import { ChatFileLinkContext } from "./chat-file-link-context";
import { SubagentBreadcrumb } from "./SubagentBreadcrumb";
import { SubagentUsage } from "./SubagentUsage";
import { subagentClickProps, type OpenSubagent } from "./subagent-navigation";

const NOOP = () => {};
const slotKey = (slot: TranscriptSlot) => slot.key;
const EMPTY_REQUESTS: PermissionRequestItem[] = [];

export function ThreadSubagentView({
  messages,
  subagentId,
  onOpenChild,
  onOpenParent,
  ...props
}: {
  messages: ChatViewItem[];
  subagentId: string;
  focusedChild?: string;
  onOpenChild: OpenSubagent;
  onOpenParent: (parentId: string | null, childId: string) => void;
  inMain?: boolean;
  workspaceId?: string | null;
  cwd?: string | null;
}) {
  const subagent = findSubagentView(messages, subagentId);
  const { requests, children, parentId } = useMemo(() => {
    const locations = subagentLocations(messages);
    return {
      requests: messages.filter(
        (item): item is PermissionRequestItem =>
          item.kind === "permission_request" && item.subagent_id === subagentId,
      ),
      children: Array.from(locations.values(), ({ view }) => view).filter(
        (view) => view.parentSubagentId === subagentId && subagentDepth(view, locations) > 0,
      ),
      parentId: subagent?.parentSubagentId && subagentDepth(subagent, locations) > 0
        ? subagent.parentSubagentId : null,
    };
  }, [messages, subagentId, subagent]);
  if (!subagent) {
    return <p className="p-4 text-body-sm text-subtle-foreground">Subagent history is unavailable.</p>;
  }
  return (
    <SubagentView
      key={subagentId}
      {...props}
      subagent={subagent}
      requests={requests.length ? requests : EMPTY_REQUESTS}
      children={children}
      onOpenChild={onOpenChild}
      onOpenParent={() => onOpenParent(parentId, subagentId)}
    />
  );
}

/** Read-only transcript for one provider child. The parent owns approvals. */
export function SubagentView({
  subagent,
  requests = EMPTY_REQUESTS,
  children,
  focusedChild,
  onOpenChild,
  onOpenParent,
  inMain,
  workspaceId,
  cwd,
}: {
  subagent: SubagentViewModel;
  requests?: PermissionRequestItem[];
  children?: readonly SubagentViewModel[];
  focusedChild?: string;
  onOpenChild?: OpenSubagent;
  onOpenParent?: () => void;
  inMain?: boolean;
  workspaceId?: string | null;
  cwd?: string | null;
}) {
  const running = isRunning(subagent);
  const links = useMemo(() => ({ workspaceId, cwd }), [workspaceId, cwd]);
  const focusChild = useCallback((node: HTMLButtonElement | null) => {
    node?.scrollIntoView?.({ block: "nearest" });
    node?.focus({ preventScroll: true });
  }, []);

  // Merge the sub-transcript with any bubbled approval requests, ordered
  // by seq, then fold through the shared slot builder.
  const result = subagent.resultText && !subagent.items.some((item) => item.kind === "assistant_message")
    ? subagent.resultText
    : null;
  const slots = useMemo(() => {
    const merged: ChatViewItem[] = [...subagent.items, ...requests].sort(
      (a, b) => a.seq - b.seq || a.id.localeCompare(b.id),
    );
    if (result) {
      merged.push({
        kind: "assistant_message",
        id: `subagent-report:${subagent.id}`,
        seq: (merged[merged.length - 1]?.seq ?? 0) + 1,
        turn_id: `subagent:${subagent.id}`,
        text: result,
        streaming: false,
      });
    }
    return buildTranscriptSlots(merged);
  }, [subagent.id, subagent.items, requests, result]);

  return (
    <ChatFileLinkContext.Provider value={links}>
      <div className="flex size-full min-h-0 flex-col bg-background" data-testid="subagent-view">
        <SubagentBreadcrumb subagent={subagent} onBack={onOpenParent} inMain={inMain} />
        <div className="min-h-0 flex-1">
          <LegendList<TranscriptSlot>
            className="h-full thin-scrollbar"
            data={slots}
            keyExtractor={slotKey}
            estimatedItemSize={72}
            maintainScrollAtEnd={running}
            maintainVisibleContentPosition
            recycleItems={false}
            ListHeaderComponent={
              <div className={CHAT_COLUMN}>
                {!!children?.length && onOpenChild && (
                  <section aria-label="Child subagents" className="mb-1 mt-2">
                    <h3 className="px-2 text-caption font-medium text-subtle-foreground">Child subagents</h3>
                    {children.map((child) => (
                      <button
                        key={child.id}
                        type="button"
                        ref={child.id === focusedChild ? focusChild : undefined}
                        className="flex w-full items-center gap-2 rounded-sm px-2 py-1.5 text-left text-label hover:bg-sel"
                        {...subagentClickProps((inMain) => onOpenChild(child.id, inMain))}
                      >
                        <span className="min-w-0 flex-1 truncate text-body-sm">{subagentRowTitle(child)}</span>
                        <span className="text-subtle-foreground">{subagentStatusLabel(child)}</span>
                        <SubagentUsage view={child} className="text-subtle-foreground" />
                        <ChevronRight className="size-3.5 shrink-0 text-subtle-foreground" aria-hidden />
                      </button>
                    ))}
                  </section>
                )}
              </div>
            }
            ListFooterComponent={
              <div className={cn(CHAT_COLUMN, "pb-6")}>
                {running && (
                  <div
                    className="mt-3 flex items-center gap-1.5 px-1 py-1 text-body-sm leading-5 text-muted-foreground"
                  >
                    <span className="flex size-5 shrink-0 items-center justify-center">
                      <Spinner className="size-3.5" role="presentation" aria-hidden />
                    </span>
                    <span className="min-w-0 truncate font-mono text-label">
                      {subagentActivityLine(subagent)}
                    </span>
                  </div>
                )}
              </div>
            }
            renderItem={({ item: slot }) => (
              <div className={cn(CHAT_COLUMN, slot.turnStart ? "pt-4" : "pt-3")}>
                {slot.body.kind === "activity" ? (
                  <ActivityBlock
                    items={slot.body.items}
                    working={slot.body.working}
                    // The drill-in builds settled slots, so liveness comes from
                    // the subagent itself: its running steps really are running.
                    turnLive={running}
                    workspaceId={workspaceId}
                  />
                ) : slot.body.kind === "turn_fold" ? (
                  <div className="text-body-sm tabular-nums text-subtle-foreground">
                    {slot.body.label}
                  </div>
                ) : slot.body.kind === "delegation" ? (
                  <DelegationCard entries={slot.body.entries} />
                ) : slot.body.kind === "suggested_tasks" ? (
                  <SuggestedTasksCard call={slot.body.call} views={slot.body.views} />
                ) : (
                  <SubItem
                    item={slot.body.item}
                    live={running}
                    workspaceId={workspaceId}
                    cwd={cwd}
                  />
                )}
              </div>
            )}

          />
        </div>
        <div className={cn(CHAT_COLUMN_OUTER, "shrink-0 pb-3 pt-1.5")}>
          <div className={cn(CHAT_COLUMN_INNER, "flex items-center gap-2 rounded-lg bg-soft px-3 py-2 text-label text-subtle-foreground")}>
            <Lock className="size-3.5 shrink-0" aria-hidden />
            Read-only. Message the parent to reply or steer.
          </div>
        </div>
      </div>
    </ChatFileLinkContext.Provider>
  );
}

/** Render one sub-transcript item through the existing renderers.
 *  Tool cards are inert (read-only): approvals happen in the parent. */
const SubItem = memo(function SubItem({
  item,
  live,
  workspaceId,
  cwd,
}: {
  item: ChatViewItem;
  /** The subagent is still running; gates a tool card's live timer. */
  live: boolean;
  workspaceId?: string | null;
  cwd?: string | null;
}) {
  switch (item.kind) {
    case "user_message":
      return <UserMessage item={item} />;
    case "assistant_message":
      return <AssistantMessage item={item} workspaceId={workspaceId} cwd={cwd} />;
    case "reasoning":
      // A still-streaming thought stays a folded line; the live tail below
      // already shows the run is working.
      return <ReasoningBlock item={item} />;
    case "tool_call":
      return isTaskSummaryTool(item as ToolCallItem) ? (
        <TaskSummaryCard item={item as ToolCallItem} />
      ) : isInlineHtmlRender(item as ToolCallItem) ? (
        <HtmlRenderFrame item={item as ToolCallItem} />
      ) : (
        <ToolCallCard
          item={item as ToolCallItem}
          turnLive={live}
          approval={null}
          onDecide={NOOP}
        />
      );
    case "permission_request":
      return (
        <div className="text-label text-muted-foreground">
          {item.resolution.state === "failed"
            ? item.resolution.message
            : item.resolution.state === "pending"
              ? "Approval requested — respond in the orchestrator."
              : "Approval handled in the orchestrator."}
        </div>
      );
    default:
      return null;
  }
});
