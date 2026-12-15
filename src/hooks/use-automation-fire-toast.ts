import { useCallback } from "react";

import { useTauriEvent } from "./use-tauri-event";
import { onAutomationFire } from "@/tauri/events";
import { automationsGet, type AutomationRunView } from "@/tauri/commands";
import { toast } from "@/lib/toast";

export function useAutomationFireToast() {
  const handleFire = useCallback((run: AutomationRunView) => {
    void automationsGet(run.automation_id)
      .then((automation) => {
        toast.info(`Automation "${automation.name}" fired`);
      })
      .catch(() => {
        toast.info("An automation fired");
      });
  }, []);

  useTauriEvent(onAutomationFire, handleFire, [handleFire]);
}
