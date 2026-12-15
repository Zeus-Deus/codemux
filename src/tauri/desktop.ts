import { invoke } from "@tauri-apps/api/core";
import type { FeatureFlags } from "./types";

export const getFeatureFlags = () => invoke<FeatureFlags>("get_feature_flags");
export const setAgentChatEnabled = (enabled: boolean) =>
  invoke<void>("set_agent_chat_enabled", { enabled });
export const quitApp = () => invoke<void>("quit_app");
export const getRendererMode = () => invoke<string>("get_renderer_mode");
export const getPreciseWheelAvailable = () => invoke<boolean>("get_precise_wheel_available");
export const setWindowBackground = (color: string) => invoke<void>("set_window_background", { color });
export const touchWorkspace = (workspaceId: string) => invoke<void>("touch_workspace", { workspaceId });
