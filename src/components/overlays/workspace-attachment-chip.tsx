import { useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { FileText, Image as ImageIcon, X } from "lucide-react";
import { basename } from "@/lib/path";

const IMAGE_EXTS = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "svg",
  "bmp",
  "avif",
  "ico",
]);

function isImagePath(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_EXTS.has(ext);
}

function attachmentLabel(path: string, isImage: boolean): string {
  const name = basename(path);
  if (isImage && path.includes("codemux-clipboard-images")) {
    return "Pasted image";
  }
  return name;
}

interface Props {
  path: string;
  onRemove: () => void;
}

export function WorkspaceAttachmentChip({ path, onRemove }: Props) {
  const [thumbErrored, setThumbErrored] = useState(false);
  const isImage = isImagePath(path);
  const showThumb = isImage && !thumbErrored;
  const label = attachmentLabel(path, isImage);

  return (
    <span
      className="inline-flex h-6.5 items-center gap-1.5 rounded-sm border border-line-strong pr-px pl-1 text-label text-muted-foreground"
      title={path}
    >
      {showThumb ? (
        <img
          src={convertFileSrc(path)}
          alt=""
          aria-hidden
          className="size-4.5 shrink-0 rounded-[calc(var(--radius-sm)-2px)] object-cover"
          onError={() => setThumbErrored(true)}
        />
      ) : (
        <span className="flex size-4.5 shrink-0 items-center justify-center text-subtle-foreground">
          {isImage ? (
            <ImageIcon className="size-3.5" />
          ) : (
            <FileText className="size-3.5" />
          )}
        </span>
      )}
      <span className="max-w-[160px] truncate font-mono text-caption text-foreground">{label}</span>
      <button
        type="button"
        aria-label={`Remove ${label}`}
        className="flex size-6 items-center justify-center rounded-[calc(var(--radius-sm)-1px)] text-subtle-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground"
        onClick={onRemove}
      >
        <X className="size-3" />
      </button>
    </span>
  );
}
