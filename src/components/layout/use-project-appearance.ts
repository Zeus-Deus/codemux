import { useEffect } from "react";
import {
  EMPTY_APPEARANCE,
  useProjectAppearanceStore,
  type ProjectAppearance,
} from "@/stores/project-appearance-store";

export type { ProjectAppearance };

export function useProjectAppearance(projectPath: string): ProjectAppearance {
  const load = useProjectAppearanceStore((s) => s.load);

  useEffect(() => {
    void load(projectPath);
  }, [load, projectPath]);

  return useProjectAppearanceStore(
    (s) => s.byPath[projectPath] ?? EMPTY_APPEARANCE,
  );
}
