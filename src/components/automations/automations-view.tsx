import { useCallback } from "react";

import { UtilityPage } from "@/components/layout/utility-page";
import { useUIStore } from "@/stores/ui-store";
import { AutomationsSection } from "./automations-section";

export function AutomationsView() {
  const setShowAutomations = useUIStore((s) => s.setShowAutomations);
  const close = useCallback(() => setShowAutomations(false), [setShowAutomations]);

  return (
    <AutomationsSection
      onClose={close}
      frame={(actions, body, backToDetail) => (
        <UtilityPage
          title="Automations"
          backLabel={backToDetail ? "Back to automations" : "Close automations"}
          onBack={backToDetail ?? close}
          actions={actions}
        >
          <div className="flex min-h-0 flex-1 flex-col pt-1">{body}</div>
        </UtilityPage>
      )}
    />
  );
}
