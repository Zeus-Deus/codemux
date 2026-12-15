import { cn } from "@/lib/utils";
import { whiteMarkClass } from "@/components/icons/preset-icon";
import type { AgentChatProviderKind } from "@/tauri/types";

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
      className={cn("shrink-0 object-contain", whiteMarkClass(provider), className)}
    />
  );
}
