import { useEffect, useLayoutEffect, useRef } from "react";

export function useDismissOnDisconnect(open: boolean, onOpenChange: (open: boolean) => void) {
  const committed = useRef({ open, onOpenChange });
  useLayoutEffect(() => {
    committed.current = { open, onOpenChange };
  }, [open, onOpenChange]);
  useEffect(() => () => {
    if (committed.current.open) committed.current.onOpenChange(false);
  }, []);
}
