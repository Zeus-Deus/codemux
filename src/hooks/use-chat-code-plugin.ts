import { useMemo, useSyncExternalStore } from "react";
import { createCodePlugin, type CodeHighlighterPlugin } from "@streamdown/code";

import { buildChatCodeThemes } from "@/lib/shiki-chat-theme";
import type { ThemeColors } from "@/tauri/types";
import {
  getSyntaxThemeSnapshot,
  subscribeSyntaxTheme,
} from "./use-theme-colors";

const subscribers = new Set<() => void>();
let unsubscribeSyntax: (() => void) | null = null;

function subscribe(onStoreChange: () => void) {
  subscribers.add(onStoreChange);
  if (!unsubscribeSyntax) {
    unsubscribeSyntax = subscribeSyntaxTheme(() => {
      for (const notify of subscribers) notify();
    });
  }
  return () => {
    subscribers.delete(onStoreChange);
  };
}

function getSnapshot(): ThemeColors {
  return getSyntaxThemeSnapshot();
}

let cachedPlugin: { key: string; plugin: CodeHighlighterPlugin } | null = null;

export function useChatCodePlugin(): CodeHighlighterPlugin {
  const theme = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  return useMemo(() => {
    const themes = buildChatCodeThemes(theme);
    const key = String(themes[0].name);
    if (cachedPlugin?.key === key) return cachedPlugin.plugin;
    const plugin = createCodePlugin({ themes });
    cachedPlugin = { key, plugin };
    return plugin;
  }, [theme]);
}
