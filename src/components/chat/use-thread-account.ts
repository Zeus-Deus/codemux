import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "@/lib/toast";
import { useAgentChatStore } from "@/stores/agent-chat-store";
import {
  accountName,
  accountsFor,
  DEFAULT_ACCOUNT_ID,
  pickKey,
  useProviderAccounts,
  type AccountProvider,
} from "@/stores/provider-accounts-store";
import {
  providerAccountSwitchThread,
  providerAccountThread,
  type ProviderAccount,
  type ThreadAccount,
} from "@/tauri/commands";
import type { AgentChatProviderKind } from "@/tauri/types";

export const isAccountProvider = (provider: AgentChatProviderKind | string): provider is AccountProvider =>
  provider === "claude" || provider === "codex";

export function accountInitials(account: ProviderAccount): string {
  const words = accountName(account).trim().split(/\s+/).filter(Boolean);
  const letters = words.length > 1 ? words[0][0] + words[1][0] : (words[0]?.[0] ?? "?");
  return letters.toUpperCase();
}

export function accountSummary(account: ProviderAccount): string {
  if (account.identity.signed_in === false) return `${accountName(account)} · Not signed in`;
  return [accountName(account), account.identity.plan].filter(Boolean).join(" · ");
}

export interface ThreadAccountView {
  options: ProviderAccount[];
  multi: boolean;
  current: ProviderAccount | null;
  bound: boolean;
  ready: boolean;
  pending: boolean;
  thread: ThreadAccount | null;
  switching: string | null;
  busy: boolean;
  choose: (account: ProviderAccount) => Promise<void>;
  refreshIdentities: () => void;
}

export function useThreadAccount(
  provider: AgentChatProviderKind | string,
  threadId: string | null | undefined,
  enabled = true,
): ThreadAccountView {
  const supported = isAccountProvider(provider);
  const accounts = useProviderAccounts((s) => s.accounts);
  const picked = useProviderAccounts((s) =>
    threadId && supported ? s.picks[pickKey(provider, threadId)] : undefined,
  );
  const streaming = useAgentChatStore((s) => (threadId ? !!s.threads[threadId]?.streaming : false));
  const revision = useProviderAccounts((s) =>
    threadId && supported ? (s.bindingRevisions[pickKey(provider, threadId)] ?? 0) : 0,
  );
  const [lookup, setLookup] = useState<{ key: string; thread: ThreadAccount | null } | null>(null);
  const reads = useRef(0);
  const [switching, setSwitching] = useState<string | null>(null);
  const key = threadId && supported ? pickKey(provider, threadId) : null;
  const shownKey = useRef(key);
  shownKey.current = key;
  const options = useMemo(() => (supported ? accountsFor(accounts, provider) : []), [accounts, provider, supported]);
  const multi = enabled && supported && !!threadId && options.length > 1;

  useEffect(() => {
    if (enabled && supported) void useProviderAccounts.getState().load().catch(() => {});
  }, [enabled, supported]);

  const reload = useCallback(async () => {
    if (!threadId || !isAccountProvider(provider)) return;
    const read = ++reads.current;
    const readKey = pickKey(provider, threadId);
    try {
      const resolved = await providerAccountThread(threadId, provider);
      if (read !== reads.current) return;
      setLookup({ key: readKey, thread: resolved });
      const store = useProviderAccounts.getState();
      const existing = store.picks[readKey];
      if (!resolved.bound && (!existing || store.autoPicks[readKey])) {
        store.pick(provider, threadId, resolved.account_id, true);
      }
    } catch {
      if (read === reads.current) setLookup({ key: readKey, thread: null });
    }
  }, [threadId, provider]);

  useEffect(() => {
    setLookup((last) => (last?.thread && !last.thread.bound ? null : last));
  }, [streaming]);

  useEffect(() => {
    if (multi) void reload();
  }, [reload, multi, streaming, revision]);

  const answer = lookup && lookup.key === key ? lookup : null;
  const thread = answer?.thread ?? null;
  const ready = thread !== null;
  const pending = multi && answer === null;
  const bound = thread?.bound ?? false;
  const currentId = bound ? thread!.account_id : (picked ?? thread?.account_id ?? DEFAULT_ACCOUNT_ID);
  const current = options.find((a) => a.id === currentId) ?? options[0] ?? null;

  const choose = async (account: ProviderAccount) => {
    if (!threadId || !isAccountProvider(provider) || !ready) return;
    if (!bound) {
      useProviderAccounts.getState().pick(provider, threadId, account.id);
      return;
    }
    if (account.id === current?.id || streaming || switching) return;
    setSwitching(account.id);
    try {
      const moved = pickKey(provider, threadId);
      const outcome = await providerAccountSwitchThread(threadId, account.id);
      if (shownKey.current === moved) reads.current++;
      useProviderAccounts.getState().bindingChanged(provider, threadId);
      useAgentChatStore.setState((s) => {
        const slice = s.threads[threadId];
        return slice?.usageLimit ? { threads: { ...s.threads, [threadId]: { ...slice, usageLimit: null } } } : s;
      });
      toast.success(`Switched to ${accountName(account)}`, {
        description: outcome.carried
          ? "The conversation continues on this account."
          : "This account starts with fresh context; the transcript stays visible here.",
      });
    } catch (error) {
      toast.failure(`Couldn't switch to ${accountName(account)}`, error);
    } finally {
      setSwitching(null);
    }
  };

  const refreshIdentities = () => {
    const store = useProviderAccounts.getState();
    const unsure = options.some((a) => a.identity.signed_in !== true);
    void (unsure ? store.refresh() : store.load(true)).catch(() => {});
    if (multi && threadId && isAccountProvider(provider)) store.bindingChanged(provider, threadId);
  };

  return {
    options,
    multi,
    current,
    bound,
    ready,
    pending,
    thread,
    switching,
    busy: streaming,
    choose,
    refreshIdentities,
  };
}
