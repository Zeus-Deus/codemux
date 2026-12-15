import { invoke } from "@tauri-apps/api/core";

export interface HermesProfile {
  schema_version: number;
  host: string;
  installation: string;
  root: string;
  id: string;
  home: string;
  identity: string;
}
export interface HermesCatalog {
  state: "ready" | "unsupported";
  message: string | null;
  session: {
    modes?: {
      currentModeId: string;
      availableModes: Array<{ id: string; name: string; description?: string }>;
    };
    models?: {
      currentModelId: string;
      availableModels: Array<{
        modelId: string;
        name: string;
        description?: string;
        _meta?: { provider?: string };
      }>;
    };
  };
}

export const listHermesProfiles = () => invoke<HermesProfile[]>("hermes_profiles");
export const getHermesBinding = (threadId: string) =>
  invoke<{ profile: HermesProfile; permission_mode?: string | null } | null>("hermes_binding", { threadId });
export const getHermesCatalog = (profile: HermesProfile) =>
  invoke<HermesCatalog>("hermes_catalog", { profile });
export const disconnectHermes = (profile: HermesProfile) =>
  invoke<void>("hermes_disconnect", { profile });
