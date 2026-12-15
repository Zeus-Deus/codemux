import type { MessageDelivery } from "@/lib/agent-chat/message-delivery";
import {
  COMPOSER_ICON_CONTROL,
  COMPOSER_ROUND_CONTROL,
  COMPOSER_SEND,
} from "./composer-surface";
import { ChatGptPlanUsage } from "./chatgpt-plan-usage";
import { MessageDeliveryPicker } from "./MessageDeliveryPicker";
import {
  ArrowUp,
  Network,
  CornerDownRight,
  ListEnd,
  Plus,
  Square,
} from "lucide-react";
import { type ReactNode, type Ref } from "react";

import { cn } from "@/lib/utils";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { ChatMode } from "@/stores/agent-chat-store";
import type { ContextUsageSnapshot } from "@/tauri/events";
import type {
  AgentChatProviderKind,
  ChatModelInfo,
  PermissionModeOption,
} from "@/tauri/types";

import { ContextUsageMeter } from "./ContextUsageMeter";
import { useStopTooltip } from "./composer-interrupt";
import { type PickerPlacement } from "./pickers/footer-trigger";
import { ModelPicker } from "./pickers/ModelPicker";
import { MultiProviderModelPicker } from "./pickers/MultiProviderModelPicker";
import { PermissionModePicker } from "./pickers/PermissionModePicker";
import type { ReasoningControls } from "./pickers/reasoning-strip";

type SendAction = Exclude<MessageDelivery, "auto">;

const DELIVERY_SEND_LABEL: Record<SendAction, string> = {
  queue: "Queue message",
  steer: "Steer",
  interrupt: "Interrupt and send",
};

const DELIVERY_SEND_TITLE: Record<SendAction, string> = {
  queue: "Send after this turn finishes",
  steer: "Guide the current task without stopping tools",
  interrupt: "Stop current work and send",
};

const ATTACH_LABEL = "Add context or change mode";

function FooterTooltip({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="top" sideOffset={6}>
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

interface Props {
  hermesThreadId?: string | null;
  hermesProjectPath?: string | null;
  customAgentsAllowed?: boolean;
  provider: AgentChatProviderKind;
  model: string | null;
  permissionMode: string | null;
  effort: string | null;
  contextWindow: string | null;
  serviceTier?: string;
  activeModel: ChatModelInfo | null;
  effortLabelMap: Record<string, string>;
  permissionModes: PermissionModeOption[] | null;
  ultrathinkInBodyText: boolean;
  streaming: boolean;
  canSubmit: boolean;
  hasDraft?: boolean;
  delivery?: MessageDelivery;
  sendAction?: SendAction;
  supportsSteering?: boolean;
  onDeliveryChange?: (value: MessageDelivery) => void;
  showProviderPicker: boolean;
  showStopButton?: boolean;
  mode: ChatMode;
  onProviderModelChange: (
    provider: AgentChatProviderKind,
    model: string | null,
  ) => void;
  onModelChange: (model: string) => void;
  onPermissionModeChange: (mode: string) => void;
  onEffortChange: (effort: string) => void;
  onContextWindowChange: (value: string) => void;
  onServiceTierChange?: (serviceTier: string) => void;
  onSubmit: () => void;
  onBackgroundSubmit?: () => void;
  onStop: () => void;
  controlsDisabled: boolean;
  configurationDisabled?: boolean;
  onAttachClick?: () => void;
  attachDisabled?: boolean;
  attachOpen?: boolean;
  modelPickerOpenSignal?: number;
  permissionPickerOpenSignal?: number;
  contextUsage?: ContextUsageSnapshot | null;
  contextUsageSeedMaxTokens?: number | null;
  contextUsageProviderLabel?: string | null;
  onWorkflowsClick?: () => void;
  workflowsOpen?: boolean;
  gap?: ReactNode;
  gapRef?: Ref<HTMLDivElement>;
  modelLeafLabel?: boolean;
  modelIconOnly?: boolean;
  effortIconOnly?: boolean;
  accessIconOnly?: boolean;
  configInMenu?: boolean;
}

export function ComposerFooter({
  hermesThreadId, hermesProjectPath, customAgentsAllowed = true,
  provider,
  model,
  permissionMode,
  effort,
  contextWindow,
  serviceTier = "default",
  activeModel,
  effortLabelMap,
  permissionModes,
  ultrathinkInBodyText,
  streaming,
  canSubmit,
  hasDraft = canSubmit,
  delivery = "auto",
  supportsSteering = false,
  sendAction = delivery === "auto" ? (supportsSteering ? "steer" : "queue") : delivery,
  onDeliveryChange,
  showProviderPicker,
  showStopButton = true,
  mode,
  onProviderModelChange,
  onModelChange,
  onPermissionModeChange,
  onEffortChange,
  onContextWindowChange,
  onServiceTierChange = () => {},
  onSubmit,
  onBackgroundSubmit,
  onStop,
  controlsDisabled,
  configurationDisabled = controlsDisabled,
  onAttachClick,
  attachDisabled = controlsDisabled,
  attachOpen = false,
  modelPickerOpenSignal,
  permissionPickerOpenSignal,
  contextUsage = null,
  contextUsageSeedMaxTokens = null,
  contextUsageProviderLabel = null,
  onWorkflowsClick,
  workflowsOpen = false,
  gap = null,
  gapRef,
  modelLeafLabel = false,
  modelIconOnly = false,
  effortIconOnly = false,
  accessIconOnly = false,
  configInMenu = false,
}: Props) {
  const stopTooltip = useStopTooltip();

  return (
    <>
    <div
      data-testid="composer-controls-row"
      className="flex min-h-9 shrink-0 items-center gap-0.5 px-2 pb-2"
    >
      {onAttachClick && (
        <FooterTooltip label={ATTACH_LABEL}>
          <button
            type="button"
            onClick={onAttachClick}
            disabled={attachDisabled}
            data-testid="composer-attach-button"
            data-open={attachOpen || undefined}
            className={COMPOSER_ICON_CONTROL}
            aria-label={ATTACH_LABEL}
            aria-expanded={attachOpen}
          >
            <Plus className="size-3.5" />
          </button>
        </FooterTooltip>
      )}
      <div className="flex min-w-0 items-center gap-0.5">
        <ComposerSettings
          hermesThreadId={hermesThreadId}
          hermesProjectPath={hermesProjectPath}
          customAgentsAllowed={customAgentsAllowed}
          provider={provider}
          model={model}
          permissionMode={permissionMode}
          effort={effort}
          contextWindow={contextWindow}
          serviceTier={serviceTier}
          activeModel={activeModel}
          effortLabelMap={effortLabelMap}
          permissionModes={permissionModes}
          ultrathinkInBodyText={ultrathinkInBodyText}
          showProviderPicker={showProviderPicker}
          mode={mode}
          onProviderModelChange={onProviderModelChange}
          onModelChange={onModelChange}
          onPermissionModeChange={onPermissionModeChange}
          onEffortChange={onEffortChange}
          onContextWindowChange={onContextWindowChange}
          onServiceTierChange={onServiceTierChange}
          configurationDisabled={configurationDisabled}
          modelPickerOpenSignal={modelPickerOpenSignal}
          permissionPickerOpenSignal={permissionPickerOpenSignal}
          placement="footer"
          modelLeafLabel={modelLeafLabel}
          modelIconOnly={modelIconOnly}
          effortIconOnly={effortIconOnly}
          accessIconOnly={accessIconOnly}
          configInMenu={configInMenu}
        />
      </div>

      {/* The flexible hint pushes the meter to the end. justify-end on the
          gap itself would spill to the left, invisible to scrollWidth. */}
      <div
        ref={gapRef}
        data-testid="composer-gap"
        className="flex h-6.5 min-w-0 flex-1 items-center gap-2 pl-2"
      >
        <div className="flex min-w-0 flex-1 items-center justify-end">{gap}</div>
        <ContextUsageMeter
          usage={contextUsage}
          seedMaxTokens={contextUsageSeedMaxTokens}
          providerLabel={contextUsageProviderLabel}
        />
      </div>

      <div className="flex min-w-0 items-center gap-1">
        {onWorkflowsClick && (
          <WorkflowsToggle open={workflowsOpen} onClick={onWorkflowsClick} />
        )}
        {streaming && onDeliveryChange && <MessageDeliveryPicker value={delivery} supportsSteering={supportsSteering} disabled={controlsDisabled} onChange={onDeliveryChange} iconOnly={accessIconOnly} />}
        {streaming && onDeliveryChange && hasDraft ? (
          <FooterTooltip label={DELIVERY_SEND_TITLE[sendAction]}>
          <button
            type="button"
            onClick={onSubmit}
            disabled={!canSubmit}
            aria-label={DELIVERY_SEND_LABEL[sendAction]}
            className={cn(COMPOSER_ROUND_CONTROL, COMPOSER_SEND)}
          >
            {sendAction === "queue" ? <ListEnd className="size-3.5" /> : sendAction === "steer" ? <CornerDownRight className="size-3.5" /> : <ArrowUp className="size-3.5" />}
          </button>
          </FooterTooltip>
        ) : streaming && showStopButton ? (
          <FooterTooltip label={stopTooltip}>
          <button
            type="button"
            onClick={onStop}
            className={cn(COMPOSER_ROUND_CONTROL, COMPOSER_SEND)}
            aria-label="Stop"
          >
            <Square className="size-3" fill="currentColor" />
          </button>
          </FooterTooltip>
        ) : (
          <FooterTooltip label={onBackgroundSubmit ? "Send (Ctrl+Enter or Ctrl-click to send in background)" : "Send"}>
          <button
            type="button"
            onClick={(e) => {
              if (e.ctrlKey && onBackgroundSubmit) onBackgroundSubmit();
              else onSubmit();
            }}
            disabled={!canSubmit || streaming}
            className={cn(COMPOSER_ROUND_CONTROL, COMPOSER_SEND)}
            aria-label="Send"
          >
            <ArrowUp className="size-3.5" />
          </button>
          </FooterTooltip>
        )}
      </div>
    </div>
    <ChatGptPlanUsage provider={provider} />
    </>
  );
}

function WorkflowsToggle({ open, onClick }: { open: boolean; onClick: () => void }) {
  return (
    <FooterTooltip label="Dynamic workflows">
    <button
      type="button"
      data-testid="composer-workflows-toggle"
      aria-label="Open dynamic workflows"
      aria-pressed={open}
      onClick={onClick}
      className={COMPOSER_ICON_CONTROL}
    >
      <Network className="size-3.5" aria-hidden />
    </button>
    </FooterTooltip>
  );
}

type ComposerSettingsProps = Pick<
  Props,
  | "hermesThreadId"
  | "hermesProjectPath"
  | "customAgentsAllowed"
  | "provider"
  | "model"
  | "permissionMode"
  | "effort"
  | "contextWindow"
  | "serviceTier"
  | "activeModel"
  | "effortLabelMap"
  | "permissionModes"
  | "ultrathinkInBodyText"
  | "showProviderPicker"
  | "mode"
  | "onProviderModelChange"
  | "onModelChange"
  | "onPermissionModeChange"
  | "onEffortChange"
  | "onContextWindowChange"
  | "onServiceTierChange"
  | "configurationDisabled"
  | "modelPickerOpenSignal"
  | "permissionPickerOpenSignal"
  | "modelLeafLabel"
  | "modelIconOnly"
  | "effortIconOnly"
  | "accessIconOnly"
  | "configInMenu"
> & { placement: PickerPlacement };

export function ComposerSettings({
  hermesThreadId,
  hermesProjectPath,
  customAgentsAllowed = true,
  provider,
  model,
  permissionMode,
  effort,
  contextWindow,
  serviceTier = "default",
  activeModel,
  effortLabelMap,
  permissionModes,
  ultrathinkInBodyText,
  showProviderPicker,
  mode,
  onProviderModelChange,
  onModelChange,
  onPermissionModeChange,
  onEffortChange,
  onContextWindowChange,
  onServiceTierChange = () => {},
  configurationDisabled = false,
  modelPickerOpenSignal,
  permissionPickerOpenSignal,
  placement,
  modelLeafLabel = false,
  modelIconOnly = false,
  effortIconOnly = false,
  accessIconOnly = false,
  configInMenu = false,
}: ComposerSettingsProps) {
  const reasoning: ReasoningControls | undefined =
    provider === "acp"
      ? undefined
      : {
          model: activeModel,
          effortValue: effort,
          contextWindowValue: contextWindow,
          labelMap: effortLabelMap,
          ultrathinkInBodyText,
          serviceTier,
          onEffortChange,
          onContextWindowChange,
          onServiceTierChange,
          hideInTrigger: effortIconOnly,
        };
  return (
    <>
      {showProviderPicker || provider === "hermes" || provider === "acp" ? (
        <MultiProviderModelPicker
          hermesThreadId={hermesThreadId}
          hermesProjectPath={hermesProjectPath}
          customAgentsAllowed={customAgentsAllowed}
          provider={provider}
          model={model}
          onProviderModelChange={onProviderModelChange}
          disabled={configurationDisabled}
          openSignal={modelPickerOpenSignal}
          leafLabel={modelLeafLabel}
          iconOnly={modelIconOnly}
          placement={placement}
          reasoning={reasoning}
        />
      ) : (
        <ModelPicker
          provider={provider}
          value={model}
          onChange={onModelChange}
          disabled={configurationDisabled}
          openSignal={modelPickerOpenSignal}
          leafLabel={modelLeafLabel}
          iconOnly={modelIconOnly}
          placement={placement}
          reasoning={reasoning}
        />
      )}
      {!configInMenu && provider !== "acp" && (
        <PermissionModePicker
          openSignal={permissionPickerOpenSignal}
          modes={permissionModes}
          value={permissionMode}
          onChange={onPermissionModeChange}
          disabled={configurationDisabled || mode !== "default"}
          iconOnly={accessIconOnly}
          placement={placement}
        />
      )}
    </>
  );
}
