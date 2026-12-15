import { useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import { useDismissOnDisconnect } from "./use-dismiss-on-disconnect";

import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";

export function ImageLightbox({
  open,
  onOpenChange,
  title,
  description = `Expanded preview of ${title}`,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children: ReactNode;
}) {
  useDismissOnDisconnect(open, onOpenChange);
  const openerRef = useRef<{ opener: HTMLElement; scroller: HTMLElement | null } | null>(null);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        overlayClassName="bg-black/75 supports-backdrop-filter:backdrop-blur-sm"
        className="w-fit max-w-[calc(100vw-2rem)] gap-0 border-0 bg-transparent p-0 ring-0 shadow-none sm:max-w-[calc(100vw-2rem)]"
        data-image-lightbox
        onOpenAutoFocus={() => {
          const opener = document.activeElement;
          openerRef.current =
            opener instanceof HTMLElement && opener !== document.body
              ? {
                  opener,
                  scroller: opener.closest<HTMLElement>("[data-transcript-viewport]"),
                }
              : null;
        }}
        onCloseAutoFocus={(event) => {
          const record = openerRef.current;
          openerRef.current = null;
          if (!record) return;
          const target = record.opener.isConnected
            ? record.opener
            : record.scroller?.isConnected
              ? record.scroller
              : null;
          if (!target) return;
          event.preventDefault();
          if (target === record.scroller && !target.hasAttribute("tabindex")) {
            target.tabIndex = -1;
          }
          target.focus({ preventScroll: true });
        }}
      >
        <DialogTitle className="sr-only">{title}</DialogTitle>
        <DialogDescription className="sr-only">
          {description}
        </DialogDescription>

        <div className="relative w-fit max-w-full">
          <DialogClose asChild>
            <button
              type="button"
              aria-label="Close expanded image"
              title="Click the image to close"
              className="block w-fit max-w-full cursor-zoom-out overflow-hidden rounded-lg bg-[#090909] shadow-2xl ring-1 ring-white/15 outline-none focus-visible:ring-2 focus-visible:ring-white/70"
            >
              {children}
            </button>
          </DialogClose>

          <DialogClose asChild>
            <button
              type="button"
              aria-label="Close image preview"
              title="Close image preview (Esc)"
              className="absolute top-2.5 right-2.5 z-10 flex size-9 items-center justify-center rounded-full bg-black/70 text-white shadow-lg ring-1 ring-white/25 backdrop-blur-md transition-[background-color,transform] duration-150 hover:bg-black/90 active:scale-95 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
            >
              <X className="size-4" aria-hidden />
            </button>
          </DialogClose>
        </div>
      </DialogContent>
    </Dialog>
  );
}

export const IMAGE_LIGHTBOX_MEDIA_CLASS =
  "block h-auto w-auto max-h-[calc(100vh-2rem)] max-w-[calc(100vw-2rem)] object-contain select-none";

export const IMAGE_LIGHTBOX_FALLBACK_CLASS =
  "flex h-[min(60vh,28rem)] w-[calc(100vw-2rem)] max-w-xl flex-col items-center justify-center gap-2 bg-muted text-muted-foreground";
