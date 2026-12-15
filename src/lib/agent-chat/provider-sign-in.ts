import { toast } from "@/lib/toast";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import {
  activateWorkspace,
  getOrCreateHomeWorkspace,
  openProviderInstallTerminal,
  openProviderLoginTerminal,
} from "@/tauri/commands";
import type { AgentChatProviderKind } from "@/tauri/types";

export async function signInToProvider(
  provider: AgentChatProviderKind,
  loginCommand: string | null | undefined,
  workspaceId: string | null,
): Promise<void> {
  try {
    const target = workspaceId ?? (await getOrCreateHomeWorkspace());
    await openProviderLoginTerminal(target, provider);
    useChatDraftStore.getState().setActiveDraft(null);
    await activateWorkspace(target);
    return;
  } catch (error) {
    console.warn(`[provider-sign-in] terminal for ${provider} failed:`, error);
  }
  if (!loginCommand) {
    toast.error("Couldn't open a terminal to sign in");
    return;
  }
  try {
    await navigator.clipboard.writeText(loginCommand);
    toast.success(`Copied — run \`${loginCommand}\` in a terminal`);
  } catch {
    toast.error(`Run \`${loginCommand}\` in a terminal to sign in`);
  }
}

export async function installProvider(
  provider: AgentChatProviderKind,
  name: string,
): Promise<void> {
  try {
    const target = await getOrCreateHomeWorkspace();
    await openProviderInstallTerminal(target, provider);
    useChatDraftStore.getState().setActiveDraft(null);
    await activateWorkspace(target);
  } catch (error) {
    console.warn(`[provider-sign-in] install terminal for ${provider} failed:`, error);
    toast.error(`Couldn't open a terminal to install ${name}`);
  }
}
