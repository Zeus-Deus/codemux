import { create } from "zustand";
import {
  providerAccountAdd,
  providerAccountRemove,
  providerAccountRename,
  providerAccountSetDefault,
  providerAccountsList,
  providerAccountsRefresh,
  providerAccountThread,
  type AgentChatStartSessionInput,
  type ProviderAccount,
  type ProviderAccountsState,
} from "@/tauri/commands";

export type AccountProvider = "claude" | "codex";

export const DEFAULT_ACCOUNT_ID = "default";

const START_EXTRA_KEY = "provider_account_id";

interface ProviderAccountsStore {
  accounts: ProviderAccount[] | null;
  defaults: Record<string, string>;
  picks: Record<string, string>;
  autoPicks: Record<string, boolean>;
  load: (force?: boolean) => Promise<void>;
  refresh: () => Promise<void>;
  add: (provider: AccountProvider, label: string) => Promise<ProviderAccount>;
  rename: (accountId: string, label: string) => Promise<void>;
  remove: (accountId: string) => Promise<void>;
  setDefault: (provider: AccountProvider, accountId: string | null) => Promise<void>;
  pick: (provider: AccountProvider, threadId: string, accountId: string, auto?: boolean) => void;
  pickerRequest: { provider: AccountProvider; threadId: string; seq: number } | null;
  bindingRevisions: Record<string, number>;
  bindingChanged: (provider: AccountProvider, threadId: string) => void;
  requestPicker: (provider: AccountProvider, threadId: string) => void;
}

export const pickKey = (provider: string, threadId: string) => `${provider}:${threadId}`;

let loadFlight: Promise<void> | null = null;
let refreshFlight: Promise<void> | null = null;

function accept(state: ProviderAccountsState): void {
  useProviderAccounts.setState({ accounts: state.accounts, defaults: state.defaults });
}

export const useProviderAccounts = create<ProviderAccountsStore>((set, get) => ({
  accounts: null,
  defaults: {},
  picks: {},
  autoPicks: {},
  load: async (force = false) => {
    if (get().accounts && !force) return;
    loadFlight ??= providerAccountsList()
      .then(accept)
      .finally(() => {
        loadFlight = null;
      });
    await loadFlight;
  },
  refresh: () => {
    refreshFlight ??= providerAccountsRefresh()
      .then(accept)
      .finally(() => { refreshFlight = null; });
    return refreshFlight;
  },
  add: async (provider, label) => {
    const account = await providerAccountAdd(provider, label);
    await get().load(true);
    return account;
  },
  rename: async (accountId, label) => accept(await providerAccountRename(accountId, label)),
  remove: async (accountId) => {
    accept(await providerAccountRemove(accountId));
    set((s) => ({
      picks: Object.fromEntries(Object.entries(s.picks).filter(([, id]) => id !== accountId)),
    }));
  },
  setDefault: async (provider, accountId) => accept(await providerAccountSetDefault(provider, accountId)),
  pick: (provider, threadId, accountId, auto = false) =>
    set((s) => {
      const key = pickKey(provider, threadId);
      return { picks: { ...s.picks, [key]: accountId }, autoPicks: { ...s.autoPicks, [key]: auto } };
    }),
  pickerRequest: null,
  bindingRevisions: {},
  bindingChanged: (provider, threadId) =>
    set((s) => {
      const key = pickKey(provider, threadId);
      return { bindingRevisions: { ...s.bindingRevisions, [key]: (s.bindingRevisions[key] ?? 0) + 1 } };
    }),
  requestPicker: (provider, threadId) =>
    set((s) => ({ pickerRequest: { provider, threadId, seq: (s.pickerRequest?.seq ?? 0) + 1 } })),
}));

export function accountsFor(accounts: ProviderAccount[] | null, provider: string): ProviderAccount[] {
  return (accounts ?? []).filter((a) => a.provider === provider);
}

export function accountName(account: ProviderAccount | undefined | null): string {
  if (!account) return "Removed account";
  return account.label ?? "Default";
}

export function defaultAccountSignedIn(
  accounts: ProviderAccount[],
  defaults: Record<string, string>,
  provider: string,
): boolean | null | undefined {
  const id = defaults[provider];
  if (!id || id === DEFAULT_ACCOUNT_ID) return undefined;
  const account = accountsFor(accounts, provider).find((a) => a.id === id);
  return account?.identity.signed_in;
}

export function withAccountPick(
  provider: AccountProvider,
  input: AgentChatStartSessionInput,
): AgentChatStartSessionInput {
  const picked = useProviderAccounts.getState().picks[pickKey(provider, input.thread_id)];
  if (!picked) return input;
  const extra =
    input.extra && typeof input.extra === "object" && !Array.isArray(input.extra)
      ? (input.extra as Record<string, unknown>)
      : {};
  return { ...input, extra: { ...extra, [START_EXTRA_KEY]: picked } };
}

export async function startsOnSignedInAccount(
  provider: string,
  threadId: string,
): Promise<boolean> {
  if (provider !== "claude" && provider !== "codex") return false;
  try {
    const store = useProviderAccounts.getState();
    await store.load(true);
    const resolved = await providerAccountThread(threadId, provider);
    const id = (resolved.bound ? null : useProviderAccounts.getState().picks[pickKey(provider, threadId)]) ?? resolved.account_id;
    if (id === DEFAULT_ACCOUNT_ID) return false;
    const find = () => accountsFor(useProviderAccounts.getState().accounts, provider).find((a) => a.id === id);
    if (find()?.identity.signed_in !== true) await store.refresh();
    return find()?.identity.signed_in === true;
  } catch {
    return false;
  }
}
