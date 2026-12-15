import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { create } from "zustand";

import { randomUUID } from "@/lib/uuid";
import { useAgentChatStore } from "@/stores/agent-chat-store";
import type { AgentChatProviderKind } from "@/tauri/types";
import { sessionProviderLabel } from "./session-mentions";
import { describeError } from "@/lib/describe-error";

export const SIDE_CHAT_EVENT = "agent-chat-side-chat";

export function parseBtwCommand(text: string): { question: string } | null {
  const match = /^\/btw(?:\s+([\s\S]*))?$/i.exec(text.trim());
  if (!match) return null;
  return { question: (match[1] ?? "").trim() };
}

export function sideChatSupported(provider: AgentChatProviderKind | null | undefined): boolean {
  return provider === "claude" || provider === "codex" ||
    provider === "cursor" || provider === "opencode" || provider === "hermes";
}

export function sideChatUnavailableMessage(provider: AgentChatProviderKind | null | undefined): string {
  const label = !provider || provider === "acp" ? "this agent" : sessionProviderLabel(provider);
  return `Side chat isn't available for ${label} yet.`;
}

export interface SideChatTurn {
  question: string;
  answer: string;
  status: "streaming" | "done" | "error";
  error?: string;
}

export function lastSideChatTurn(chat: Pick<SideChatState, "turns"> | null | undefined): SideChatTurn | undefined {
  return chat ? chat.turns[chat.turns.length - 1] : undefined;
}

export interface SideChatState {
  sideId: string;
  threadId: string;
  workspaceId: string;
  provider: AgentChatProviderKind;
  model: string | null;
  effort: string | null;
  turns: SideChatTurn[];
  ended: boolean;
}

export interface SavedSideChat {
  side_id: string;
  provider: AgentChatProviderKind;
  model: string | null;
  effort: string | null;
  turns: SideChatTurn[];
}

export async function listSavedSideChats(threadId: string): Promise<SavedSideChat[]> {
  return (await invoke<SavedSideChat[]>("agent_chat_side_chat_list", { threadId })) ?? [];
}

export function openSavedSideChat(saved: SavedSideChat, threadId: string, workspaceId: string): void {
  const store = useSideChatStore.getState();
  const previous = store.activeByWorkspace[workspaceId];
  if (previous === saved.side_id) return;
  if (previous) void closeSideChat(previous);
  store.open({
    sideId: saved.side_id,
    threadId,
    workspaceId,
    provider: saved.provider,
    model: saved.model,
    effort: saved.effort,
    turns: saved.turns,
    ended: true,
  });
}

export function addSideAnswerToChat(threadId: string, answer: string): void {
  const store = useAgentChatStore.getState();
  const parent = store.threads[threadId];
  if (!parent || !answer.trim()) return;
  const quote = answer.trim().split("\n").map((line) => line ? `> ${line}` : ">").join("\n");
  const draft = parent.inputDraft;
  const separator = !draft || draft.endsWith("\n\n") ? "" : draft.endsWith("\n") ? "\n" : "\n\n";
  store.setInputDraft(threadId, `${draft}${separator}${quote}`);
}

export interface SideChatStarted {
  model: string | null;
  effort: string | null;
}

type SideChatUpdate =
  | { kind: "delta"; text: string }
  | { kind: "turn_completed"; text: string | null }
  | { kind: "failed"; message: string }
  | { kind: "closed" };

export type SideChatEvent = { side_id: string } & SideChatUpdate;

interface SideChatStore {
  chats: Record<string, SideChatState>;
  activeByWorkspace: Record<string, string>;
  open: (chat: SideChatState) => void;
  started: (sideId: string, info: SideChatStarted) => void;
  apply: (event: SideChatEvent) => void;
  ask: (sideId: string, question: string) => void;
  fail: (sideId: string, message: string) => void;
  remove: (sideId: string) => void;
}

function updateLastTurn(
  chat: SideChatState,
  fn: (turn: SideChatTurn) => SideChatTurn,
): SideChatState {
  const last = lastSideChatTurn(chat);
  if (!last) return chat;
  return { ...chat, turns: [...chat.turns.slice(0, -1), fn(last)] };
}

export const useSideChatStore = create<SideChatStore>((set) => ({
  chats: {},
  activeByWorkspace: {},
  open: (chat) =>
    set((s) => ({
      chats: { ...s.chats, [chat.sideId]: chat },
      activeByWorkspace: { ...s.activeByWorkspace, [chat.workspaceId]: chat.sideId },
    })),
  started: (sideId, info) =>
    set((s) => {
      const chat = s.chats[sideId];
      if (!chat) return s;
      const model = info.model ?? chat.model;
      const effort = info.effort ?? chat.effort;
      if (model === chat.model && effort === chat.effort) return s;
      return { chats: { ...s.chats, [sideId]: { ...chat, model, effort } } };
    }),
  apply: (event) =>
    set((s) => {
      const chat = s.chats[event.side_id];
      if (!chat) return s;
      let next = chat;
      switch (event.kind) {
        case "delta":
          next = updateLastTurn(chat, (turn) =>
            turn.status === "streaming" ? { ...turn, answer: turn.answer + event.text } : turn,
          );
          break;
        case "turn_completed":
          next = updateLastTurn(chat, (turn) =>
            turn.status === "streaming"
              ? { ...turn, status: "done", answer: turn.answer || (event.text ?? "") }
              : turn,
          );
          break;
        case "failed":
          next = updateLastTurn(chat, (turn) =>
            turn.status === "streaming" ? { ...turn, status: "error", error: event.message } : turn,
          );
          break;
        case "closed":
          next = updateLastTurn({ ...chat, ended: true }, (turn) =>
            turn.status === "streaming"
              ? { ...turn, status: "error", error: "The side chat ended before it answered." }
              : turn,
          );
          break;
      }
      return next === chat ? s : { chats: { ...s.chats, [chat.sideId]: next } };
    }),
  ask: (sideId, question) =>
    set((s) => {
      const chat = s.chats[sideId];
      if (!chat) return s;
      return {
        chats: {
          ...s.chats,
          [sideId]: { ...chat, turns: [...chat.turns, { question, answer: "", status: "streaming" }] },
        },
      };
    }),
  fail: (sideId, message) =>
    set((s) => {
      const chat = s.chats[sideId];
      if (!chat) return s;
      const next = updateLastTurn(chat, (turn) => ({ ...turn, status: "error", error: message }));
      return { chats: { ...s.chats, [sideId]: next } };
    }),
  remove: (sideId) =>
    set((s) => {
      const chat = s.chats[sideId];
      if (!chat) return s;
      const chats = { ...s.chats };
      delete chats[sideId];
      const activeByWorkspace = { ...s.activeByWorkspace };
      if (activeByWorkspace[chat.workspaceId] === sideId) delete activeByWorkspace[chat.workspaceId];
      return { chats, activeByWorkspace };
    }),
}));

export function selectWorkspaceSideChat(workspaceId: string) {
  return (s: SideChatStore): SideChatState | null => {
    const id = s.activeByWorkspace[workspaceId];
    return id ? (s.chats[id] ?? null) : null;
  };
}

let listening: Promise<UnlistenFn> | null = null;

export function ensureSideChatListener(): Promise<UnlistenFn> {
  listening ??= listen<SideChatEvent>(SIDE_CHAT_EVENT, (event) =>
    useSideChatStore.getState().apply(event.payload),
  );
  return listening;
}

export async function closeSideChat(sideId: string): Promise<void> {
  useSideChatStore.getState().remove(sideId);
  await invoke("agent_chat_side_chat_close", { sideId }).catch(() => {});
}

export async function startSideChat(args: {
  threadId: string;
  workspaceId: string;
  provider: AgentChatProviderKind;
  question: string;
}): Promise<string> {
  const store = useSideChatStore.getState();
  const previous = store.activeByWorkspace[args.workspaceId];
  if (previous) void closeSideChat(previous);
  const sideId = randomUUID();
  const thread = useAgentChatStore.getState().threads[args.threadId];
  store.open({
    sideId,
    threadId: args.threadId,
    workspaceId: args.workspaceId,
    provider: args.provider,
    model: thread?.model ?? null,
    effort: args.provider === "cursor" ? null : thread?.effort ?? null,
    turns: [{ question: args.question, answer: "", status: "streaming" }],
    ended: false,
  });
  const isOpen = () => sideId in useSideChatStore.getState().chats;
  try {
    await ensureSideChatListener();
    if (!isOpen()) return sideId;
    const started = await invoke<SideChatStarted | null | undefined>("agent_chat_side_chat_start", {
      sideId,
      threadId: args.threadId,
      text: args.question,
    });
    if (!isOpen()) {
      await invoke("agent_chat_side_chat_close", { sideId }).catch(() => {});
      return sideId;
    }
    if (started && typeof started === "object") {
      useSideChatStore.getState().started(sideId, {
        model: started.model ?? null,
        effort: started.effort ?? null,
      });
    }
  } catch (error) {
    if (!isOpen()) return sideId;
    useSideChatStore.getState().fail(sideId, describeError(error));
    useSideChatStore.getState().apply({ side_id: sideId, kind: "closed" });
  }
  return sideId;
}

export async function sendSideChat(sideId: string, question: string): Promise<void> {
  const store = useSideChatStore.getState();
  const chat = store.chats[sideId];
  if (!chat || chat.ended) return;
  if (lastSideChatTurn(chat)?.status === "streaming") return;
  store.ask(sideId, question);
  try {
    await invoke("agent_chat_side_chat_send", { sideId, text: question });
  } catch (error) {
    useSideChatStore.getState().fail(sideId, describeError(error));
  }
}
