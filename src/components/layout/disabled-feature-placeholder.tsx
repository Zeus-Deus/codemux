import { Button } from "@/components/ui/button";
import { useUIStore } from "@/stores/ui-store";

interface DisabledFeaturePlaceholderProps {
  /** User-facing feature name shown in the headline (e.g. "Agent
   *  Chat"). Match the label in `InterfaceSection` so the user
   *  knows where to flip it back on. */
  feature: string;
  /** One-line explanation of why this pane is suspended. Defaults to
   *  the standard interface-toggle copy; override only when the
   *  suspension has a different cause. */
  description?: string;
}

/**
 * Placeholder shown in place of `AgentChatPane` (and any future
 * chat-only pane kind) when the Agent Chat GUI toggle is off but
 * the persisted layout still references that pane kind. Hides the
 * pane chrome instead of crashing on mount, and offers a CTA that
 * jumps the user straight to Settings → Agents → Chat interface so they can
 * flip it back on if they meant to.
 *
 * Data preservation contract: this component renders, but does not
 * touch the underlying pane state. The pane node remains in the
 * persisted tree — flip the toggle back on, refresh, and the pane
 * remounts with its session intact.
 */
export function DisabledFeaturePlaceholder({
  feature,
  description = "This pane needs the Agent Chat GUI, which is turned off. Your data is preserved — turn it back on in Settings → Agents to use this pane again.",
}: DisabledFeaturePlaceholderProps) {
  const setShowSettings = useUIStore((s) => s.setShowSettings);

  const openSettings = () => {
    setShowSettings(true, "interface");
  };

  return (
    <div className="flex h-full w-full items-center justify-center p-6">
      <div className="flex max-w-sm flex-col items-start gap-2.5">
        <h3 className="text-body font-semibold text-foreground">{feature} is disabled</h3>
        <p className="text-body-sm leading-relaxed text-muted-foreground">
          {description}
        </p>
        <Button size="sm" variant="outline" onClick={openSettings}>
          Open Settings → Agents
        </Button>
      </div>
    </div>
  );
}
