import { isRemoteClient } from "@/components/remote/is-remote-client";
import { adoptBundledPlugins } from "./bundled";
import {
  onPluginsChanged,
  pluginsGetDecisions,
  pluginsResume,
  pluginsRoot,
  pluginsSafeModeStatus,
  pluginsSetEnabled,
  pluginsStartupCheckpoint,
  pluginsWatch,
} from "./ipc";
import { onDiskChange, scanDiskPlugins } from "./runtime-loader";
import { setDecisionPersistence, usePluginsStore } from "./plugins-store";

const STARTUP_OK_MS = 10_000;

let started = false;
let watching = false;

export function pluginsSupported(): boolean {
  return typeof window !== "undefined" && !isRemoteClient();
}

async function watchDisk(): Promise<void> {
  if (watching) return;
  watching = true;
  await onPluginsChanged((id) => void onDiskChange(id));
  try {
    await pluginsWatch();
  } catch (error) {
    console.warn("[plugins] cannot watch the plugins folder", error);
  }
}

export async function startPlugins(): Promise<void> {
  if (started || !pluginsSupported()) return;
  started = true;
  let root;
  try {
    root = await pluginsRoot();
  } catch (error) {
    console.error("[plugins] plugin system unavailable", error);
    return;
  }
  const [decisions, safe] = await Promise.all([
    pluginsGetDecisions().catch(() => ({}) as Record<string, boolean>),
    pluginsSafeModeStatus().catch(() => null),
  ]);
  usePluginsStore.setState({
    rootPath: root.path,
    disabledByEnv: root.disabledByEnv,
    decisions,
    decisionsLoaded: true,
    paused: safe?.paused ?? false,
    pausedReason: safe?.reason ?? null,
  });
  setDecisionPersistence(pluginsSetEnabled);

  if (root.disabledByEnv) {
    await adoptBundledPlugins();
    return;
  }

  await armCrashCheckpoint().catch(() => undefined);

  await adoptBundledPlugins();
  await watchDisk();
  await scanDiskPlugins(false, { decisionsFresh: true });
}

let checkpointTimer: ReturnType<typeof setTimeout> | null = null;

async function armCrashCheckpoint(): Promise<void> {
  if (checkpointTimer) clearTimeout(checkpointTimer);
  checkpointTimer = null;
  await pluginsStartupCheckpoint("loading");
  checkpointTimer = setTimeout(() => {
    checkpointTimer = null;
    void pluginsStartupCheckpoint("ok").catch(() => undefined);
  }, STARTUP_OK_MS);
}

export function reloadPlugins(): Promise<void> {
  return scanDiskPlugins(true);
}


export async function resumePlugins(): Promise<void> {
  await armCrashCheckpoint();
  await pluginsResume();
  usePluginsStore.setState({ paused: false, pausedReason: null });
  await scanDiskPlugins(true);
}

export function resetBootForTests(): void {
  if (checkpointTimer) clearTimeout(checkpointTimer);
  checkpointTimer = null;
  started = false;
  watching = false;
}
