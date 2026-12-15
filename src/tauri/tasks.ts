import { invoke } from "@tauri-apps/api/core";

export interface PendingTaskRequest {
  id: string;
  kind: string;
  created_at: number;
  summary?: string;
}

export interface PendingTaskQuestion {
  id: string;
  text: string;
  questions: { title: string; options: string[] }[];
}

export interface DurableTask {
  task_id: string;
  backend: "local" | "ssh";
  parent_thread_id: string;
  child_thread_id: string | null;
  title: string;
  provider: string;
  model?: string | null;
  effort?: string | null;
  status:
    | "queued"
    | "running"
    | "waiting"
    | "completed"
    | "failed"
    | "cancelled"
    | "interrupted";
  progress?: string | null;
  result?: { text: string; version: number } | null;
  created_at: number;
  started_at?: number | null;
  completed_at?: number | null;
  pending_request?: PendingTaskRequest | null;
  pending_callbacks?: PendingTaskRequest[];
  pending_questions?: PendingTaskQuestion[];
  tool_call_id?: string | null;
  remote_task_id?: string | null;
  host?: { name: string } | null;
  cwd?: string;
  isolation?: string;
  worktree?: { path?: string; branch?: string } | null;
}
export interface ChildOrigin {
  relationship: "subagent";
  parent_thread_id: string;
  parent_title: string | null;
  parent_exists: boolean;
  task_id: string;
}
export interface DurableTaskContext {
  tasks: DurableTask[];
  origin: ChildOrigin | null;
}

export interface QuestionAttention {
  revision: number;
  workspaces: Record<string, number>;
}

export const getDurableTaskContext = (threadId: string) =>
  invoke<DurableTaskContext>("delegation_local_context", { threadId });
export const getQuestionAttention = () =>
  invoke<QuestionAttention>("agent_chat_question_attention");
