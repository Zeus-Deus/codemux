import { useCallback, useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";

import { COPY_FAILED_MESSAGE, copyToClipboard } from "@/lib/clipboard";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";

import { MESSAGE_ACTION_CLASS } from "./message-action";

const COPIED_RESET_MS = 1200;

export function MessageCopyButton({
  text,
  label = "Copy message",
  className,
}: {
  text: string;
  label?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const resetTimer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
    },
    [],
  );

  const handleCopy = useCallback(async () => {
    if (!text || copied) return;
    if (!(await copyToClipboard(text))) {
      toast.error(COPY_FAILED_MESSAGE);
      return;
    }
    setCopied(true);
    if (resetTimer.current !== null) window.clearTimeout(resetTimer.current);
    resetTimer.current = window.setTimeout(() => {
      setCopied(false);
      resetTimer.current = null;
    }, COPIED_RESET_MS);
  }, [text, copied]);

  return (
    <>
      <button
        type="button"
        aria-label={copied ? "Copied" : label}
        title={label}
        data-testid="message-copy-button"
        onClick={() => void handleCopy()}
        className={cn(
          MESSAGE_ACTION_CLASS,
          copied && "pointer-events-auto opacity-100",
          className,
        )}
      >
        {copied ? (
          <Check className="size-3 text-ok" aria-hidden />
        ) : (
          <Copy className="size-3" aria-hidden />
        )}
        <span className="pointer-coarse:sr-only">Copy</span>
      </button>
      <span role="status" className="sr-only">
        {copied ? "Copied" : ""}
      </span>
    </>
  );
}
