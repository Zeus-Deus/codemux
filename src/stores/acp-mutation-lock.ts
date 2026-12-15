import { create } from "zustand";

interface AcpMutationLock {
  pending: Record<string, true>;
}

export const useAcpMutationLock = create<AcpMutationLock>(() => ({ pending: {} }));

export function isAcpMutating(agentId: string): boolean {
  return !!useAcpMutationLock.getState().pending[agentId];
}

export function useAcpMutating(agentId: string | null | undefined): boolean {
  return useAcpMutationLock((s) => (agentId ? !!s.pending[agentId] : false));
}

export async function runAcpMutation<T>(agentId: string, work: () => Promise<T>): Promise<T | undefined> {
  if (isAcpMutating(agentId)) return undefined;
  useAcpMutationLock.setState((s) => ({ pending: { ...s.pending, [agentId]: true } }));
  try {
    return await work();
  } finally {
    useAcpMutationLock.setState((s) => {
      const { [agentId]: _released, ...pending } = s.pending;
      return { pending };
    });
  }
}
