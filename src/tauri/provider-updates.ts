import { invoke } from "@tauri-apps/api/core";
import type { AgentChatProviderKind } from "./types";

export interface ProviderUpdateReport {
  provider: AgentChatProviderKind;
  installed_version: string | null;
  latest_version: string | null;
  available: boolean;
  manager: string;
  can_update: boolean;
  message: string | null;
}
export interface UpdateTarget { provider: AgentChatProviderKind; installation?: string }

export interface DeviceProvidersReport {
  host_id: number;
  helper_version: string | null;
  running_version: string | null;
  serve_alive: boolean | null;
  app_version: string;
  providers: ProviderUpdateReport[] | null;
  error: string | null;
}

interface DeviceHelperUpdate {
  host_id: number;
  status: "current" | "upgraded" | "skipped";
  from: string | null;
  to: string | null;
  message: string | null;
}

export const checkProviderUpdate = (target: UpdateTarget) =>
  invoke<ProviderUpdateReport>("agent_chat_provider_update_check", { ...target });
export const updateProvider = (target: UpdateTarget) =>
  invoke<ProviderUpdateReport>("agent_chat_provider_update", { ...target });
export const listLocalUpdates = (force: boolean) =>
  invoke<ProviderUpdateReport[]>("provider_updates_local", { force });
export const listDeviceUpdates = (hostId: number, force: boolean) =>
  invoke<DeviceProvidersReport>("provider_updates_device", { hostId, force });
export const updateDeviceHelper = (hostId: number) =>
  invoke<DeviceHelperUpdate>("device_helper_update", { hostId });
export const updateLocalProvider = (provider: AgentChatProviderKind) =>
  invoke<ProviderUpdateReport>("provider_update_local", { provider });
export const updateDeviceProvider = (hostId: number, provider: AgentChatProviderKind) =>
  invoke<ProviderUpdateReport>("provider_update_device", { hostId, provider });
