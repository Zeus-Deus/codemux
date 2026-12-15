import { useSyncExternalStore, type ReactNode } from "react";
import { registry } from "./registry";
import { TOOL_RENDERER_AREA } from "@/sdk/areas";
import type { ToolCallView, ToolRendererData } from "@/sdk/host";

export interface PluginToolRenderer {
  id: string;
  render: (props: { call: ToolCallView }) => ReactNode;
}

let cachedFor: readonly unknown[] | null = null;
let byTool = new Map<string, PluginToolRenderer>();

export function findPluginToolRenderer(tool: string): PluginToolRenderer | null {
  const items = registry.getArea(TOOL_RENDERER_AREA);
  if (items.length === 0) return null;
  if (items !== cachedFor) {
    cachedFor = items;
    byTool = new Map();
    for (const c of items) {
      const data = c.data as ToolRendererData | undefined;
      if (!data || typeof data.tool !== "string" || typeof data.render !== "function") continue;
      if (!byTool.has(data.tool)) byTool.set(data.tool, { id: c.id, render: data.render });
    }
  }
  return byTool.get(tool) ?? null;
}

const subscribeRenderers = (fn: () => void) => registry.subscribeArea(TOOL_RENDERER_AREA, fn);
const snapshotRenderers = () => registry.getArea(TOOL_RENDERER_AREA);

export function usePluginToolRenderer(tool: string): PluginToolRenderer | null {
  useSyncExternalStore(subscribeRenderers, snapshotRenderers, snapshotRenderers);
  return findPluginToolRenderer(tool);
}
