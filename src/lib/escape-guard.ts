export function isEditableElement(el: Element | null | undefined): boolean {
  if (!el || !(el instanceof HTMLElement)) return false;
  const tag = el.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return el.isContentEditable;
}

export function isInsideOverlay(el: Element | null | undefined): boolean {
  if (!el || typeof el.closest !== "function") return false;
  return (
    el.closest(
      '[role="dialog"], [role="alertdialog"], [role="menu"], [data-radix-popper-content-wrapper]',
    ) != null
  );
}

export function escapeClaimedElsewhere(event: KeyboardEvent): boolean {
  if (event.defaultPrevented) return true;

  const target = event.target as HTMLElement | null;
  const focused = document.activeElement as HTMLElement | null;

  if (isEditableElement(target) || isEditableElement(focused)) return true;

  // 3. Focus is inside an overlay that dismisses itself on Escape. Radix
  //    does not `preventDefault` when it closes a dialog, so check 1 alone
  //    would not catch a sheet.
  if (isInsideOverlay(target) || isInsideOverlay(focused)) return true;

  return document.querySelector('[role="dialog"][data-state="open"]') != null;
}
