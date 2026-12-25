export function pollWhileVisible(poll: () => void, intervalMs: number): () => void {
  const pollIfVisible = () => {
    if (document.visibilityState !== "hidden") poll();
  };
  const timer = setInterval(pollIfVisible, intervalMs);
  document.addEventListener("visibilitychange", pollIfVisible);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", pollIfVisible);
  };
}
