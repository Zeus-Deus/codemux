import type { LucideIcon } from "lucide-react";

export interface SurfaceAction {
  id: string;
  label: string;
  description: string;
  icon: LucideIcon;
  onOpen: () => void;
}
