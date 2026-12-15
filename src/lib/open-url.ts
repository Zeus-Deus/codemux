import { openUrl } from "@tauri-apps/plugin-opener";

import { toast } from "@/lib/toast";
import { parsePrUrl, resolvePrRoot } from "@/lib/pr-url";
import { resolveProvider } from "@/lib/source-control";
import { useAppStore } from "@/stores/app-store";
import { useSyncedSettingsStore } from "@/stores/synced-settings-store";
import { useUIStore } from "@/stores/ui-store";

export interface LinkGesture {
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  button?: number;
}

export interface OpenUrlOptions {
  event?: LinkGesture | null;
}

export function wantsBrowser(event: LinkGesture | null | undefined): boolean {
  return !!event && !!(event.ctrlKey || event.metaKey || event.shiftKey || event.button === 1);
}

export type PrLinkRoute =
  | { kind: "in-app"; projectRoot: string; number: number }
  | { kind: "unknown-repo"; slug: string; noun: string }
  | { kind: "browser" };

export function routeForUrl(url: string, options: OpenUrlOptions = {}): PrLinkRoute {
  if (wantsBrowser(options.event)) return { kind: "browser" };

  const settings = useSyncedSettingsStore.getState().settings.source_control;
  if (settings?.open_pr_links_in_browser) return { kind: "browser" };

  const parsed = parsePrUrl(url, settings?.custom_hosts);
  if (!parsed) return { kind: "browser" };

  const known = (useAppStore.getState().appState?.workspaces ?? []).flatMap((ws) => {
    const projectRoot = ws.project_root ?? ws.cwd;
    return ws.pr_url && projectRoot ? [{ url: ws.pr_url, projectRoot }] : [];
  });
  const projectRoot = resolvePrRoot(parsed, undefined, known);
  if (!projectRoot) {
    return {
      kind: "unknown-repo",
      slug: parsed.slug,
      noun: resolveProvider(parsed.kind).noun,
    };
  }
  return { kind: "in-app", projectRoot, number: parsed.number };
}

export type OpenUrlOutcome = "in-app" | "browser";

function browser(url: string): Promise<OpenUrlOutcome> {
  return openUrl(url)
    .then(() => "browser" as const)
    .catch((err) => {
      toast.error("Couldn't open the link", { description: String(err) });
      return "browser" as const;
    });
}

export async function openExternalUrl(
  url: string,
  options: OpenUrlOptions = {},
): Promise<OpenUrlOutcome> {
  const route = routeForUrl(url, options);

  if (route.kind === "in-app") {
    useUIStore
      .getState()
      .setShowPullRequests(true, {
        projectRoot: route.projectRoot,
        number: route.number,
        url,
      });
    return "in-app";
  }

  if (route.kind === "unknown-repo") {
    toast.info(`Opening this ${route.noun} in the browser`, {
      description: `${route.slug} isn't a project you have open in Codemux.`,
    });
  }

  return browser(url);
}
