import { useId, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import type { AgentChatTurnCheckpointRecord } from "@/tauri/commands";

interface RevertTurnDialogProps {
  checkpoint: AgentChatTurnCheckpointRecord | null;
  /** This turn plus every later one the revert removes. */
  turnCount: number;
  reverting: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (restoreFiles: boolean) => void;
}

export function RevertTurnDialog({
  checkpoint,
  turnCount,
  reverting,
  onOpenChange,
  onConfirm,
}: RevertTurnDialogProps) {
  const later = Math.max(0, turnCount - 1);
  const choiceName = useId();
  const [restoreFiles, setRestoreFiles] = useState(true);
  return (
    <AlertDialog
      open={checkpoint !== null}
      onOpenChange={(open) => {
        if (!reverting) onOpenChange(open);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {later === 0
              ? "Revert this turn?"
              : `Revert this turn and ${later} later ${later === 1 ? "turn" : "turns"}?`}
          </AlertDialogTitle>
          <AlertDialogDescription>
            This permanently removes{" "}
            {turnCount > 1 ? `these ${turnCount} turns` : "this turn"} from the
            conversation. Your prompt goes back into the composer.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <fieldset aria-label="What to rewind" disabled={reverting} className="grid gap-2">
          <label className="flex items-start gap-2 rounded-md p-2 hover:bg-muted">
            <input
              type="radio"
              name={choiceName}
              checked={restoreFiles}
              onChange={() => setRestoreFiles(true)}
              className="mt-0.5 shrink-0 accent-primary"
            />
            Rewind conversation and files
          </label>
          <label className="flex items-start gap-2 rounded-md p-2 hover:bg-muted">
            <input
              type="radio"
              name={choiceName}
              checked={!restoreFiles}
              onChange={() => setRestoreFiles(false)}
              className="mt-0.5 shrink-0 accent-primary"
            />
            Rewind conversation only (keep file changes)
          </label>
        </fieldset>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={reverting}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={reverting}
            onClick={(event) => {
              event.preventDefault();
              onConfirm(restoreFiles);
            }}
            data-testid="revert-turn-confirm"
          >
            {reverting
              ? "Reverting…"
              : turnCount > 1
                ? `Revert ${turnCount} turns`
                : "Revert turn"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
