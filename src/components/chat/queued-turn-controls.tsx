import { attributionText, messageProvenance } from "@/lib/agent-chat/message-provenance";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ArrowUp,
  ChevronDown,
  ChevronUp,
  Clock,
  CornerDownLeft,
  CornerUpRight,
  GripVertical,
  ImageIcon,
  Pencil,
  X,
} from "lucide-react";

import { MobileSheetContent } from "@/components/mobile/mobile-sheet";
import { Sheet, SheetHeader, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { AnimatedHeight } from "@/components/ui/animated-height";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useTauriEvent } from "@/hooks/use-tauri-event";
import { editQueuedTurn, reorderQueuedTurns } from "@/lib/agent-chat/queue-edits";
import { applyEvent } from "@/lib/agent-chat/reducer";
import { replaceTranscriptItem } from "@/lib/agent-chat/subagents";
import type { ChatThreadState, UserMessageItem } from "@/lib/agent-chat/types";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { setQueuedEditDraftOwner, useAgentChatStore } from "@/stores/agent-chat-store";
import {
  agentChatCancelSavedQueuedTurn,
  agentChatEditQueuedTurn,
  agentChatListQueuedTurns,
  agentChatMoveQueuedTurn,
  agentChatSendSavedQueuedTurn,
  type QueuedTurnView,
} from "@/tauri/commands";
import { onAgentChatQueuedTurnsChanged } from "@/tauri/events";
import type { AgentChatProviderKind } from "@/tauri/types";

import { STRIP_ROW_HEIGHT } from "./ComposerStrip";

export interface QueuedTurnEditor {
  editingId: string | null;
  editingHasImages: boolean;
  begin: (item: UserMessageItem) => void;
  cancel: () => void;
  save: (text: string) => Promise<void>;
}

function draftOf(threadId: string): string {
  return useAgentChatStore.getState().threads[threadId]?.inputDraft ?? "";
}

function joinDrafts(first: string, second: string): string {
  if (!first.trim()) return second;
  if (!second.trim()) return first;
  return `${first}\n${second}`;
}

function composerRegionOf(element: HTMLElement | null): HTMLElement | null {
  let node = element;
  while (node && !node.querySelector("[data-composer-input]")) node = node.parentElement;
  return node;
}

function focusComposerNear(element: HTMLElement | null) {
  composerRegionOf(element)?.querySelector<HTMLTextAreaElement>("[data-composer-input]")?.focus();
}

export function useQueuedTurnEditor({
  threadId,
  provider,
}: {
  threadId: string | null;
  provider: AgentChatProviderKind;
}): QueuedTurnEditor {
  const setInputDraft = useAgentChatStore((s) => s.setInputDraft);
  const messages = useAgentChatStore((s) => (threadId ? s.threads[threadId]?.messages : undefined));
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingHasImages, setEditingHasImages] = useState(false);
  const editRef = useRef<{
    threadId: string;
    queuedId: string;
    itemId: string;
    draft: string;
    original: string;
    saving?: string;
    cancelled?: boolean;
  } | null>(null);

  const finish = useCallback(
    (mode: "restore" | "keep") => {
      const edit = editRef.current;
      editRef.current = null;
      setEditingId(null);
      setEditingHasImages(false);
      if (!edit) return;
      setQueuedEditDraftOwner(edit.threadId, null);
      setInputDraft(
        edit.threadId,
        mode === "restore" ? edit.draft : joinDrafts(edit.draft, draftOf(edit.threadId)),
      );
    },
    [setInputDraft],
  );

  const ownDraft = useCallback((queuedId: string, text: string) => {
    const edit = editRef.current;
    if (!edit) return;
    if (queuedId === edit.queuedId) edit.cancelled = true;
    else edit.draft = joinDrafts(edit.draft, text);
  }, []);

  const begin = useCallback(
    (item: UserMessageItem) => {
      if (!threadId || !item.queued) return;
      const previous = editRef.current;
      const draft = previous?.threadId === threadId ? previous.draft : draftOf(threadId);
      editRef.current = {
        threadId,
        queuedId: item.queued.queuedId,
        itemId: item.id,
        draft,
        original: item.text,
      };
      setQueuedEditDraftOwner(threadId, ownDraft);
      setEditingId(item.queued.queuedId);
      setEditingHasImages((item.images?.length ?? 0) > 0);
      setInputDraft(threadId, item.text);
    },
    [threadId, setInputDraft, ownDraft],
  );

  const cancel = useCallback(() => finish("restore"), [finish]);

  const save = useCallback(
    async (text: string) => {
      const edit = editRef.current;
      if (!edit || edit.saving !== undefined) return;
      if (text.trim() === edit.original.trim()) return finish("restore");
      edit.saving = text;
      try {
        const still = await agentChatEditQueuedTurn(provider, edit.threadId, edit.queuedId, text);
        if (editRef.current !== edit) return;
        if (edit.cancelled) return finish("keep");
        if (still) {
          return finish(draftOf(edit.threadId) === text ? "restore" : "keep");
        }
        toast.error("That message was sent before the edit was saved.", {
          description: "Your edit is still in the composer.",
        });
        finish("keep");
      } catch (error) {
        edit.saving = undefined;
        toast.failure("Couldn't edit the queued message", error);
      }
    },
    [provider, finish],
  );

  useEffect(() => {
    const edit = editRef.current;
    if (!edit || !messages) return;
    const queued = messages.some(
      (m) => m.kind === "user_message" && m.queued?.queuedId === edit.queuedId,
    );
    if (queued || edit.saving !== undefined) return;
    if (edit.cancelled || !messages.some((m) => m.id === edit.itemId)) return finish("keep");
    finish(draftOf(edit.threadId).trim() === edit.original.trim() ? "restore" : "keep");
  }, [messages, finish]);

  useEffect(() => {
    const edit = editRef.current;
    if (edit && edit.threadId !== threadId) finish("restore");
  }, [threadId, finish]);

  useEffect(
    () => () => {
      const edit = editRef.current;
      editRef.current = null;
      if (!edit) return;
      setQueuedEditDraftOwner(edit.threadId, null);
      useAgentChatStore.getState().setInputDraft(edit.threadId, edit.draft);
    },
    [],
  );

  return useMemo(
    () => ({ editingId, editingHasImages, begin, cancel, save }),
    [editingId, editingHasImages, begin, cancel, save],
  );
}

const ACTION =
  "inline-flex h-5.5 shrink-0 items-center justify-center gap-1 rounded-sm px-1.5 text-label font-semibold text-muted-foreground outline-none transition-colors duration-150 hover:bg-sel hover:text-foreground focus-visible:ring-2 focus-visible:ring-focus-ring disabled:pointer-events-none disabled:text-subtle-foreground";
const ICON_ACTION = cn(ACTION, "w-5.5 px-0");
const REVEAL_ON_INTENT =
  "opacity-0 transition-[color,background-color,opacity] duration-100 group-hover/queued:opacity-100 group-focus-within/queued:opacity-100 pointer-coarse:opacity-100";

interface DragState {
  queuedId: string;
  insertIndex: number | null;
}

export interface QueuedTurnsListProps {
  mobile?: boolean;
  threadId: string;
  provider: AgentChatProviderKind;
  queued: UserMessageItem[];
  editor: QueuedTurnEditor;
  streaming: boolean;
  canSteer: boolean;
  onSteer: (queuedId: string) => void;
  onInterrupt: (queuedId: string) => void;
  onRemove: (queuedId: string) => void;
  requestSendAnchor: (clientNonce: string) => void;
  clearSendAnchor: (clientNonce: string) => void;
}

function groupOf(queued: UserMessageItem[], saved: boolean): string[] {
  return queued.filter((m) => !!m.queued?.saved === saved).map((m) => m.queued!.queuedId);
}

export function QueuedTurnsList({
  mobile = false,
  threadId,
  provider,
  queued,
  editor,
  streaming,
  canSteer,
  onSteer,
  onInterrupt,
  onRemove,
  requestSendAnchor,
  clearSendAnchor,
}: QueuedTurnsListProps) {
  const listId = useId();
  const rootRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(true);
  const [sheetOpen, setSheetOpen] = useState(false);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const editFromSheet = useRef(false);
  useEffect(() => {
    if (editor.editingId) setExpanded(true);
  }, [editor.editingId]);
  const { editingId, cancel } = editor;
  useEffect(() => {
    if (!editingId) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const root = rootRef.current;
      if (!root || root.closest("[inert]")) return;
      const region = composerRegionOf(root);
      if (!region || !(event.target instanceof Node) || !region.contains(event.target)) return;
      event.preventDefault();
      cancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editingId, cancel]);
  const [drag, setDrag] = useState<DragState | null>(null);
  const armedRef = useRef<string | null>(null);
  const refocusRef = useRef<string | null>(null);
  useEffect(() => {
    const queuedId = refocusRef.current;
    if (!queuedId) return;
    const grip = rootRef.current?.querySelector<HTMLButtonElement>(
      `[data-queued-id="${CSS.escape(queuedId)}"] [data-queued-grip]`,
    );
    if (grip && document.activeElement !== grip) grip.focus();
  }, [queued]);

  const move = useCallback(
    (queuedId: string, before: string | null) => {
      agentChatMoveQueuedTurn(provider, threadId, queuedId, before).catch((error) => {
        toast.failure("Couldn't move the queued message", error);
      });
    },
    [provider, threadId],
  );

  const sendSaved = useCallback(
    (item: UserMessageItem) => {
      const nonce = item.clientNonce;
      if (nonce) requestSendAnchor(nonce);
      agentChatSendSavedQueuedTurn(provider, threadId, item.queued!.queuedId, "queue").catch((error) => {
        if (nonce) clearSendAnchor(nonce);
        toast.failure("Couldn't send the saved message", error);
      });
    },
    [provider, threadId, requestSendAnchor, clearSendAnchor],
  );

  const remove = useCallback(
    (item: UserMessageItem) => {
      const queuedId = item.queued!.queuedId;
      if (!item.queued?.saved) return onRemove(queuedId);
      agentChatCancelSavedQueuedTurn(threadId, queuedId).catch((error) => {
        toast.failure("Couldn't remove the saved message", error);
      });
    },
    [threadId, onRemove],
  );

  const completeDrag = (state: DragState | null) => {
    setDrag(null);
    armedRef.current = null;
    if (!state || state.insertIndex === null) return;
    const item = queued.find((m) => m.queued?.queuedId === state.queuedId);
    if (!item) return;
    const ids = groupOf(queued, !!item.queued?.saved);
    const from = ids.indexOf(state.queuedId);
    if (from < 0 || state.insertIndex === from || state.insertIndex === from + 1) return;
    move(state.queuedId, ids[state.insertIndex] ?? null);
  };

  if (queued.length === 0) return null;
  const count = queued.length;

  const actionsFor = (item: UserMessageItem) => {
    const { queuedId, saved } = item.queued!;
    const editing = editor.editingId === queuedId;
    return editing ? (
      <button
        type="button"
        aria-label="Cancel editing queued message"
        onClick={() => {
          editor.cancel();
          focusComposerNear(rootRef.current);
        }}
        className={ACTION}
      >
        Cancel
      </button>
    ) : (
      <>
        <button
          type="button"
          aria-label="Edit queued message"
          title="Edit in the composer"
          onClick={() => {
            editor.begin(item);
            if (mobile) {
              editFromSheet.current = true;
              setSheetOpen(false);
            } else {
              setExpanded(true);
              focusComposerNear(rootRef.current);
            }
          }}
          className={cn(ICON_ACTION, !mobile && REVEAL_ON_INTENT)}
        >
          <Pencil className="size-3" aria-hidden />
        </button>
        {saved ? (
          <button
            type="button"
            aria-label="Send saved message"
            title={streaming ? "Queue behind the current task" : "Send now"}
            onClick={() => sendSaved(item)}
            className={ACTION}
          >
            <ArrowUp className="size-3" aria-hidden />
            Send
          </button>
        ) : (
          <>
            {canSteer ? (
              <button
                type="button"
                aria-label="Steer with queued message"
                title={streaming ? "Guide the current task without stopping tools" : "There is no running task to steer"}
                disabled={!streaming}
                onClick={() => onSteer(queuedId)}
                className={ACTION}
              >
                <CornerUpRight className="size-3" aria-hidden />
                Steer
              </button>
            ) : null}
            <button
              type="button"
              aria-label={streaming ? "Interrupt and send queued message" : "Send queued message now"}
              title={streaming ? "Stop current work and send this message" : "Send now"}
              onClick={() => onInterrupt(queuedId)}
              className={ACTION}
            >
              <CornerDownLeft className="size-3" aria-hidden />
              {streaming ? "Interrupt" : "Send now"}
            </button>
          </>
        )}
        <button
          type="button"
          aria-label="Remove queued message"
          title="Remove from the queue"
          onClick={() => remove(item)}
          className={cn(ICON_ACTION, !mobile && REVEAL_ON_INTENT, "hover:bg-bad-soft hover:text-bad")}
        >
          <X className="size-3.5" aria-hidden />
        </button>
      </>
    );
  };

  if (mobile) {
    return (
      <div ref={rootRef} data-testid="queued-turns">
        <Sheet open={sheetOpen} onOpenChange={setSheetOpen}>
          <SheetTrigger asChild>
            <button
              type="button"
              disabled={!!editingId}
              className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-left text-body-sm active:bg-sel"
            >
              <Clock size={16} aria-hidden className="shrink-0 text-muted-foreground" />
              {editingId ? "Editing queued message" : (
                <>
                  <span className="shrink-0 font-medium">{count} queued</span>
                  <span className="flex-1 truncate text-muted-foreground">{queued[0].text}</span>
                  <ChevronUp size={17} aria-hidden className="shrink-0 text-muted-foreground" />
                </>
              )}
            </button>
          </SheetTrigger>
          <MobileSheetContent
            onDismiss={() => setSheetOpen(false)}
            aria-describedby={undefined}
            onOpenAutoFocus={(event) => {
              event.preventDefault();
              titleRef.current?.focus({ preventScroll: true });
            }}
            onCloseAutoFocus={(event) => {
              if (!editFromSheet.current) return;
              event.preventDefault();
              editFromSheet.current = false;
              focusComposerNear(rootRef.current);
            }}
          >
            <SheetHeader>
              <SheetTitle ref={titleRef} tabIndex={-1}>Queued messages</SheetTitle>
            </SheetHeader>
            <ol className="mobile-sheet-body mobile-queue" aria-label="Queued messages">
              {queued.map((item) => {
                const { queuedId, saved } = item.queued!;
                const ids = groupOf(queued, !!saved);
                const index = ids.indexOf(queuedId);
                const images = item.images?.length ?? 0;
                return (
                  <li key={queuedId} data-testid="queued-turn-row">
                    <div className="flex items-center text-body-sm text-muted-foreground">
                      <span className="mr-auto">{saved ? "Saved" : "Queued"} · {index + 1} of {ids.length}</span>
                      {images > 0 && <span>{images} image{images > 1 ? "s" : ""}</span>}
                      {ids.length > 1 && (
                        <>
                          <button
                            type="button"
                            aria-label="Move earlier"
                            disabled={index === 0}
                            onClick={() => move(queuedId, ids[index - 1])}
                          >
                            <ChevronUp aria-hidden />
                          </button>
                          <button
                            type="button"
                            aria-label="Move later"
                            disabled={index === ids.length - 1}
                            onClick={() => move(queuedId, ids[index + 2] ?? null)}
                          >
                            <ChevronDown aria-hidden />
                          </button>
                        </>
                      )}
                    </div>
                    {attributionText(item) && <div className="text-body-sm text-muted-foreground">{attributionText(item)}</div>}
                    <p className="my-1 whitespace-pre-wrap [overflow-wrap:anywhere]">{item.text}</p>
                    <div className="flex flex-wrap items-center">{actionsFor(item)}</div>
                  </li>
                );
              })}
            </ol>
          </MobileSheetContent>
        </Sheet>
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      role="region"
      aria-label={`${count} queued message${count === 1 ? "" : "s"}`}
      data-testid="queued-turns"
    >
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={listId}
        aria-label={expanded ? "Collapse queued messages" : "Expand queued messages"}
        onClick={() => setExpanded((open) => !open)}
        className={cn(
          "flex w-full items-center gap-2.5 rounded-t-lg px-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus-ring",
          STRIP_ROW_HEIGHT,
        )}
      >
        <span className="flex size-5 shrink-0 items-center justify-center">
          <Clock className="size-3.5 text-muted-foreground" aria-hidden />
        </span>
        <span className="text-body-sm font-semibold text-foreground">Queued</span>
        <span className="ml-auto font-mono text-label tabular-nums text-muted-foreground">{count}</span>
        <span className="flex size-6.5 items-center justify-center text-muted-foreground" aria-hidden>
          <ChevronDown className={cn("size-3.5 transition-transform duration-150 ease-drawer", !expanded && "rotate-180")} />
        </span>
      </button>
      <AnimatedHeight>
        <ol
          id={listId}
          aria-label="Queued messages"
          className={cn("flex max-h-32 flex-col gap-px overflow-y-auto px-1 pb-1 thin-scrollbar", !expanded && "hidden")}
        >
          {queued.map((item) => {
            const queuedId = item.queued!.queuedId;
            const saved = !!item.queued?.saved;
            const ids = groupOf(queued, saved);
            const index = ids.indexOf(queuedId);
            const editing = editor.editingId === queuedId;
            const preview = item.text.replace(/\s+/g, " ").trim();
            const images = item.images?.length ?? 0;
            return (
              <li
                key={queuedId}
                data-testid="queued-turn-row"
                data-queued-id={queuedId}
                aria-current={editing ? "true" : undefined}
                draggable
                onDragStart={(event) => {
                  if (armedRef.current !== queuedId) {
                    event.preventDefault();
                    return;
                  }
                  event.dataTransfer.setData("text/plain", preview);
                  event.dataTransfer.effectAllowed = "move";
                  setDrag({ queuedId, insertIndex: null });
                }}
                onDragEnd={() => {
                  armedRef.current = null;
                  setDrag(null);
                }}
                onDragOver={(event) => {
                  if (!drag) return;
                  const dragged = queued.find((m) => m.queued?.queuedId === drag.queuedId);
                  if (!dragged || !!dragged.queued?.saved !== saved) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = "move";
                  const rect = event.currentTarget.getBoundingClientRect();
                  const insertIndex = event.clientY < rect.top + rect.height / 2 ? index : index + 1;
                  if (drag.insertIndex !== insertIndex) setDrag({ ...drag, insertIndex });
                }}
                onDrop={(event) => {
                  if (!drag) return;
                  event.preventDefault();
                  completeDrag(drag);
                }}
                className={cn(
                  "group/queued relative flex h-7 items-center gap-1.5 rounded-md pr-1 pl-0.5",
                  editing && "bg-sel",
                  drag?.queuedId === queuedId && "opacity-50",
                )}
              >
                {drag && drag.insertIndex === index && drag.queuedId !== queuedId ? (
                  <span aria-hidden className="pointer-events-none absolute inset-x-1 top-0 h-0.5 rounded-sm bg-foreground" />
                ) : null}
                {drag && index === ids.length - 1 && drag.insertIndex === ids.length ? (
                  <span aria-hidden className="pointer-events-none absolute inset-x-1 bottom-0 h-0.5 rounded-sm bg-foreground" />
                ) : null}
                <button
                  type="button"
                  aria-label="Reorder queued message (drag, or press the arrow keys)"
                  title="Drag to reorder"
                  onPointerDown={() => {
                    armedRef.current = queuedId;
                  }}
                  data-queued-grip
                  onBlur={() => {
                    if (refocusRef.current === queuedId) refocusRef.current = null;
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "ArrowUp" && index > 0) {
                      event.preventDefault();
                      refocusRef.current = queuedId;
                      move(queuedId, ids[index - 1]);
                    } else if (event.key === "ArrowDown" && index < ids.length - 1) {
                      event.preventDefault();
                      refocusRef.current = queuedId;
                      move(queuedId, ids[index + 2] ?? null);
                    }
                  }}
                  className={cn(ICON_ACTION, REVEAL_ON_INTENT, "cursor-grab active:cursor-grabbing")}
                >
                  <GripVertical className="size-3.5" aria-hidden />
                </button>
                {editing ? <span className="sr-only">Editing queued message: </span> : null}
                {images > 0 ? (
                  <span className="inline-flex shrink-0 items-center gap-0.5 text-label text-muted-foreground" title={`${images} image${images === 1 ? "" : "s"}`}>
                    <ImageIcon className="size-3" aria-hidden />
                    {images > 1 ? images : null}
                  </span>
                ) : null}
                <Tooltip>
                  <TooltipTrigger asChild>
                    <span className="min-w-0 flex-1 truncate text-body-sm text-muted-foreground">{preview}</span>
                  </TooltipTrigger>
                  <TooltipContent side="top" className="max-w-96 whitespace-pre-wrap break-words">
                    {attributionText(item) && <div className="mb-1 text-caption text-muted-foreground">{attributionText(item)}</div>}
                    {item.text}
                  </TooltipContent>
                </Tooltip>
                {saved && !editing ? (
                  <span
                    className="shrink-0 px-1 text-label text-subtle-foreground"
                    title="Kept from before Codemux restarted. It waits until you send it."
                  >
                    Saved
                  </span>
                ) : null}
                {actionsFor(item)}
              </li>
            );
          })}
        </ol>
      </AnimatedHeight>
    </div>
  );
}


function queuedSignature(messages: ChatThreadState["messages"]): string {
  return messages
    .filter((m): m is UserMessageItem => m.kind === "user_message" && !!m.queued)
    .map((m) => `${m.queued!.queuedId}:${m.seq}:${m.text}`)
    .join("\n");
}


function imagesOf(row: QueuedTurnView) {
  return row.images.map((image) => ({ src: image.path, mediaType: image.media_type }));
}

export function reconcileQueuedTurns(
  state: ChatThreadState,
  threadId: string,
  rows: QueuedTurnView[],
): ChatThreadState {
  const keep = new Set(rows.map((row) => row.queued_id));
  let next = state;
  const gone = (m: ChatThreadState["messages"][number]) =>
    m.kind === "user_message" && !!m.queued && !keep.has(m.queued.queuedId);
  if (next.messages.some(gone)) {
    next = { ...next, messages: next.messages.filter((m) => !gone(m)) };
  }
  for (const row of rows) {
    const inputIntent = row.saved ? "queued_turn" : row.input_intent ?? "queued_turn";
    const index = next.messages.findIndex(
      (m) => m.kind === "user_message" && m.queued?.queuedId === row.queued_id,
    );
    if (index >= 0) {
      next = editQueuedTurn(next, {
        type: "queued_turn_edited",
        thread_id: threadId,
        queued_id: row.queued_id,
        text: row.text,
      });
      const item = next.messages[index];
      if (item.kind !== "user_message") continue;
      const savedChanged = !!item.queued?.saved !== row.saved;
      const imagesMissing = row.images.length > 0 && (item.images?.length ?? 0) !== row.images.length;
      if (savedChanged || imagesMissing || row.message_id !== item.message_id) {
        next = {
          ...next,
          messages: replaceTranscriptItem(next.messages, index, {
            ...item,
            ...messageProvenance(row),
            input_intent: inputIntent,
            queued: { queuedId: row.queued_id, ...(row.saved ? { saved: true } : {}) },
            ...(imagesMissing ? { images: imagesOf(row) } : {}),
          }),
        };
      }
      continue;
    }
    if (next.messages.some((m) => m.kind === "user_message" && m.clientNonce === row.client_nonce)) {
      continue;
    }
    next = applyEvent(next, {
      ...messageProvenance(row),
      input_intent: inputIntent,
      type: "turn_queued",
      thread_id: threadId,
      queued_id: row.queued_id,
      client_nonce: row.client_nonce,
      text: row.text,
    });
    const added = next.messages.findIndex(
      (m) => m.kind === "user_message" && m.queued?.queuedId === row.queued_id,
    );
    const item = next.messages[added];
    if (item?.kind !== "user_message") continue;
    next = {
      ...next,
      messages: replaceTranscriptItem(next.messages, added, {
        ...item,
        queued: { queuedId: row.queued_id, ...(row.saved ? { saved: true } : {}) },
        ...(row.images.length > 0 ? { images: imagesOf(row) } : {}),
      }),
    };
  }
  next = reorderQueuedTurns(next, {
    type: "queued_turns_reordered",
    thread_id: threadId,
    queued_ids: rows.map((row) => row.queued_id),
  });
  return next === state || next.stalled === state.stalled ? next : { ...next, stalled: state.stalled };
}

export function useSavedQueueRestore(
  threadId: string | null,
  hydrated: boolean,
  hydrationPass: number,
) {
  const [rehomed, setRehomed] = useState(0);
  useTauriEvent<string>(
    onAgentChatQueuedTurnsChanged,
    (changed) => {
      if (changed === threadId) setRehomed((n) => n + 1);
    },
    [threadId],
  );
  useEffect(() => {
    if (!threadId || !hydrated) return;
    let cancelled = false;
    const queuedNow = () =>
      queuedSignature(useAgentChatStore.getState().threads[threadId]?.messages ?? []);
    void (async () => {
      for (let attempt = 0; attempt < 3 && !cancelled; attempt++) {
        const before = queuedNow();
        const rows = await agentChatListQueuedTurns(threadId);
        if (cancelled) return;
        if (queuedNow() !== before) continue;
        useAgentChatStore.setState((state) => {
          const slice = state.threads[threadId];
          if (!slice) return {};
          const next = reconcileQueuedTurns(slice, threadId, rows);
          if (next === slice) return {};
          return { threads: { ...state.threads, [threadId]: { ...slice, ...next } } };
        });
        return;
      }
    })().catch((error) => console.warn("[agent-chat] saved queue unavailable:", error));
    return () => {
      cancelled = true;
    };
  }, [threadId, hydrated, hydrationPass, rehomed]);
}
