import { formatMoney, formatTokens } from "@/components/settings/usage-format";
import type { SubagentView } from "@/lib/agent-chat/types";
import { cn } from "@/lib/utils";

export function SubagentUsage({
  view,
  className,
}: {
  view: Pick<SubagentView, "totalTokens" | "costUsd">;
  className?: string;
}) {
  const { totalTokens, costUsd } = view;
  if (totalTokens == null && costUsd == null) return null;
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-2 tabular-nums", className)}>
      {totalTokens != null && (
        <span title={`${totalTokens.toLocaleString()} tokens`}>{formatTokens(totalTokens)} tokens</span>
      )}
      {costUsd != null && (
        <span title="Estimated API cost for priced usage">
          {costUsd > 0 && costUsd < 0.01 ? "<$0.01" : formatMoney(costUsd)}
        </span>
      )}
    </span>
  );
}
