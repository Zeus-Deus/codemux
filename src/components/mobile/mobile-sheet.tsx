import { useRef, type ComponentProps, type PointerEvent, type ReactNode } from "react";
import { ArrowLeft } from "lucide-react";
import { SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { cn } from "@/lib/utils";

/** Only the handle and title drag. The list, keyboard, and native pinch
 * gestures keep their normal scroll behavior, including on short screens. */
export function MobileSheetContent({
  onDismiss,
  className,
  children,
  ...props
}: ComponentProps<typeof SheetContent> & { onDismiss: () => void }) {
  const drag = useRef<{ id: number; y: number; time: number } | null>(null);
  const end = (e: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start || e.pointerId !== start.id) return;
    drag.current = null;
    const sheet = e.currentTarget;
    const distance = e.clientY - start.y;
    const flick = distance > 36 && distance > (e.timeStamp - start.time) * 0.6;
    delete sheet.dataset.dragging;
    sheet.style.removeProperty("--sheet-drag");
    if (e.type === "pointerup" && (flick || distance > Math.min(100, sheet.clientHeight / 4))) {
      onDismiss();
    }
  };

  return (
    <SheetContent
      {...props}
      side="bottom"
      className={cn("mobile-bottom-sheet", className)}
      onPointerDown={(e) => {
        if (!e.isPrimary || e.button !== 0 || !(e.target instanceof Element)) return;
        if (!e.target.closest('[data-slot="sheet-header"], .mobile-sheet-handle') ||
          e.target.closest("button, a, input, select")) return;
        e.currentTarget.setPointerCapture(e.pointerId);
        drag.current = { id: e.pointerId, y: e.clientY, time: e.timeStamp };
      }}
      onPointerMove={(e) => {
        const start = drag.current;
        if (!start || e.pointerId !== start.id) return;
        e.currentTarget.dataset.dragging = "true";
        e.currentTarget.style.setProperty("--sheet-drag", `${Math.max(0, e.clientY - start.y)}px`);
      }}
      onPointerUp={end}
      onPointerCancel={end}
      onLostPointerCapture={end}
    >
      <div className="mobile-sheet-handle" aria-hidden />
      {children}
    </SheetContent>
  );
}

/** Picker lists open at the bottom of the visible screen. Focus the title
 * first so the keyboard only appears when the search field is tapped. */
export function MobilePickerContent({
  title,
  onDismiss,
  onBack,
  children,
}: {
  title: string;
  onDismiss: () => void;
  onBack?: () => void;
  children: ReactNode;
}) {
  const titleRef = useRef<HTMLHeadingElement>(null);
  return (
    <MobileSheetContent
      className="mobile-picker-sheet"
      onDismiss={onDismiss}
      aria-describedby={undefined}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        titleRef.current?.focus({ preventScroll: true });
      }}
      onEscapeKeyDown={(event) => {
        if (onBack) {
          event.preventDefault();
          onBack();
        }
      }}
    >
      <SheetHeader>
        {onBack && (
          <button type="button" onClick={onBack} aria-label="Back">
            <ArrowLeft size={20} aria-hidden />
          </button>
        )}
        <SheetTitle tabIndex={-1} ref={titleRef}>{title}</SheetTitle>
      </SheetHeader>
      <div className="mobile-sheet-body flex flex-1 flex-col">
        {children}
      </div>
    </MobileSheetContent>
  );
}
