import { cn } from "@/lib/utils";

export interface ReviewTab {
  id: string;
  label: string;
  count?: number | null;
}

interface Props {
  tabs: ReviewTab[];
  activeId: string;
  onSelect: (id: string) => void;
  trailing?: React.ReactNode;
}

export function ReviewTabStrip({ tabs, activeId, onSelect, trailing }: Props) {
  const onKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    const index = tabs.findIndex((tab) => tab.id === activeId);
    const next =
      event.key === "ArrowRight"
        ? (index + 1) % tabs.length
        : event.key === "ArrowLeft"
          ? (index - 1 + tabs.length) % tabs.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? tabs.length - 1
              : null;
    if (next == null || !tabs[next]) return;
    event.preventDefault();
    onSelect(tabs[next].id);
    event.currentTarget.parentElement
      ?.querySelector<HTMLElement>(`[data-testid="review-tab-${tabs[next].id}"]`)
      ?.focus();
  };

  return (
    <div
      role="tablist"
      className="flex items-center gap-0.5 px-2.5 pb-1"
      data-testid="review-tab-strip"
    >
      {tabs.map((tab) => {
        const active = tab.id === activeId;
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            data-testid={`review-tab-${tab.id}`}
            onClick={() => onSelect(tab.id)}
            onKeyDown={onKeyDown}
            className={cn(
              "flex h-7 items-center rounded-sm px-2 text-body-sm transition-colors duration-100",
              active
                ? "bg-sel font-semibold text-foreground"
                : "font-medium text-muted-foreground hover:bg-sel hover:text-foreground",
            )}
          >
            {tab.label}
            {tab.count != null && (
              <span className="ml-1.5 text-label font-normal tabular-nums text-subtle-foreground">{tab.count}</span>
            )}
          </button>
        );
      })}
      {trailing && (
        <>
          <span className="flex-1" />
          {trailing}
        </>
      )}
    </div>
  );
}
