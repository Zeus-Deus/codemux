import { useEffect, useState } from "react";

const easedIds = new Set<string>();
export const EASED_ID_LIMIT = 500;

export function markEased(id: string): void {
  easedIds.delete(id);
  easedIds.add(id);
  if (easedIds.size > EASED_ID_LIMIT) {
    const oldest = easedIds.values().next();
    if (!oldest.done) easedIds.delete(oldest.value);
  }
}

export function useEaseInOnce(id: string): boolean {
  const [ease] = useState(() => !easedIds.has(id));
  useEffect(() => {
    markEased(id);
  }, [id]);
  return ease;
}
