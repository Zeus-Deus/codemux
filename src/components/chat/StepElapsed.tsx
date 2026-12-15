import type { ActivityStep } from "./transcript-slots";
import { stepElapsedLabel, stepStatus } from "./activity-steps";
import { TickingText } from "./TickingText";

export function StepElapsed({
  step,
  className,
  separated = false,
}: {
  step: ActivityStep;
  className?: string;
  separated?: boolean;
}) {
  const startedAt = step.started_at;
  if (stepStatus(step) !== "running" || startedAt == null) return null;
  return (
    <TickingText
      active
      className={className}
      compute={(now) => {
        const label = stepElapsedLabel(startedAt, now);
        return separated && label ? `${label} ·` : label;
      }}
      testId="step-elapsed"
    />
  );
}
