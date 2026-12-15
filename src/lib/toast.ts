import type { CSSProperties } from "react";
import { toast as sonnerToast, type ExternalToast } from "sonner";
import { copyToClipboard, COPY_FAILED_MESSAGE } from "@/lib/clipboard";

const DURATION = {
  info: 5000,
  success: 4000,
  warning: 6000,
  error: 8000,
} as const;

type ToastLevel = keyof typeof DURATION;

function fire(level: ToastLevel, message: string, opts?: ExternalToast) {
  return sonnerToast[level](message, {
    duration: DURATION[level],
    closeButton: level === "error",
    ...opts,
  });
}

function stringifyUnknown(err: unknown): string {
  if (typeof err !== "object" || err === null) return String(err);
  try {
    return JSON.stringify(err) ?? String(err);
  } catch {
    return String(err);
  }
}

export function errorMessage(err: unknown): string {
  const raw =
    typeof err === "string"
      ? err
      : err instanceof Error
        ? err.message
        : typeof err === "object" && err !== null && "message" in err && typeof err.message === "string"
          ? err.message
          : stringifyUnknown(err);
  return raw.replace(/^(?:Uncaught\s+)?[A-Za-z]*Error:\s*/, "").trim() || "Unknown error";
}

function fireFailure(title: string, err: unknown, opts?: ExternalToast) {
  const detail = errorMessage(err);
  return fire("error", title, {
    description: detail,
    classNames: { description: "line-clamp-3 break-words" },
    action: {
      label: "Copy details",
      onClick: (event) => {
        event.preventDefault();
        void copyToClipboard(detail).then((copied) => {
          if (!copied) fire("error", COPY_FAILED_MESSAGE);
        });
      },
    },
    ...opts,
  });
}

export function reportFailure(title: string): (err: unknown) => void {
  return (err) => {
    console.error(`${title}:`, err);
    fireFailure(title, err);
  };
}

const UNDO_DURATION_MS = 10_000;

export interface UndoableOptions {
  message: string;
  description?: string;
  undoLabel?: string;
  pendingLabel?: string;
  /** Async closure that reverses the just-completed action. Runs
   *  exactly once; subsequent clicks are guarded against. */
  onUndo: () => Promise<void>;
  durationMs?: number;
}

export function fireUndoable(opts: UndoableOptions): string | number {
  const dur = Math.min(
    Math.max(opts.durationMs ?? UNDO_DURATION_MS, 3_000),
    60_000,
  );
  let inProgress = false;
  const id = sonnerToast.success(opts.message, {
    duration: dur,
    description: opts.description,
    className: "cn-toast-undo",
    style: { "--toast-undo-duration": `${dur}ms` } as CSSProperties,
    action: {
      label: opts.undoLabel ?? "Undo",
      onClick: (event) => {
        event.preventDefault();
        if (inProgress) return;
        inProgress = true;
        sonnerToast.loading(opts.pendingLabel ?? "Undoing…", {
          id,
          description: undefined,
          action: undefined,
          className: undefined,
        });
        opts
          .onUndo()
          .then(() => {
            sonnerToast.dismiss(id);
          })
          .catch((err) => {
            sonnerToast.error("Undo failed", {
              id,
              description: errorMessage(err),
              duration: DURATION.error,
              closeButton: true,
            });
          });
      },
    },
  });
  return id;
}

export const toast = {
  info: (msg: string, opts?: ExternalToast) => fire("info", msg, opts),
  success: (msg: string, opts?: ExternalToast) => fire("success", msg, opts),
  warning: (msg: string, opts?: ExternalToast) => fire("warning", msg, opts),
  error: (msg: string, opts?: ExternalToast) => fire("error", msg, opts),
  failure: fireFailure,
  dismiss: sonnerToast.dismiss,
  custom: sonnerToast,
  undoable: fireUndoable,
};
