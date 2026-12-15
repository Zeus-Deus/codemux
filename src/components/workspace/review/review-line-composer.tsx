import { Kbd } from "@/components/ui/kbd";
import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { modEnterLabel } from "@/lib/keybind-utils";
import { btnCard, btnCardStrong, tzBodyLg, tzMeta, underRowInset } from "./review-ui";

interface Props {
  label: string;
  initialBody?: string;
  onBodyChange?: (body: string) => void;
  busy?: boolean;
  onCommentNow?: (body: string) => void;
  onAddToReview: (body: string) => void;
  onCancel: () => void;
}

export function ReviewLineComposer({
  label,
  initialBody = "",
  onBodyChange,
  busy = false,
  onCommentNow,
  onAddToReview,
  onCancel,
}: Props) {
  const [body, setBody] = useState(initialBody);
  const ref = useRef<HTMLTextAreaElement>(null);

  const edit = (value: string) => {
    setBody(value);
    onBodyChange?.(value);
  };

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    const end = el.value.length;
    el.setSelectionRange(end, end);
  }, []);

  const submit = () => {
    const text = body.trim();
    if (!text) return;
    onAddToReview(text);
  };

  return (
    <div
      data-testid="line-composer"
      className={cn(
        "my-1 overflow-hidden rounded-lg bg-popover ring-1 ring-line-strong",
        underRowInset,
      )}
    >
      <div className="flex items-center gap-2 px-2.5 py-2">
        <span className={cn("font-mono text-muted-foreground", tzMeta)}>{label}</span>
        <span className="flex-1" />
        <span className={cn("text-muted-foreground", tzMeta)}>esc to cancel</span>
      </div>
      <div className="flex flex-col gap-2 px-2.5 py-2">
        <textarea
          ref={ref}
          rows={3}
          value={body}
          placeholder="Leave a note on these lines…"
          onChange={(e) => edit(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              onCancel();
              return;
            }
            if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
              e.preventDefault();
              submit();
            }
          }}
          data-testid="line-composer-body"
          className={cn(
            "w-full resize-y rounded-md border-0 bg-background px-2 py-2 font-sans leading-relaxed text-foreground outline-none placeholder:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring/60",
            tzBodyLg,
          )}
        />
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            className={btnCardStrong}
            data-testid="add-to-review"
            disabled={busy || !body.trim()}
            onClick={submit}
          >
            Add to review
          </button>
          {onCommentNow && (
            <button
              type="button"
              className={btnCard}
              data-testid="comment-now"
              disabled={busy || !body.trim()}
              onClick={() => onCommentNow(body.trim())}
            >
              {busy ? "Posting" : "Comment now"}
            </button>
          )}
          <span className="flex-1" />
          <Kbd>{modEnterLabel()}</Kbd>
        </div>
      </div>
    </div>
  );
}
