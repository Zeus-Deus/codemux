import { useRef, useState, type ComponentProps } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ExternalLink } from "lucide-react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogMedia,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { externalWebLinkHost } from "@/lib/agent-chat/rich-links";
import { openExternalUrl, routeForUrl, type LinkGesture } from "@/lib/open-url";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";

import { chatLinkId } from "@/lib/agent-chat/chat-links";
import { ChatLink } from "./ChatLink";

const INCOMPLETE_LINK = "streamdown:incomplete-link";

type ChatMarkdownLinkProps = ComponentProps<"a"> & {
  node?: unknown;
};

/**
 * Chat transcript link with a portal-backed external-link confirmation.
 *
 * Streamdown's built-in safety modal is mounted beside the link. LegendList
 * rows use paint/layout containment, so that fixed modal is clipped to the
 * virtualized row and can leave only its dimming backdrop visible. The shared
 * AlertDialog primitive portals to document.body and therefore stays in the
 * viewport stacking context.
 *
 * The webview never performs a link's navigation itself. Chat markdown is
 * agent-relayed text, and `ChatMarkdown` passes its own `rehypePlugins`, which
 * REPLACES Streamdown's sanitize/harden chain — so an href reaches this
 * component exactly as written. Versioned chat links open through the app.
 * An absolute `http(s)` URL opens through the confirmation dialog and system
 * browser opener. Every other href (script schemes, `file:`, `mailto:`,
 * absolute paths, relative paths, fragments) renders without a live `href`:
 * following one in place would either execute in the app origin with IPC reach
 * or unload the single-page app.
 */
export function ChatMarkdownLink({
  children,
  className,
  href,
  node: _node,
  onAuxClick,
  onClick,
  rel,
  target: _target,
  title,
  ...props
}: ChatMarkdownLinkProps) {
  const [confirmationOpen, setConfirmationOpen] = useState(false);
  const linkRef = useRef<HTMLAnchorElement>(null);
  const threadId = chatLinkId(href);
  if (threadId) return <ChatLink {...props} threadId={threadId} className={className} onClick={onClick} onAuxClick={onAuxClick}>{children}</ChatLink>;
  const incomplete = href === INCOMPLETE_LINK;
  const externalHref =
    !incomplete && typeof href === "string" && externalWebLinkHost(href) !== null
      ? href
      : null;
  // A destination we refuse to navigate to, but still worth surfacing on hover
  // so the label is not the only clue about where the agent pointed.
  const inertHref = !incomplete && !externalHref ? href : undefined;

  const activate = (event: LinkGesture) => {
    if (!externalHref) return;
    // A pull request in a project you have open is not an external
    // destination — it is a page of this app — so it opens without a
    // dialog asking whether you meant to leave. A browser gesture
    // (Ctrl/Cmd, Shift, middle click) sends that same known link to the
    // browser, still without asking: it is your repository on its host.
    if (routeForUrl(externalHref).kind === "in-app") {
      void openExternalUrl(externalHref, { event });
      return;
    }
    setConfirmationOpen(true);
  };

  const link = (
    <a
      {...props}
      ref={linkRef}
      href={externalHref ?? undefined}
      rel={externalHref ? "noopener noreferrer" : rel}
      title={title ?? inertHref}
      data-incomplete={incomplete || undefined}
      data-inert-link={inertHref ? "" : undefined}
      data-streamdown="link"
      aria-disabled={incomplete || undefined}
      className={cn(
        "wrap-anywhere font-medium text-primary underline",
        externalHref ? "cursor-pointer" : "cursor-default",
        incomplete && "pointer-events-none text-subtle-foreground",
        className,
      )}
      onClick={(event) => {
        onClick?.(event);
        const handledByCaller = event.defaultPrevented;
        event.preventDefault();
        if (handledByCaller) return;
        activate(event);
      }}
      onAuxClick={(event) => {
        onAuxClick?.(event);
        // Middle click never fires `onClick`, so a live href would request a
        // background navigation that skipped the confirmation entirely. It
        // goes through the same routing instead, as a browser gesture.
        const handledByCaller = event.defaultPrevented;
        event.preventDefault();
        if (handledByCaller || event.button !== 1) return;
        activate(event);
      }}
    >
      {children}
    </a>
  );

  if (!externalHref) return link;

  const host = new URL(externalHref).host;

  const openConfirmedLink = () => {
    void openUrl(externalHref).catch((error) => {
      toast.error("Could not open the link", {
        description: error instanceof Error ? error.message : String(error),
      });
    });
  };

  return (
    <AlertDialog open={confirmationOpen} onOpenChange={setConfirmationOpen}>
      {link}
      <AlertDialogContent
        className="flex max-h-[calc(100dvh-2rem)] flex-col overflow-hidden"
        onCloseAutoFocus={(event) => {
          if (!linkRef.current?.isConnected) return;
          event.preventDefault();
          linkRef.current.focus({ preventScroll: true });
        }}
      >
        <div role="region" aria-label="Link confirmation details" className="thin-scrollbar min-h-0 space-y-4 overflow-y-auto" tabIndex={0}>
          <AlertDialogHeader>
            <AlertDialogMedia>
              <ExternalLink aria-hidden="true" />
            </AlertDialogMedia>
            <AlertDialogTitle>Open external link?</AlertDialogTitle>
            <AlertDialogDescription>
              This address will open in your system browser.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <p className="break-all text-label text-muted-foreground">Host: <span className="font-medium text-foreground">{host}</span></p>
          <div
            role="region"
            aria-label="Full link URL"
            tabIndex={0}
            className="thin-scrollbar max-h-48 overflow-y-auto select-text break-all rounded-md bg-soft px-3 py-2 font-mono text-label text-muted-foreground"
          >
            {externalHref}
          </div>
        </div>
        <AlertDialogFooter className="shrink-0">
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={openConfirmedLink}>
            <ExternalLink data-icon="inline-start" aria-hidden="true" />
            Open link
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
