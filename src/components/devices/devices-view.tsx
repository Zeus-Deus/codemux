import { useEffect } from "react";

import { UtilityPage } from "@/components/layout/utility-page";
import { escapeClaimedElsewhere } from "@/lib/escape-guard";
import { useUIStore } from "@/stores/ui-store";
import { DevicesSection } from "./devices-section";

export function DevicesView() {
  const setShowDevices = useUIStore((s) => s.setShowDevices);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || escapeClaimedElsewhere(event)) return;
      setShowDevices(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [setShowDevices]);

  return (
    <UtilityPage
      title="Devices"
      backLabel="Close devices"
      onBack={() => setShowDevices(false)}
    >
      <div className="min-h-0 flex-1 overflow-hidden">
        <DevicesSection />
      </div>
    </UtilityPage>
  );
}
