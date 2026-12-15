export function TabDropIndicator({ left }: { left: number }) {
  return (
    <div
      className="pointer-events-none absolute inset-y-0.5 z-30 flex flex-col items-center"
      style={{ left: left - 1, width: 2 }}
      data-testid="tab-drop-indicator"
    >
      <div className="-mt-0.5 size-1.5 shrink-0 rounded-full bg-muted-foreground" />
      <div className="w-px flex-1 rounded-full bg-muted-foreground" />
    </div>
  );
}
