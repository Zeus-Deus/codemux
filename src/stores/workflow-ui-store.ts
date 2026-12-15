import { create } from "zustand";
import { persist } from "zustand/middleware";

export interface WorkflowDraft {
  title: string;
  goal: string;
  source: string;
}

export interface ChatWorkflowLink {
  runId: string;
  workspaceId: string;
  anchorEventId: number | null;
  createdAt: number;
}

const MAX_LINKS_PER_THREAD = 50;

interface WorkflowUIStore {
  drafts: Record<string, WorkflowDraft>;
  selectedRuns: Record<string, string | null>;
  scriptEditor: Record<string, boolean>;
  chatRuns: Record<string, ChatWorkflowLink[]>;
  setDraft: (workspaceId: string, draft: WorkflowDraft) => void;
  selectRun: (workspaceId: string, runId: string | null) => void;
  setScriptEditor: (workspaceId: string, open: boolean) => void;
  linkChatRun: (threadId: string, link: ChatWorkflowLink) => void;
}

export const useWorkflowUIStore = create<WorkflowUIStore>()(
  persist(
    (set) => ({
      drafts: {},
      selectedRuns: {},
      scriptEditor: {},
      chatRuns: {},
      setDraft: (workspaceId, draft) => set((state) => ({
        drafts: { ...state.drafts, [workspaceId]: draft },
      })),
      selectRun: (workspaceId, runId) => set((state) => ({
        selectedRuns: { ...state.selectedRuns, [workspaceId]: runId },
        scriptEditor: runId ? { ...state.scriptEditor, [workspaceId]: false } : state.scriptEditor,
      })),
      setScriptEditor: (workspaceId, open) => set((state) => ({
        scriptEditor: { ...state.scriptEditor, [workspaceId]: open },
        selectedRuns: open ? { ...state.selectedRuns, [workspaceId]: null } : state.selectedRuns,
      })),
      linkChatRun: (threadId, link) => set((state) => {
        const existing = (state.chatRuns[threadId] ?? []).filter((item) => item.runId !== link.runId);
        return { chatRuns: { ...state.chatRuns, [threadId]: [...existing, link].slice(-MAX_LINKS_PER_THREAD) } };
      }),
    }),
    {
      name: "codemux:workflow-ui:v1",
      partialize: ({ drafts, selectedRuns, chatRuns }) => ({ drafts, selectedRuns, chatRuns }),
    },
  ),
);
