import { useEffect, useState } from "react";
import { StatusIndicator } from "@/components/ui/status-indicator";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { modelsForProvider } from "@/lib/agent-chat/capability-defaults";
import { cn } from "@/lib/utils";
import {
  WORKFLOW_PROVIDERS,
  WORKFLOW_PROVIDER_LABELS,
  WORKFLOW_SIZES,
  setWorkflowProviderPreference,
  useWorkflowSettings,
  type WorkflowAgentPolicy,
  type WorkflowProviderKind,
  type WorkflowSize,
} from "@/lib/workflows/workflow-settings";
import { useSettingsStore } from "@/stores/settings-store";
import { workflowCapabilities, type WorkflowCapability } from "@/tauri/workflows";
import { SectionHeader, SegmentedControl, SettingRow, SubsectionHeader } from "./settings-primitives";

const DEFAULT_MODEL = "__default__";
const OPENCODE_MODEL = /^[A-Za-z0-9._-]+\/\S+$/;

const POLICIES: { value: WorkflowAgentPolicy; title: string; description: string }[] = [
  {
    value: "same_provider",
    title: "Same provider as the chat",
    description: "The planner picks models from the provider you're chatting with. A Claude chat uses Claude models, a Codex chat uses Codex models. Nothing to set up.",
  },
  {
    value: "mixed",
    title: "Mix providers",
    description: "The planner can also hand subtasks to the providers turned on below, for example to get a second opinion from Codex on Claude's work.",
  },
];

function providerStatus(provider: WorkflowProviderKind, capability: WorkflowCapability | undefined, model: string): { tone: "ready" | "attention" | "off"; label: string; detail: string | null } {
  if (!capability) return { tone: "off", label: "Checking…", detail: null };
  if (!capability.live) return { tone: "off", label: "Not available", detail: capability.reason };
  if (capability.requires_model && (!model || (provider === "opencode" && !OPENCODE_MODEL.test(model)))) {
    return { tone: "attention", label: "Pick a model", detail: provider === "opencode" ? "OpenCode needs a provider/model, e.g. anthropic/claude-sonnet." : "This provider needs an explicit model." };
  }
  return { tone: "ready", label: "Ready", detail: null };
}

function ProviderRow({ provider, capability }: { provider: WorkflowProviderKind; capability: WorkflowCapability | undefined }) {
  const preference = useWorkflowSettings().providers[provider];
  const status = providerStatus(provider, capability, preference.model.trim());
  const catalog = modelsForProvider(provider).filter((model) => model.id !== "default");
  const label = WORKFLOW_PROVIDER_LABELS[provider];
  const unavailable = status.tone === "off" && !!capability;
  return <div data-settings-row data-workflow-provider data-testid={`workflow-provider-${provider}`} className="grid min-h-11 grid-cols-[auto_minmax(0,1fr)_minmax(0,13rem)] items-center gap-x-4 gap-y-1 py-1.5">
    <Switch aria-label={`Allow ${label} in workflows`} checked={preference.enabled && !unavailable} disabled={unavailable} onCheckedChange={(enabled) => setWorkflowProviderPreference(provider, { enabled })} />
    <div className="min-w-0">
      <div className="flex items-center gap-2.5">
        <span className={cn("text-body-sm font-medium", unavailable ? "text-subtle-foreground" : "text-foreground")}>{label}</span>
        <StatusIndicator
          showLabel
          size="sm"
          className="text-label"
          status={status.tone === "ready" ? "done" : status.tone === "attention" ? "needs-you" : capability ? "idle" : "working"}
          label={status.label}
        />
      </div>
      {status.detail && <p className="mt-0.5 truncate text-label text-subtle-foreground" title={status.detail}>{status.detail}</p>}
    </div>
    {unavailable ? <span /> : catalog.length > 0 && !capability?.requires_model ? (
      <Select value={preference.model || DEFAULT_MODEL} onValueChange={(value) => setWorkflowProviderPreference(provider, { model: value === DEFAULT_MODEL ? "" : value })}>
        <SelectTrigger aria-label={`${label} worker model`} className="w-full"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value={DEFAULT_MODEL}>Default model</SelectItem>
          {catalog.map((model) => <SelectItem key={model.id} value={model.id}>{model.label}</SelectItem>)}
        </SelectContent>
      </Select>
    ) : (
      <Input aria-label={`${label} worker model`}  placeholder={provider === "opencode" ? "provider/model" : capability?.requires_model ? "Model (required)" : "Default model"} value={preference.model} onChange={(event) => setWorkflowProviderPreference(provider, { model: event.target.value })} />
    )}
  </div>;
}

/** Which providers can run workflows on this machine, checked once per visit. */
function useWorkflowCapabilities(): { data: WorkflowCapability[] | undefined; error: unknown } {
  const [state, setState] = useState<{ data: WorkflowCapability[] | undefined; error: unknown }>({ data: undefined, error: null });
  useEffect(() => {
    let live = true;
    workflowCapabilities().then(
      (data) => { if (live) setState({ data, error: null }); },
      (error: unknown) => { if (live) setState({ data: undefined, error }); },
    );
    return () => { live = false; };
  }, []);
  return state;
}

/**
 * Settings → Workflows. Everything here is optional: `/workflow` works out of
 * the box on the chat's own provider. These choices apply to every workflow
 * started on this machine.
 */
export function WorkflowsSection() {
  const settings = useWorkflowSettings();
  const set = useSettingsStore((state) => state.set);
  const capabilities = useWorkflowCapabilities();
  const size = WORKFLOW_SIZES[settings.size];

  return <div data-testid="workflows-settings">
    <SectionHeader
      title="Workflows"
      description={<>Split big tasks across agents working in parallel. Type <code className="font-mono text-foreground">/workflow</code> and a goal in any chat: a planner splits the work, agents run it, and the report comes back to the chat. Everything here is optional.</>}
    />

    <section>
      <SubsectionHeader title="Which agents can be used" />
      <div role="radiogroup" aria-label="Which agents can be used" className="-mx-2 space-y-px">
        {POLICIES.map((policy) => {
          const checked = settings.agents === policy.value;
          return <label key={policy.value} data-settings-row className={cn("flex cursor-pointer items-start gap-3 rounded-control px-2 py-2.5 transition-colors duration-100 hover:bg-sel", checked && "bg-sel")}>
            <input type="radio" name="workflow-agents" value={policy.value} checked={checked} onChange={() => set("workflows.agents", policy.value)} className="mt-0.5 size-3.5 shrink-0 accent-[var(--foreground)]" />
            <span className="min-w-0">
              <span className="flex items-baseline gap-2 text-body-sm font-medium text-foreground">{policy.title}{policy.value === "same_provider" && <span className="text-caption font-normal text-subtle-foreground">Default</span>}</span>
              <span className="mt-0.5 block max-w-lg text-label leading-relaxed text-subtle-foreground">{policy.description}</span>
            </span>
          </label>;
        })}
      </div>
    </section>

    <section className="mt-8">
      <SubsectionHeader title="Providers" description={settings.agents === "mixed" ? "Providers the planner may use besides the chat's own. The model is a default; the planner can still pick lighter models of the chat's provider." : "Used when mixing providers and for custom scripts. Same-provider runs use the chat's provider and need no setup."} />
      <div>
        {WORKFLOW_PROVIDERS.map((provider) => <ProviderRow key={provider} provider={provider} capability={capabilities.data?.find((item) => item.provider === provider)} />)}
      </div>
      {capabilities.error != null && <p role="alert" className="mt-2 text-body-sm text-bad">Couldn't check which providers can run workflows. Reopen Settings to try again.</p>}
    </section>

    <section className="mt-8">
      <SubsectionHeader title="Defaults" />
      <SettingRow label="File changes" description="When edits are allowed, each agent works on its own copy. Nothing touches your checkout until you review and apply it." scope="device">
        <Select value={settings.allowWrites ? "allow" : "read_only"} onValueChange={(value) => set("workflows.file_changes", value)}>
          <SelectTrigger className="w-56"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="read_only">Read-only</SelectItem>
            <SelectItem value="allow">Allow edits, review before applying</SelectItem>
          </SelectContent>
        </Select>
      </SettingRow>
      <SettingRow label="Run size" description={`Up to ${size.workers} agents, ${size.concurrency} at a time, for at most ${size.minutes} minutes.`} scope="device">
        <SegmentedControl<WorkflowSize>
          ariaLabel="Run size"
          value={settings.size}
          onChange={(value) => set("workflows.size", value)}
          options={(Object.keys(WORKFLOW_SIZES) as WorkflowSize[]).map((value) => ({ value, label: WORKFLOW_SIZES[value].label }))}
        />
      </SettingRow>
      <SettingRow label="Token budget" description="Stop admitting new agents once a run has used this many tokens. Leave empty for no cap." scope="device">
        <Input type="number" min={1} inputMode="numeric" placeholder="No cap" className="w-40" value={settings.tokenBudget ?? ""} onChange={(event) => set("workflows.token_budget", event.target.value.trim())} />
      </SettingRow>
      <SettingRow label="Workflow button in the composer" description="Show a shortcut to the Workflows panel next to the message box. /workflow and the + menu work either way." scope="device">
        <Switch checked={settings.composerButton} onCheckedChange={(checked) => set("workflows.composer_button", checked ? "true" : "false")} />
      </SettingRow>
    </section>
  </div>;
}
