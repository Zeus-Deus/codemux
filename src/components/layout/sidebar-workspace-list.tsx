import { useEffect } from "react";
import {
  SidebarGroup,
  SidebarGroupContent,
  useSidebar,
} from "@/components/ui/sidebar";
import { SidebarRailWorkspaces } from "./sidebar-rail-workspaces";
import { SidebarInbox } from "./sidebar-inbox";
import { SidebarProjectsView } from "./sidebar-projects-view";
import { useSidebarViewStore, type SidebarView } from "./sidebar-view-store";
import { InboxLifecycle } from "./use-inbox-lifecycle";

export function SidebarWorkspaceList() {
  const { state, isMobile } = useSidebar();
  const view = useSidebarViewStore((s) => s.view);
  const viewLoaded = useSidebarViewStore((s) => s.loaded);
  const loadView = useSidebarViewStore((s) => s.load);

  useEffect(() => {
    void loadView();
  }, [loadView]);

  return (
    <>
      {!isMobile && state === "collapsed" ? (
        <SidebarRailWorkspaces />
      ) : (
        <SidebarWorkspaceViews view={viewLoaded ? view : null} />
      )}
      <InboxLifecycle />
    </>
  );
}

function SidebarWorkspaceViews({ view }: { view: SidebarView | null }) {
  return (
    <SidebarGroup className="flex-1 p-0">
      <SidebarGroupContent className="flex flex-1 flex-col">
        {view === null ? null : view === "projects" ? (
          <SidebarProjectsView />
        ) : (
          <SidebarInbox />
        )}
      </SidebarGroupContent>
    </SidebarGroup>
  );
}
