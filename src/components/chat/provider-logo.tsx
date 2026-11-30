import { cn } from "@/lib/utils";
import { whiteMarkClass } from "@/components/icons/preset-icon";
import type { AgentChatProviderKind } from "@/tauri/types";

// Reuse the branded marks Codemux already ships for the preset bar
// (`src/components/icons/preset-icon.tsx`). Vite's asset-URL import
// hands us a resolved path string — we render it via `<img>` so the
// SVG is treated as a self-contained asset rather than inlined markup.
import acpIcon from "@/assets/preset-icons/chat-agent.svg";
import antigravityIcon from "@/assets/preset-icons/antigravity.svg";
import claudeIcon from "@/assets/preset-icons/claude.svg";
import codexIcon from "@/assets/preset-icons/codex.svg";
import cursorIcon from "@/assets/preset-icons/cursor-agent.svg";
import grokIcon from "@/assets/preset-icons/grok.svg";
import hermesIcon from "@/assets/preset-icons/hermes.png";
import opencodeIcon from "@/assets/preset-icons/opencode.svg";

const PROVIDER_ICON_MAP: Record<AgentChatProviderKind, string> = {
  claude: claudeIcon,
  codex: codexIcon,
  cursor: cursorIcon,
  grok: grokIcon,
  antigravity: antigravityIcon,
  hermes: hermesIcon,
  acp: acpIcon,
  opencode: opencodeIcon,
};

const PROVIDER_LABEL: Record<AgentChatProviderKind, string> = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  grok: "Grok",
  antigravity: "Antigravity",
  hermes: "Hermes",
  acp: "Custom agent",
  opencode: "OpenCode",
};

/** The provider's display name, as the logo's alt text reads it. */
export function providerLabel(provider: AgentChatProviderKind): string {
  return PROVIDER_LABEL[provider];
}

interface Props {
  provider: AgentChatProviderKind;
  className?: string;
}

export function ProviderLogo({ provider, className }: Props) {
  return (
    <img
      src={PROVIDER_ICON_MAP[provider]}
      alt={PROVIDER_LABEL[provider]}
      data-provider={provider}
      // Same marks, same problem: `codex` is a white-only silhouette, so it
      // has to flip with the scheme or the provider chip renders empty.
      className={cn("shrink-0 object-contain", whiteMarkClass(provider), className)}
    />
  );
}
