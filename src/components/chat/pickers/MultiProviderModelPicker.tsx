import { useHermes, hermesProfileKey } from "@/stores/hermes-store";
import { Sheet, SheetTrigger } from "@/components/ui/sheet";
import { MobilePickerContent } from "@/components/mobile/mobile-sheet";
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { ChatGptConnection } from "@/components/auth/chatgpt-connection";
import { CustomAcpModels } from "./CustomAcpModels";
import { selectedAcpCatalog, useCustomAcp } from "@/stores/custom-acp-store";
import { HermesProfileModels } from "./HermesProfileModels";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Check, ChevronDown, Settings2, Star, Zap } from "lucide-react";

import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { Spinner } from "@/components/ui/spinner";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { sessionProviderLabel } from "@/lib/agent-chat/session-mentions";
import { fallbackModelLabel } from "@/lib/agent-chat/capability-defaults";
import { useSwitchHint } from "@/lib/agent-chat/provider-switch";
import { cn } from "@/lib/utils";
import { IS_MAC } from "@/lib/keybind-utils";
import {
  pickerFavoriteKey,
  usePickerFavorites,
} from "@/stores/picker-favorites-store";
import {
  refreshProviderCapabilitiesForIntent,
  selectCapabilities,
  selectError,
  selectModel,
  useProviderCapabilities,
} from "@/stores/provider-capabilities-store";
import { useProviderHealth } from "@/stores/provider-health-store";
import type {
  AgentChatProviderKind,
  ChatModelInfo,
  ProviderChatCapabilities,
  ProviderHealthReport,
} from "@/tauri/types";

import { ProviderLogo } from "../provider-logo";
import { focusCmdkOnOpen } from "./focus-cmdk-root";
import {
  CONTEXT_ROW_POPOVER,
  CONTEXT_ROW_TRIGGER,
  FOOTER_TRIGGER,
  FOOTER_TRIGGER_ICON_ONLY,
  leafModelName,
  type PickerPlacement,
} from "./footer-trigger";
import { Kbd } from "@/components/ui/kbd";
import { useDisabledProviders } from "@/lib/agent-chat/provider-enablement";
import { accountName, useProviderAccounts } from "@/stores/provider-accounts-store";
import type { ProviderAccount } from "@/tauri/commands";
import { useNativeCapabilities } from "../use-native-capabilities";
import { accountSummary, useThreadAccount, type ThreadAccountView } from "../use-thread-account";
import { AccountBadge, AccountListHeader } from "./provider-account-parts";
import { ScrollEdgeFade, useScrollEdges } from "@/components/ui/scroll-edge-fade";
import { useUIStore } from "@/stores/ui-store";
import {
  ReasoningStrip,
  reasoningDescription,
  reasoningTriggerSuffix,
  resolveReasoning,
  type ReasoningControls,
} from "./reasoning-strip";

const ALL_PROVIDERS: ReadonlyArray<{
  kind: AgentChatProviderKind;
  label: string;
}> = [
  { kind: "claude", label: "Claude" },
  { kind: "codex", label: "Codex" },
  { kind: "cursor", label: "Cursor" },
  { kind: "grok", label: "Grok" },
  { kind: "antigravity", label: "Antigravity" },
  { kind: "hermes", label: "Hermes" },
  { kind: "acp", label: "Custom agents" },
  { kind: "opencode", label: "OpenCode" },
];

/**
 * Filter `ALL_PROVIDERS` by an optional allowed-set. When `allowed` is
 * undefined every provider is returned (chat behavior). When `allowed`
 * is supplied (settings: commits is claude-only because the commit-
 * message backend in `src-tauri/src/ai.rs:generate_commit_message`
 * hardcodes the claude CLI), only those entries appear in the rail and
 * in the cross-provider search results. Kept as a pure helper so we
 * don't have to thread the predicate through every internal function.
 */
function filterProviders(
  allowed: ReadonlyArray<AgentChatProviderKind> | undefined,
): typeof ALL_PROVIDERS {
  if (!allowed || allowed.length === 0) return ALL_PROVIDERS;
  const allowedSet = new Set(allowed);
  return ALL_PROVIDERS.filter((p) => allowedSet.has(p.kind));
}

type ProviderErrorKind =
  "not_installed" | "not_authenticated" | "harvest_failed" | "unknown";

interface ParsedProviderError {
  kind: ProviderErrorKind;
  detail: string | null;
}

function parseProviderError(error: string | null): ParsedProviderError | null {
  if (!error) return null;
  const colonIdx = error.indexOf(":");
  const head = colonIdx >= 0 ? error.slice(0, colonIdx) : error;
  const detail =
    colonIdx >= 0 ? error.slice(colonIdx + 1).trim() || null : null;
  switch (head) {
    case "codex_not_installed":
    case "cursor_not_installed":
    case "grok_not_installed":
    case "antigravity_not_installed":
    case "opencode_not_installed":
      return { kind: "not_installed", detail };
    case "codex_not_authenticated":
    case "cursor_not_authenticated":
    case "grok_not_authenticated":
    case "antigravity_not_authenticated":
    case "opencode_not_authenticated":
      return { kind: "not_authenticated", detail };
    case "codex_harvest_failed":
    case "cursor_harvest_failed":
    case "grok_harvest_failed":
    case "antigravity_harvest_failed":
    case "opencode_harvest_failed":
      return { kind: "harvest_failed", detail };
    default:
      return { kind: "unknown", detail: error };
  }
}

function healthCapabilityError(
  provider: "grok" | "antigravity",
  report: ProviderHealthReport | null,
): string | null {
  if (!report || report.status !== "error") return null;
  const detail = report.message ?? `${providerDisplayLabel(provider)} is unavailable.`;
  if (!report.installed) return `${provider}_not_installed: ${detail}`;
  if (report.login_command || detail.toLowerCase().includes("not authenticated")) {
    return `${provider}_not_authenticated: ${detail}`;
  }
  return `${provider}_harvest_failed: ${detail}`;
}

function providerErrorTooltipLabel(parsed: ParsedProviderError): string {
  switch (parsed.kind) {
    case "not_installed":
      return "Not installed";
    case "not_authenticated":
      return "Not signed in";
    case "harvest_failed":
    case "unknown":
      return "Unavailable";
  }
}

interface Props {
  hermesThreadId?: string | null;
  hermesProjectPath?: string | null;
  customAgentsAllowed?: boolean;
  provider: AgentChatProviderKind;
  model: string | null;
  onProviderModelChange: (
    provider: AgentChatProviderKind,
    model: string | null,
  ) => void;
  disabled?: boolean;
  allowedProviders?: ReadonlyArray<AgentChatProviderKind>;
  openSignal?: number;
  leafLabel?: boolean;
  iconOnly?: boolean;
  placement?: PickerPlacement;
  reasoning?: ReasoningControls;
}

interface ResolvedRow {
  model: ChatModelInfo;
  provider: AgentChatProviderKind;
}

type RailKey = AgentChatProviderKind | "favorites";

interface AcpRailEntry {
  id: string;
  name: string;
}

const JUMP_MOD_LABEL = IS_MAC ? "⌘" : "Ctrl+";

const REVEAL_GAP_FLOOR_PX = 96;

function revealFits(trigger: HTMLElement, revealWidth: number): boolean {
  if (trigger.parentElement?.childElementCount === 1) return true;
  let el: HTMLElement | null = trigger;
  for (let depth = 0; el && depth < 3; depth++, el = el.parentElement) {
    for (let sib = el.nextElementSibling; sib; sib = sib.nextElementSibling) {
      if (parseFloat(getComputedStyle(sib).flexGrow) > 0) {
        return sib.getBoundingClientRect().width - REVEAL_GAP_FLOOR_PX >= revealWidth;
      }
    }
  }
  return false;
}

export function MultiProviderModelPicker({
  hermesThreadId, hermesProjectPath, customAgentsAllowed = true,
  provider,
  model,
  onProviderModelChange,
  disabled,
  allowedProviders,
  openSignal,
  leafLabel = false,
  iconOnly = false,
  placement = "footer",
  reasoning,
}: Props) {
  const inContextRow = placement === "context-row";
  const acpBinding = useCustomAcp(s => hermesThreadId ? s.bindings[hermesThreadId] : undefined);
  const acpSelection = useCustomAcp(s => hermesThreadId ? s.selections[hermesThreadId] : undefined);
  const acpAgents = useCustomAcp(s => s.agents);
  const acpFixed = !!acpBinding;
  const activeAcpAgentId = provider === "acp" ? acpBinding?.agent_id ?? acpSelection ?? null : null;
  const [open, setOpen] = useState(false);
  const [showProviders, setShowProviders] = useState(false);
  const [railKey, setRailKey] = useState<RailKey>(provider);
  const [railAcpAgentId, setRailAcpAgentId] = useState<string | null>(activeAcpAgentId);
  const [query, setQuery] = useState("");
  const switchHint = useSwitchHint(hermesThreadId, provider, railKey);

  const claudeAccount = useThreadAccount("claude", hermesThreadId);
  const codexAccount = useThreadAccount("codex", hermesThreadId);
  const accountView = (kind: RailKey): ThreadAccountView | null =>
    kind === "claude" && claudeAccount.multi
      ? claudeAccount
      : kind === "codex" && codexAccount.multi
        ? codexAccount
        : null;
  const currentAccount = accountView(provider)?.current ?? null;
  const pickerRequest = useProviderAccounts((s) => s.pickerRequest);
  const lastPickerRequest = useRef(pickerRequest?.seq);
  const requestedRail = useRef<RailKey | null>(null);
  useEffect(() => {
    if (!pickerRequest || pickerRequest.seq === lastPickerRequest.current) return;
    lastPickerRequest.current = pickerRequest.seq;
    if (pickerRequest.threadId !== hermesThreadId || disabled) return;
    requestedRail.current = pickerRequest.provider;
    setOpen(true);
  }, [pickerRequest, hermesThreadId, disabled]);
  useEffect(() => {
    if (!open) return;
    if (claudeAccount.multi) claudeAccount.refreshIdentities();
    if (codexAccount.multi) codexAccount.refreshIdentities();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Consume the open signal exactly once per increment. Tracking the
  // last-seen value in a ref (instead of gating on `openSignal &&
  // !disabled`) prevents the picker from spontaneously reopening every
  // time `disabled` flips back to false — e.g. on session start/restart
  // — after `/model` has been used once in the pane's lifetime.
  const lastSignal = useRef(openSignal);
  useEffect(() => {
    if (openSignal !== lastSignal.current) {
      lastSignal.current = openSignal;
      if (!disabled) setOpen(true);
    }
  }, [openSignal, disabled]);
  const disabledProviders = useDisabledProviders();
  const visibleProviders = useMemo(
    () => filterProviders(provider === "acp" && acpFixed ? ["acp"] : allowedProviders)
      .filter(p => p.kind !== "acp" || customAgentsAllowed)
      .filter(p => p.kind === provider || !disabledProviders.has(p.kind)),
    [allowedProviders, provider, acpFixed, customAgentsAllowed, disabledProviders],
  );
  const acpAllowed = customAgentsAllowed && visibleProviders.some(p => p.kind === "acp");
  // Like T3 Code's provider instances, every configured custom agent is its
  // own rail entry, so a fresh install shows none. A chat bound to an agent
  // only offers that agent; a disabled agent stays visible while selected.
  const acpRailEntries = useMemo<ReadonlyArray<AcpRailEntry>>(() => {
    if (!acpAllowed) return [];
    if (acpBinding) {
      const agent = acpAgents?.find(a => a.id === acpBinding.agent_id);
      return [{ id: acpBinding.agent_id, name: agent?.name ?? acpBinding.catalog.agent_name }];
    }
    return (acpAgents ?? [])
      .filter(a => a.enabled || a.id === activeAcpAgentId)
      .map(a => ({ id: a.id, name: a.name }));
  }, [acpAllowed, acpBinding, acpAgents, activeAcpAgentId]);
  const railProviders = useMemo(
    () => visibleProviders.filter(p => p.kind !== "acp"),
    [visibleProviders],
  );

  useEffect(() => {
    if (open && acpAllowed) void useCustomAcp.getState().loadAgents().catch(() => {});
  }, [open, acpAllowed]);

  useEffect(() => {
    if (!open) return;
    for (const visibleProvider of visibleProviders) {
      void refreshProviderCapabilitiesForIntent(visibleProvider.kind);
    }
  }, [open, visibleProviders]);

  // Reset the rail + search to the active provider whenever the
  // popover opens. Lets the picker stay in sync with external
  // provider changes (session resume, settings restore) without
  // clobbering the user's manual rail clicks while the popover is
  // open.
  useEffect(() => {
    if (open) {
      setShowProviders(false);
      setRailKey(requestedRail.current ?? provider);
      requestedRail.current = null;
      setRailAcpAgentId(activeAcpAgentId);
      setQuery("");
    }
  }, [open, provider, activeAcpAgentId]);

  const allCaps = useProviderCapabilities();
  const acpCatalog = useCustomAcp(s => selectedAcpCatalog(s, hermesThreadId));
  const hermesModelLabel = useHermes(s => {
    const profile = hermesThreadId ? s.selections[hermesThreadId] : undefined;
    return profile ? s.catalogs[hermesProfileKey(profile)]?.value?.session.models?.availableModels.find(m => m.modelId === model)?.name : undefined;
  });
  const codexCatalog = useNativeCapabilities("codex", hermesThreadId, false);
  const codexAccountId = codexCatalog.accountId;
  useEffect(() => {
    if (open && codexAccountId) void useProviderCapabilities.getState().refreshAccount("codex", codexAccountId);
  }, [open, codexAccountId]);
  const claudeCaps = allCaps.claude;
  const codexCaps = codexCatalog.caps;
  const codexError = codexCatalog.error;
  const railError = (kind: RailKey): string | null =>
    kind === "grok"
      ? grokAvailabilityError
      : kind === "antigravity"
        ? antigravityAvailabilityError
        : kind === "codex"
          ? codexError
          : errorForRail(kind, allCaps);
  const cursorCaps = allCaps.cursor;
  const grokCaps = allCaps.grok;
  const antigravityCaps = allCaps.antigravity;
  const opencodeCaps = allCaps.opencode;
  const grokHealthReport = useProviderHealth((state) => state.slots.grok.report);
  const antigravityHealthReport = useProviderHealth(
    (state) => state.slots.antigravity.report,
  );
  const grokAvailabilityError =
    allCaps.grokError ?? healthCapabilityError("grok", grokHealthReport);
  const antigravityAvailabilityError =
    allCaps.antigravityError ??
    healthCapabilityError("antigravity", antigravityHealthReport);

  const favoritesArray = usePickerFavorites((s) => s.favorites);
  const favoritesSet = useMemo(() => new Set(favoritesArray), [favoritesArray]);

  const visibleFavoritesCount = useMemo(() => {
    if (!allowedProviders || allowedProviders.length === 0) {
      return favoritesArray.length;
    }
    const allowedSet = new Set(allowedProviders);
    return favoritesArray.filter((key) => {
      const sep = key.indexOf("::");
      if (sep < 0) return false;
      return allowedSet.has(key.slice(0, sep) as AgentChatProviderKind);
    }).length;
  }, [favoritesArray, allowedProviders]);

  const rowsByProvider = useMemo<
    Record<AgentChatProviderKind, ResolvedRow[]>
  >(() => {
    return {
      claude: rowsFromCaps("claude", claudeCaps),
      codex: rowsFromCaps("codex", codexCaps),
      cursor: rowsFromCaps("cursor", cursorCaps),
      grok: rowsFromCaps("grok", grokCaps),
      antigravity: rowsFromCaps("antigravity", antigravityCaps),
      hermes: [],
      acp: [],
      opencode: rowsFromCaps("opencode", opencodeCaps),
    };
  }, [claudeCaps, codexCaps, cursorCaps, grokCaps, antigravityCaps, opencodeCaps]);

  const visibleRows = useMemo<ResolvedRow[]>(() => {
    const trimmed = query.trim().toLowerCase();
    const allRows = visibleProviders.flatMap(
      (p) => rowsByProvider[p.kind] ?? [],
    );
    const base = trimmed
      ? allRows.filter((row) => matchesQuery(row, trimmed))
      : railKey === "favorites"
        ? allRows.filter((row) =>
            favoritesSet.has(pickerFavoriteKey(row.provider, row.model.id)),
          )
        : (rowsByProvider[railKey] ?? []);

    // Two-level sort:
    //   1. Favorites bubble to the very top of every list (rail-only,
    //      cross-provider search, and the favorites tab itself —
    //      where it's a no-op since every row is starred).
    //   2. Within the non-favorites group, free-tier OpenCode models
    //      bubble above paid ones. Some upstreams (OpenRouter, Venice,
    //      Vercel, …) rotate which models are free month-to-month, so
    //      surfacing them up top makes the rotation discoverable
    //      without forcing the user to scroll the long federated list.
    // Within each tier we preserve the upstream insertion order so the
    // capability harvest's order isn't reshuffled.
    return base.slice().sort((a, b) => {
      const aFav = favoritesSet.has(pickerFavoriteKey(a.provider, a.model.id));
      const bFav = favoritesSet.has(pickerFavoriteKey(b.provider, b.model.id));
      if (aFav && !bFav) return -1;
      if (!aFav && bFav) return 1;
      if (a.model.is_free && !b.model.is_free) return -1;
      if (!a.model.is_free && b.model.is_free) return 1;
      return 0;
    });
  }, [query, railKey, rowsByProvider, favoritesSet, visibleProviders]);

  const jumpRowsRef = useRef<ResolvedRow[]>([]);
  jumpRowsRef.current = visibleRows.slice(0, 9);
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat) return;
      const mod = IS_MAC
        ? event.metaKey && !event.ctrlKey
        : event.ctrlKey && !event.metaKey;
      if (!mod || event.shiftKey || event.altKey) return;
      const digitMatch = /^(?:Digit|Numpad)([1-9])$/.exec(event.code);
      if (!digitMatch) return;
      const row = jumpRowsRef.current[Number(digitMatch[1]) - 1];
      if (!row) return;
      event.preventDefault();
      event.stopPropagation();
      onProviderModelChange(row.provider, row.model.id);
      setOpen(false);
      setQuery("");
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onProviderModelChange]);

  const selectedKey = `${provider}::${model ?? ""}`;

  const capsForCurrentProvider = provider === "codex" ? codexCaps : selectCapabilities(allCaps, provider);
  const resolvedModel = useMemo(
    () => selectModel(capsForCurrentProvider, model),
    [capsForCurrentProvider, model],
  );
  const resolvedModelId = resolvedModel?.id ?? model;

  const triggerLabel = useMemo(() => {
    if (provider === "acp") return acpCatalog?.capabilities.models.find(m => m.id === model)?.label ?? model ?? "Agent default";
    if (provider === "hermes" && model === "profile_default") return "Profile default";
    if (provider === "hermes" && hermesModelLabel) return hermesModelLabel;
    if (!capsForCurrentProvider && !model) return "Loading…";
    if (resolvedModel) return resolvedModel.label;
    if (model) return fallbackModelLabel(model);
    return capsForCurrentProvider?.models[0]?.label ?? "Select model";
  }, [capsForCurrentProvider, model, resolvedModel, provider, hermesModelLabel, acpCatalog]);

  const triggerReveal = [
    resolvedModel?.sub_provider,
    currentAccount ? accountName(currentAccount) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  const triggerDetails = useMemo(() => {
    const via = resolvedModel?.sub_provider ? `via ${resolvedModel.sub_provider}` : null;
    const tail = currentAccount
      ? [providerDisplayLabel(provider), accountName(currentAccount)]
      : [resolvedModel?.description ?? null];
    return [via, ...tail].filter(Boolean).join(" · ");
  }, [resolvedModel, currentAccount, provider]);
  const triggerTitle = triggerDetails ? `${triggerLabel} · ${triggerDetails}` : triggerLabel;
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const [listNode, setListNode] = useState<HTMLDivElement | null>(null);
  const listEdges = useScrollEdges(listNode);
  const mobile = useMobileLayout();
  const showReveal = !mobile && !iconOnly && !leafLabel && triggerReveal !== "";
  const revealRef = useRef<HTMLSpanElement | null>(null);
  const [revealWidth, setRevealWidth] = useState(0);
  useLayoutEffect(() => {
    setRevealWidth(showReveal ? (revealRef.current?.scrollWidth ?? 0) : 0);
  }, [showReveal, triggerReveal]);
  const [revealOn, setRevealOn] = useState(false);
  const measureReveal = (e: { currentTarget: HTMLElement }) => {
    if (showReveal) setRevealOn(revealFits(e.currentTarget, revealWidth));
  };
  const revealing = showReveal && revealOn;

  const resolvedReasoning = reasoning
    ? resolveReasoning(
        reasoning.model,
        reasoning.effortValue,
        reasoning.contextWindowValue,
        reasoning.labelMap,
        reasoning.serviceTier,
      )
    : null;
  const reasoningSuffix =
    reasoning && !reasoning.hideInTrigger ? reasoningTriggerSuffix(resolvedReasoning) : null;
  const reasoningSummary = reasoningDescription(resolvedReasoning);
  const accelerated = resolvedReasoning?.accelerated ?? false;
  const modelText = leafLabel
    ? leafModelName(triggerLabel, sessionProviderLabel(provider))
    : triggerLabel;
  const triggerAriaLabel = iconOnly
    ? `Model: ${triggerLabel}${reasoningSummary ? `; ${reasoningSummary}` : ""}`
    : reasoningSummary
      ? `${triggerLabel}; ${reasoningSummary}`
      : undefined;

  const pickedAccount = accountView(railKey)?.current;
  const providerName = railKey === "favorites" ? "Favorites"
    : railKey === "acp" ? acpRailEntries.find((entry) => entry.id === railAcpAgentId)?.name ?? "Custom agent"
    : providerDisplayLabel(railKey);
  const Root = mobile ? Sheet : Popover;
  const Trigger = mobile ? SheetTrigger : PopoverTrigger;
  return (
    <Root open={open} onOpenChange={(v) => { if (!v || !disabled) setOpen(v); }}>
      <Tooltip open={!revealing && tooltipOpen && !open} onOpenChange={setTooltipOpen}>
        <Trigger asChild>
          <TooltipTrigger asChild>
            <button
              type="button"
              disabled={disabled}
              data-testid="multi-provider-model-picker-trigger"
              className={cn(
                "group/model",
                inContextRow
                  ? cn(CONTEXT_ROW_TRIGGER, "shrink")
                  : cn(
                      FOOTER_TRIGGER,
                      iconOnly ? FOOTER_TRIGGER_ICON_ONLY : "min-w-15 shrink",
                    ),
                showReveal && [
                  "relative z-10 transition-[color,background-color,margin] duration-150 ease-out motion-reduce:transition-none",
                  "only:hover:-mr-(--model-reveal-w) only:focus-visible:-mr-(--model-reveal-w) only:data-[state=open]:-mr-(--model-reveal-w)",
                  "focus-visible:bg-sel",
                ],
              )}
              style={
                showReveal
                  ? ({ "--model-reveal-w": `${revealWidth}px` } as CSSProperties)
                  : undefined
              }
              aria-label={triggerAriaLabel}
              onPointerEnter={measureReveal}
              onFocus={measureReveal}
            >
              {currentAccount ? (
                <span className="relative mr-1 inline-flex shrink-0">
                  <ProviderLogo provider={provider} className="size-3.5 shrink-0" />
                  <AccountBadge account={currentAccount} current />
                </span>
              ) : (
                <ProviderLogo provider={provider} className="size-3.5 shrink-0" />
              )}
              {!iconOnly && (
                <>
                  <span className="flex min-w-0 items-center">
                    {showReveal && (
                      <span
                        ref={revealRef}
                        data-testid="multi-provider-model-picker-reveal"
                        className={cn(
                          "inline-flex w-0 shrink-0 overflow-hidden whitespace-nowrap text-subtle-foreground opacity-0 transition-[width,opacity] duration-150 ease-out motion-reduce:transition-none",
                          revealOn && [
                            "group-hover/model:w-(--model-reveal-w) group-hover/model:opacity-100",
                            "group-focus-visible/model:w-(--model-reveal-w) group-focus-visible/model:opacity-100",
                            "group-data-[state=open]/model:w-(--model-reveal-w) group-data-[state=open]/model:opacity-100",
                          ],
                        )}
                      >
                        {triggerReveal}
                        <span aria-hidden className="mx-1">
                          ·
                        </span>
                      </span>
                    )}
                    <span className="max-w-45 truncate">
                      {modelText}
                      {reasoningSuffix && (
                        <span data-testid="model-picker-reasoning-label">
                          {" · "}
                          {reasoningSuffix}
                        </span>
                      )}
                    </span>
                  </span>
                  {accelerated && (
                    <Zap
                      aria-hidden
                      data-testid="fast-mode-indicator"
                      className="size-3 fill-current"
                    />
                  )}
                  {!inContextRow && (
                    <ChevronDown className="size-3 shrink-0 text-subtle-foreground" />
                  )}
                </>
              )}
            </button>
          </TooltipTrigger>
        </Trigger>
        <TooltipContent
          side="top"
          sideOffset={6}
          aria-label={triggerTitle}
          className="flex-col items-start gap-0.5"
        >
          <span>{triggerLabel}</span>
          {triggerDetails && <span className="text-subtle-foreground">{triggerDetails}</span>}
          {reasoningSummary && <span className="text-subtle-foreground">{reasoningSummary}</span>}
        </TooltipContent>
      </Tooltip>
      <ModelPickerContent
        mobile={mobile}
        inContextRow={inContextRow}
        onDismiss={() => setOpen(false)}
        onBack={showProviders ? () => setShowProviders(false) : undefined}
      >
        {mobile && !showProviders && (
          <button
            type="button"
            className="mobile-model-provider"
            onClick={() => setShowProviders(true)}
          >
            {railKey === "favorites" ? <Star size={16} aria-hidden /> : <ProviderLogo provider={railKey} className="size-4" />}
            <span className="min-w-0 flex-1 truncate text-left">
              {providerName}{pickedAccount && ` · ${accountName(pickedAccount)}`}
            </span>
            <span className="text-label text-muted-foreground">Providers</span>
            <ChevronDown size={16} aria-hidden />
          </button>
        )}
        {/* External: Bare fr tracks have an automatic minimum that lets long model names widen the grid. */}
        <div className="grid h-80 min-h-40 shrink grid-cols-[minmax(0,2fr)_minmax(0,5fr)] grid-rows-[minmax(0,1fr)] gap-x-1.5 overflow-hidden">
          <ProviderRail
            providers={railProviders}
            acpEntries={acpRailEntries}
            selectedAcpAgentId={railAcpAgentId}
            onSelectAcp={(agentId) => {
              setShowProviders(false);
              setRailKey("acp");
              setRailAcpAgentId(agentId);
              setQuery("");
            }}
            selected={railKey}
            current={provider}
            currentAcpAgentId={activeAcpAgentId}
            accountView={accountView}
            onChooseAccount={(kind, account) => {
              setShowProviders(false);
              setRailKey(kind);
              setQuery("");
              void accountView(kind)?.choose(account);
            }}
            onManageAccounts={
              claudeAccount.multi || codexAccount.multi
                ? () => {
                    setOpen(false);
                    useUIStore.getState().setShowSettings(true, "providers");
                  }
                : undefined
            }
            favoritesCount={visibleFavoritesCount}
            getCount={(kind) => rowsByProvider[kind]?.length ?? 0}
            getError={railError}
            onSelect={(next) => {
              setShowProviders(false);
              setRailKey(next);
              setQuery("");
              if (
                (next === "grok" && grokAvailabilityError) ||
                (next === "antigravity" && antigravityAvailabilityError)
              ) {
                void (async () => {
                  try {
                    await useProviderHealth
                      .getState()
                      .refresh(next, { force: true });
                  } finally {
                    await useProviderCapabilities.getState().refresh(next);
                  }
                })();
              }
            }}
          />
          <div className="flex min-h-0 min-w-0 flex-col">
            {railKey === "acp" && acpAllowed ? <CustomAcpModels disabled={disabled} agentId={railAcpAgentId} threadId={hermesThreadId} projectPath={hermesProjectPath} active={provider === "acp" && activeAcpAgentId === railAcpAgentId} model={provider === "acp" ? model : null} onSelect={value => { onProviderModelChange("acp", value); }} /> : railKey === "hermes" ? <HermesProfileModels onProfileChange={() => onProviderModelChange("hermes", "profile_default")} threadId={hermesThreadId} projectPath={hermesProjectPath} model={provider === "hermes" ? model : null} onSelect={(model) => { onProviderModelChange("hermes", model); setOpen(false); }} /> : <Command label="Search models" shouldFilter={false} className="h-auto min-h-0 flex-1 bg-transparent">
              <CommandInput
                placeholder={mobile ? "Search all models" : "Search every provider's models…"}
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                value={query}
                onValueChange={setQuery}
              />
              {(() => {
                const view = accountView(railKey);
                return view && !query.trim() ? (
                  <AccountListHeader view={view} providerLabel={providerDisplayLabel(railKey as AgentChatProviderKind)} />
                ) : null;
              })()}
              <div className="relative flex min-h-0 flex-1 flex-col">
                <CommandList
                  ref={setListNode}
                  data-testid="multi-provider-model-list"
                  className="max-h-none flex-1 overflow-y-auto px-0 pb-1.5 thin-scrollbar"
                >
                  <CommandEmpty>
                    <ModelListEmptyState
                      railKey={railKey}
                      query={query}
                      caps={capsForRail(
                        railKey,
                        claudeCaps,
                        codexCaps,
                        cursorCaps,
                        grokCaps,
                        antigravityCaps,
                        opencodeCaps,
                      )}
                      error={railError(railKey)}
                    />
                  </CommandEmpty>
                  {visibleRows.length === 0 ? (
                    <LoadingFallback
                      railKey={railKey}
                      caps={capsForRail(
                        railKey,
                        claudeCaps,
                        codexCaps,
                        cursorCaps,
                        grokCaps,
                        antigravityCaps,
                        opencodeCaps,
                      )}
                      error={railError(railKey)}
                      query={query}
                    />
                  ) : (
                    visibleRows.map((row, index) => {
                      const isActive =
                        row.provider === provider &&
                        row.model.id === resolvedModelId;
                      const key = pickerFavoriteKey(row.provider, row.model.id);
                      return (
                        <ModelRow
                          key={key}
                          row={row}
                          isActive={isActive}
                          isFavorite={favoritesSet.has(key)}
                          showProvider={query.trim() !== "" || railKey === "favorites"}
                          jumpLabel={
                            !mobile && index < 9 ? `${JUMP_MOD_LABEL}${index + 1}` : null
                          }
                          onSelect={() => {
                            onProviderModelChange(row.provider, row.model.id);
                            setOpen(false);
                            setQuery("");
                          }}
                          onToggleFavorite={() =>
                            usePickerFavorites
                              .getState()
                              .toggle(row.provider, row.model.id)
                          }
                        />
                      );
                    })
                  )}
                </CommandList>
                <ScrollEdgeFade edge="top" visible={listEdges.top} style={{ right: "0.5rem" }} data-testid="multi-provider-model-list-top-fade" />
                <ScrollEdgeFade edge="bottom" visible={listEdges.bottom} style={{ right: "0.5rem" }} data-testid="multi-provider-model-list-bottom-fade" />
              </div>
            </Command>}
          </div>
        </div>
        {reasoning ? (
          <ReasoningStrip
            controls={reasoning}
            disabled={disabled}
            note={
              switchHint ? (
                <span data-testid="provider-switch-hint">{switchHint}</span>
              ) : null
            }
          />
        ) : switchHint ? (
          <div
            data-testid="provider-switch-hint"
            className="shrink-0 border-t border-line bg-background px-3.5 py-2.5 text-label text-subtle-foreground"
          >
            {switchHint}
          </div>
        ) : null}
        <span className="sr-only" data-active-key={selectedKey} />
      </ModelPickerContent>
    </Root>
  );
}

function ModelPickerContent({
  mobile, inContextRow, onDismiss, onBack, children,
}: {
  mobile: boolean;
  inContextRow: boolean;
  onDismiss: () => void;
  onBack?: () => void;
  children: React.ReactNode;
}) {
  if (mobile) {
    return (
      <MobilePickerContent
        title={onBack ? "Choose provider" : "Choose model"}
        onBack={onBack}
        onDismiss={onDismiss}
      >
        <div className="mobile-model-picker" data-providers={!!onBack}>{children}</div>
      </MobilePickerContent>
    );
  }
  return (
    <PopoverContent
      // A provider rail and model list of a set height (they scroll on
      // their own instead of growing the popup) over the strip that sets
      // the current model's effort, speed and context. In a short window
      // the lists give up height first, and past that the popup itself
      // scrolls, so the strip is never cut off.
      className="thin-scrollbar flex max-h-(--radix-popover-content-available-height) w-145 max-w-[calc(100vw-2rem)] flex-col overflow-x-hidden overflow-y-auto rounded-xl p-0"
      aria-label="Choose model"
      {...(inContextRow ? CONTEXT_ROW_POPOVER : { align: "start" as const })}
      // Keep the popup inside the chat column's gutter on phones.
      collisionPadding={16}
      onOpenAutoFocus={focusCmdkOnOpen}
    >
      {children}
    </PopoverContent>
  );
}

const RAIL_ROW =
  "flex h-7.5 w-full min-w-0 items-center gap-2.5 rounded-sm px-2 text-left text-body-sm text-foreground transition-[color,background-color] duration-100 hover:bg-sel data-[selected=true]:bg-sel data-[selected=true]:font-semibold";

function ProviderRail({
  providers,
  acpEntries,
  selectedAcpAgentId,
  onSelectAcp,
  selected,
  current,
  currentAcpAgentId = null,
  accountView = () => null,
  onChooseAccount = () => {},
  onManageAccounts,
  favoritesCount,
  getCount,
  getError,
  onSelect,
}: {
  providers: ReadonlyArray<{ kind: AgentChatProviderKind; label: string }>;
  acpEntries: ReadonlyArray<AcpRailEntry>;
  selectedAcpAgentId: string | null;
  onSelectAcp: (agentId: string) => void;
  selected: RailKey;
  current?: AgentChatProviderKind;
  currentAcpAgentId?: string | null;
  accountView?: (kind: RailKey) => ThreadAccountView | null;
  onChooseAccount?: (kind: AgentChatProviderKind, account: ProviderAccount) => void;
  onManageAccounts?: () => void;
  favoritesCount: number;
  getCount: (kind: AgentChatProviderKind) => number;
  getError: (kind: AgentChatProviderKind) => string | null;
  onSelect: (next: RailKey) => void;
}) {
  const railRef = useRef<HTMLDivElement | null>(null);
  const railEdges = useScrollEdges(railRef);
  const healthSlots = useProviderHealth((state) => state.slots);
  return (
    <TooltipProvider delayDuration={200}>
      <div data-provider-rail className="flex min-h-0 min-w-0 flex-col py-1.5 pl-1.5">
        <div className="relative flex min-h-0 flex-1 flex-col">
          <div
            ref={railRef}
            className="no-scrollbar flex min-h-0 flex-1 flex-col gap-px overflow-y-auto overflow-x-hidden overscroll-contain"
            data-testid="multi-provider-rail"
            role="group"
            aria-label="Providers"
          >
            {favoritesCount > 0 ? (
              <button
                type="button"
                onClick={() => onSelect("favorites")}
                data-testid="provider-rail-favorites"
                data-selected={selected === "favorites" || undefined}
                aria-label="Favorites"
                aria-pressed={selected === "favorites"}
                title={`Favorites · ${favoritesCount}`}
                className={cn(RAIL_ROW, "text-muted-foreground data-[selected=true]:text-foreground")}
              >
                <Star className="size-3.5 shrink-0" aria-hidden />
                <span className="truncate">Favorites</span>
              </button>
            ) : null}
            {providers.map((p) => {
              const isSelected = selected === p.kind;
              const count = getCount(p.kind);
              const error = getError(p.kind);
              const parsedError = parseProviderError(error);
              const isUnavailable = parsedError !== null;
              const authLabel = healthSlots[p.kind]?.report?.auth_label ?? null;
              const view = accountView(p.kind);
              if (view) {
                return view.options.map((account) => (
                  <AccountRailEntry
                    key={`${p.kind}:${account.id}`}
                    kind={p.kind}
                    label={p.label}
                    account={account}
                    view={view}
                    selected={isSelected && account.id === view.current?.id}
                    onChoose={() => onChooseAccount(p.kind, account)}
                  />
                ));
              }
              const inUse = current === p.kind && !isSelected;
              return (
                <Tooltip key={p.kind}>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      onClick={() => onSelect(p.kind)}
                      data-testid={`provider-rail-${p.kind}`}
                      data-selected={isSelected || undefined}
                      data-unavailable={isUnavailable || undefined}
                      aria-label={p.label}
                      aria-pressed={isSelected}
                      className={cn(
                        RAIL_ROW,
                        isUnavailable && "text-subtle-foreground data-[selected=true]:text-foreground",
                      )}
                    >
                      <ProviderLogo
                        provider={p.kind}
                        className={cn("size-3.5 shrink-0", isUnavailable && "opacity-50")}
                      />
                      <span className="min-w-0 flex-1 truncate">{p.label}</span>
                      {inUse && (
                        <span
                          role="img"
                          aria-label="In use now"
                          className="size-1.25 shrink-0 rounded-full bg-subtle-foreground"
                        />
                      )}
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="right" sideOffset={8}>
                    <div className="flex items-center gap-2">
                      <span>{p.label}</span>
                      {!isUnavailable && count > 0 ? (
                        <span className="text-muted-foreground tabular-nums">{count}</span>
                      ) : null}
                    </div>
                    {parsedError ? (
                      <div className="mt-0.5 text-muted-foreground">
                        {providerErrorTooltipLabel(parsedError)}
                      </div>
                    ) : authLabel ? (
                      <div className="mt-0.5 text-muted-foreground">{authLabel}</div>
                    ) : null}
                  </TooltipContent>
                </Tooltip>
              );
            })}
            {acpEntries.map((agent) => {
              const isSelected = selected === "acp" && selectedAcpAgentId === agent.id;
              const inUse =
                current === "acp" && currentAcpAgentId === agent.id && !isSelected;
              return (
                <button
                  key={`acp:${agent.id}`}
                  type="button"
                  onClick={() => onSelectAcp(agent.id)}
                  data-testid={`provider-rail-acp-${agent.id}`}
                  data-selected={isSelected || undefined}
                  aria-label={agent.name}
                  aria-pressed={isSelected}
                  title={agent.name}
                  className={RAIL_ROW}
                >
                  <ProviderLogo provider="acp" className="size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 truncate">{agent.name}</span>
                  {inUse && (
                    <span
                      role="img"
                      aria-label="In use now"
                      className="size-1.25 shrink-0 rounded-full bg-subtle-foreground"
                    />
                  )}
                </button>
              );
            })}
          </div>
          <ScrollEdgeFade edge="top" visible={railEdges.top} data-testid="multi-provider-rail-top-fade" />
          <ScrollEdgeFade edge="bottom" visible={railEdges.bottom} data-testid="multi-provider-rail-bottom-fade" />
        </div>
        {onManageAccounts && (
          <button
            type="button"
            onClick={onManageAccounts}
            data-testid="provider-rail-manage-accounts"
            aria-label="Manage accounts"
            className={cn(RAIL_ROW, "mt-1 shrink-0 text-muted-foreground hover:text-foreground")}
          >
            <Settings2 className="size-3.5 shrink-0" aria-hidden />
            <span className="truncate">Manage accounts</span>
          </button>
        )}
      </div>
    </TooltipProvider>
  );
}

function AccountRailEntry({
  kind,
  label,
  account,
  view,
  selected,
  onChoose,
}: {
  kind: AgentChatProviderKind;
  label: string;
  account: ProviderAccount;
  view: ThreadAccountView;
  selected: boolean;
  onChoose: () => void;
}) {
  const isCurrent = account.id === view.current?.id;
  const waitsForTurn = !isCurrent && view.bound && view.busy;
  const blocked =
    !view.ready ||
    (!isCurrent &&
      (account.identity.signed_in === false || waitsForTurn || (view.bound && view.switching !== null)));
  const name = accountName(account);
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          onClick={blocked ? undefined : onChoose}
          aria-disabled={blocked || undefined}
          data-testid={`provider-rail-${kind}-${account.id}`}
          data-selected={selected || undefined}
          aria-label={`${label} · ${name}`}
          aria-pressed={isCurrent}
          className={cn(
            RAIL_ROW,
            "aria-disabled:cursor-default aria-disabled:text-subtle-foreground aria-disabled:hover:bg-transparent",
          )}
        >
          <span className="relative inline-flex shrink-0">
            <ProviderLogo provider={kind} className="size-3.5 shrink-0" />
            <AccountBadge account={account} current={isCurrent} />
          </span>
          <span className="min-w-0 flex-1 truncate">
            {label} <span className="font-normal text-subtle-foreground">· {name}</span>
          </span>
          {view.switching === account.id && <Spinner className="size-3" aria-hidden />}
        </button>
      </TooltipTrigger>
      <TooltipContent side="right" sideOffset={8} className="flex-col items-start gap-0.5">
        <span>
          {label} <span className="text-muted-foreground">·</span> {accountSummary(account)}
        </span>
        {waitsForTurn && <span className="text-subtle-foreground">Accounts can be switched once this turn finishes.</span>}
      </TooltipContent>
    </Tooltip>
  );
}

function capsForRail(
  rail: RailKey,
  claudeCaps: ProviderChatCapabilities | null,
  codexCaps: ProviderChatCapabilities | null,
  cursorCaps: ProviderChatCapabilities | null,
  grokCaps: ProviderChatCapabilities | null,
  antigravityCaps: ProviderChatCapabilities | null,
  opencodeCaps: ProviderChatCapabilities | null,
): ProviderChatCapabilities | null {
  switch (rail) {
    case "claude":
      return claudeCaps;
    case "codex":
      return codexCaps;
    case "cursor":
      return cursorCaps;
    case "grok":
      return grokCaps;
    case "antigravity":
      return antigravityCaps;
    case "opencode":
      return opencodeCaps;
    case "acp":
    case "hermes":
    case "favorites":
      return null;
  }
}

function errorForRail(
  rail: RailKey,
  state: Parameters<typeof selectError>[0],
): string | null {
  if (rail === "favorites") return null;
  return selectError(state, rail);
}

function ModelRow({
  row,
  isActive,
  isFavorite,
  showProvider = false,
  jumpLabel,
  onSelect,
  onToggleFavorite,
}: {
  row: ResolvedRow;
  isActive: boolean;
  isFavorite: boolean;
  showProvider?: boolean;
  jumpLabel?: string | null;
  onSelect: () => void;
  onToggleFavorite: () => void;
}) {
  const { model, provider } = row;
  const driverLabel = providerDisplayLabel(provider);
  const detail = [model.sub_provider, model.description].filter(Boolean).join(" · ");
  const title = [driverLabel, detail].filter(Boolean).join(" · ");
  return (
    <CommandItem
      value={`${provider}::${model.id}`}
      onSelect={onSelect}
      data-testid="multi-provider-model-row"
      data-active={isActive || undefined}
      data-favorite={isFavorite || undefined}
      title={title}
      className="group h-7.5 min-h-7.5 w-full cursor-pointer gap-2.5 py-0 data-[active=true]:bg-sel"
    >
      {showProvider && (
        <ProviderLogo provider={provider} className="size-3.5 shrink-0" />
      )}
      <span
        className={cn(
          "max-w-[60%] shrink-0 truncate text-foreground",
          isActive && "font-semibold",
        )}
      >
        {model.label}
      </span>
      <span
        data-testid="multi-provider-model-row-detail"
        className="min-w-0 flex-1 truncate text-label text-subtle-foreground"
      >
        {detail}
      </span>
      {model.is_free ? (
        <span
          className="shrink-0 rounded-sm bg-ok-soft px-1.5 text-caption font-medium text-ok"
          data-testid="model-row-free-badge"
          aria-label="Free model"
        >
          Free
        </span>
      ) : null}
      {isActive && <Check className="size-3.5 shrink-0 text-foreground" aria-label="In use" />}
      {jumpLabel ? (
        <Kbd
          aria-hidden
          data-testid="model-row-jump-chip"
          className="hidden group-data-[selected=true]:inline-flex pointer-coarse:hidden!"
        >
          {jumpLabel}
        </Kbd>
      ) : null}
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onToggleFavorite();
        }}
        onPointerDown={(e) => e.stopPropagation()}
        onMouseDown={(e) => e.stopPropagation()}
        data-testid="model-row-favorite-toggle"
        data-slot="command-shortcut"
        data-favorite={isFavorite || undefined}
        aria-pressed={isFavorite}
        aria-label={isFavorite ? "Remove from favorites" : "Add to favorites"}
        className={cn(
          "-mr-1 inline-flex size-6 shrink-0 items-center justify-center rounded-sm transition-[color,opacity] duration-100 hover:text-foreground",
          isFavorite
            ? "text-foreground"
            : "text-subtle-foreground opacity-0 group-hover:opacity-100 group-data-[selected=true]:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100",
        )}
      >
        <Star
          className="size-3.5"
          fill={isFavorite ? "currentColor" : "none"}
        />
      </button>
    </CommandItem>
  );
}

function ModelListEmptyState({
  railKey,
  query,
  caps,
  error,
}: {
  railKey: RailKey;
  query: string;
  caps: ProviderChatCapabilities | null;
  error: string | null;
}) {
  const trimmed = query.trim();
  if (trimmed.length > 0) {
    return (
      <div className="px-4 py-6 text-center text-label text-muted-foreground">
        No models match{" "}
        <span className="font-medium text-foreground">"{trimmed}"</span>
      </div>
    );
  }
  if (railKey === "favorites") {
    return (
      <div className="px-4 py-6 text-center text-label text-muted-foreground">
        <p className="font-medium text-foreground">No favorites yet</p>
        <p className="mt-1">Click the star on any model row to favorite it.</p>
      </div>
    );
  }
  if (railKey === "opencode") {
    const parsed = parseProviderError(error);
    if (parsed?.kind === "not_installed") {
      return (
        <div className="px-4 py-6 text-center text-label text-muted-foreground">
          <p className="font-medium text-foreground">
            OpenCode not detected on your system
          </p>
          <p className="mt-1">
            Install the <code className="rounded-sm bg-sel px-1 font-mono">opencode</code>{" "}
            CLI to access federated model providers.
          </p>
          <p className="mt-2">
            <a
              href="https://opencode.ai"
              target="_blank"
              rel="noreferrer noopener"
              className="text-foreground underline-offset-4 hover:underline"
            >
              opencode.ai
            </a>
          </p>
        </div>
      );
    }
    if (error) {
      return (
        <div className="px-4 py-6 text-center text-label text-muted-foreground">
          OpenCode harvest failed:{" "}
          <span className="text-foreground">{error}</span>
        </div>
      );
    }
    if (caps && caps.models.length === 0) {
      return (
        <div className="px-4 py-6 text-center text-label text-muted-foreground">
          <p className="font-medium text-foreground">No connected providers</p>
          <p className="mt-1">
            Run{" "}
            <code className="rounded-sm bg-sel px-1 font-mono">opencode auth login</code>{" "}
            to configure upstream credentials.
          </p>
        </div>
      );
    }
  }
  if (railKey === "codex") {
    const parsed = parseProviderError(error);
    if (parsed?.kind === "not_installed") {
      return (
        <div className="px-4 py-6 text-center text-label text-muted-foreground">
          <p className="font-medium text-foreground">
            Codex not detected on your system
          </p>
          <p className="mt-1">
            Install the <code className="rounded-sm bg-sel px-1 font-mono">codex</code> CLI
            and ensure it is on your PATH.
          </p>
          <p className="mt-2">
            <a
              href="https://github.com/openai/codex"
              target="_blank"
              rel="noreferrer noopener"
              className="text-foreground underline-offset-4 hover:underline"
            >
              github.com/openai/codex
            </a>
          </p>
        </div>
      );
    }
    if (parsed?.kind === "not_authenticated") {
      return (
        <div className="px-4 py-6 text-center text-label text-muted-foreground">
          <p className="font-medium text-foreground">Codex is not signed in</p>
          <div className="mt-3"><ChatGptConnection onboarding /></div>
          <p className="mt-3">Or use your existing CLI account with <code className="rounded-sm bg-sel px-1 font-mono">codex login</code>.</p>
        </div>
      );
    }
    if (parsed?.kind === "harvest_failed" || parsed?.kind === "unknown") {
      return (
        <div className="px-4 py-6 text-center text-label text-muted-foreground">
          Codex harvest failed:{" "}
          <span className="text-foreground">
            {parsed.detail ?? error ?? ""}
          </span>
        </div>
      );
    }
  }
  if (railKey === "grok") {
    const parsed = parseProviderError(error);
    if (parsed?.kind === "not_installed") {
      return (
        <div className="px-4 py-6 text-center text-label text-muted-foreground">
          <p className="font-medium text-foreground">
            Grok not detected on your system
          </p>
          <p className="mt-1">
            Install the <code className="rounded-sm bg-sel px-1 font-mono">grok</code> CLI
            and ensure it is on your PATH.
          </p>
        </div>
      );
    }
    if (parsed?.kind === "not_authenticated") {
      return (
        <div className="px-4 py-6 text-center text-label text-muted-foreground">
          <p className="font-medium text-foreground">Grok is not signed in</p>
          <p className="mt-1">
            {parsed.detail ?? (
              <>
                Run{" "}
                <code className="rounded-sm bg-sel px-1 font-mono">
                  grok login --device-auth
                </code>{" "}
                or set <code className="rounded-sm bg-sel px-1 font-mono">XAI_API_KEY</code>
                , then try again.
              </>
            )}
          </p>
        </div>
      );
    }
    if (parsed?.kind === "harvest_failed" || parsed?.kind === "unknown") {
      return (
        <div className="px-4 py-6 text-center text-label text-muted-foreground">
          Grok model discovery failed: {" "}
          <span className="text-foreground">
            {parsed.detail ?? error ?? ""}
          </span>
        </div>
      );
    }
  }
  if (railKey === "antigravity") {
    const parsed = parseProviderError(error);
    if (parsed?.kind === "not_installed") {
      return (
        <div className="px-4 py-6 text-center text-label text-muted-foreground">
          <p className="font-medium text-foreground">
            Antigravity not detected on your system
          </p>
          <p className="mt-1">
            Install the Antigravity CLI and ensure{" "}
            <code className="rounded-sm bg-sel px-1 font-mono">agy</code> is on your PATH.
          </p>
        </div>
      );
    }
    if (parsed?.kind === "not_authenticated") {
      return (
        <div className="px-4 py-6 text-center text-label text-muted-foreground">
          <p className="font-medium text-foreground">
            Antigravity is not signed in
          </p>
          <p className="mt-1">
            Run{" "}
            <code className="rounded-sm bg-sel px-1 font-mono">agy acp --login</code>{" "}
            to sign in with Google, then reopen this list.
          </p>
        </div>
      );
    }
    if (parsed?.kind === "harvest_failed" || parsed?.kind === "unknown") {
      return (
        <div className="px-4 py-6 text-center text-label text-muted-foreground">
          Antigravity model discovery failed:{" "}
          <span className="text-foreground">
            {parsed.detail ?? error ?? ""}
          </span>
        </div>
      );
    }
  }
  if (caps && caps.models.length === 0) {
    return (
      <div className="px-4 py-6 text-center text-label text-muted-foreground">
        No models available
      </div>
    );
  }
  return null;
}

function LoadingFallback({
  railKey,
  caps,
  error,
  query,
}: {
  railKey: RailKey;
  caps: ProviderChatCapabilities | null;
  error: string | null;
  query: string;
}) {
  const trimmed = query.trim();
  if (railKey === "favorites") {
    return null;
  }
  const hasEmptyState =
    trimmed.length > 0 ||
    error !== null ||
    (caps !== null && caps.models.length === 0);
  if (hasEmptyState) {
    return null;
  }
  return (
    <div
      className="space-y-2 px-3 py-2"
      data-testid={`multi-provider-loading-${railKey}`}
    >
      {Array.from({ length: 4 }).map((_, i) => (
        <div key={i} className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <Skeleton className="h-3 w-24" />
            <Skeleton className="mt-1 h-2 w-16" />
          </div>
        </div>
      ))}
    </div>
  );
}

function rowsFromCaps(
  provider: AgentChatProviderKind,
  caps: ProviderChatCapabilities | null,
): ResolvedRow[] {
  if (!caps) return [];
  return caps.models.map((model) => ({ provider, model }));
}

function matchesQuery(row: ResolvedRow, query: string): boolean {
  const haystack: string[] = [
    row.model.label.toLowerCase(),
    row.model.id.toLowerCase(),
    providerDisplayLabel(row.provider).toLowerCase(),
  ];
  if (row.model.sub_provider) {
    haystack.push(row.model.sub_provider.toLowerCase());
  }
  return haystack.some((s) => s.includes(query));
}

function providerDisplayLabel(provider: AgentChatProviderKind): string {
  switch (provider) {
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "cursor":
      return "Cursor";
    case "acp":
      return "Custom agents";
    case "hermes":
      return "Hermes";
    case "grok":
      return "Grok";
    case "antigravity":
      return "Antigravity";
    case "opencode":
      return "OpenCode";
  }
}
