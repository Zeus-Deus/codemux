import { useEffect, useLayoutEffect } from "react";
import { Sidebar, SidebarContent, SidebarFooter, SidebarRail, useSidebar } from "@/components/ui/sidebar";
import { Slot } from "@/contrib/react/slot";
import { SIDEBAR_SECTION_AREA } from "@/sdk/areas";
import { SidebarActionRow } from "./sidebar-action-row";
import { SidebarWorkspaceList } from "./sidebar-workspace-list";
import { SidebarSetupBanner } from "./sidebar-setup-banner";
import { SidebarFooterBar } from "./sidebar-footer-bar";
import { NewWorkspaceDialog } from "@/components/overlays/new-workspace-dialog";
import { useUIStore } from "@/stores/ui-store";
import { useSidebarInboxStore } from "@/stores/sidebar-inbox-store";

export function AppSidebar() {
  const remoteJumpId = useSidebarInboxStore((s) => s.remoteJumpId);
  const { isMobile, open, openMobile, setOpen, setOpenMobile } = useSidebar();
  useLayoutEffect(() => {
    useSidebarInboxStore.setState({ remoteJumpAvailable: true });
    return () => useSidebarInboxStore.setState({ remoteJumpAvailable: false, remoteJumpId: null });
  }, []);
  useEffect(() => {
    if (!remoteJumpId) return;
    if (isMobile) {
      if (!openMobile) setOpenMobile(true);
    } else if (!open) {
      setOpen(true);
    }
  }, [remoteJumpId, isMobile, open, openMobile, setOpen, setOpenMobile]);

  // Mounted here (not inside SidebarWorkspaceList) so it stays mounted in
  // both expanded and collapsed-rail states — otherwise clicking "New
  // agent"/"New workspace" while collapsed sets the open flag but the dialog
  // only appears once the sidebar is expanded and that subtree mounts.
  const showNewWorkspaceDialog = useUIStore((s) => s.showNewWorkspaceDialog);
  const setShowNewWorkspaceDialog = useUIStore(
    (s) => s.setShowNewWorkspaceDialog,
  );

  return (
    <Sidebar side="left" variant="sidebar" collapsible="icon">
      <SidebarActionRow />
      {/* Override the primitive's icon-mode `overflow-hidden` so the project
          rail can still scroll vertically when there are many projects. */}
      <SidebarContent className="group-data-[collapsible=icon]:overflow-auto has-[[data-sidebar-sticky-foot]]:[--sidebar-sticky-foot-h:2.5rem]">
        <SidebarWorkspaceList />
        <Slot area={SIDEBAR_SECTION_AREA} variant="block" />
      </SidebarContent>
      <SidebarSetupBanner />
      <SidebarFooter className="gap-0 p-0">
        <SidebarFooterBar />
      </SidebarFooter>
      <SidebarRail />
      <NewWorkspaceDialog
        open={showNewWorkspaceDialog}
        onOpenChange={setShowNewWorkspaceDialog}
      />
    </Sidebar>
  );
}
