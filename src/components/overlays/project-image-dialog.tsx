import { useEffect, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { ProjectAvatar } from "@/components/ui/project-avatar";
import { Globe, Image as ImageIcon, Trash2 } from "lucide-react";
import { resolveImageUrl } from "@/lib/project-image";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectName: string;
  initialValue: string | null;
  /**
   * Called with the raw user input (or null when cleared). The caller
   * decides how to persist it. The avatar resolves favicons on-render
   * so callers store exactly what the user typed.
   */
  onSave: (value: string | null) => void;
}

export function ProjectImageDialog({
  open,
  onOpenChange,
  projectName,
  initialValue,
  onSave,
}: Props) {
  const [value, setValue] = useState(initialValue ?? "");
  // Fresh token each time the dialog opens so the preview re-fetches the
  // favicon — lets the user see a site's *current* icon, not a cached one.
  const [previewBust, setPreviewBust] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setValue(initialValue ?? "");
      setPreviewBust(String(Date.now()));
    }
  }, [open, initialValue]);

  const resolved = resolveImageUrl(value, previewBust);
  const isWebsite = resolved.isFavicon;
  const isDirect = !isWebsite && resolved.url.length > 0;

  const handleSave = () => {
    onSave(value.trim() || null);
    onOpenChange(false);
  };

  const handleClear = () => {
    setValue("");
    onSave(null);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        showCloseButton={false}
        className="gap-4 p-5 sm:max-w-[420px]"
      >
        <DialogHeader>
          <DialogTitle className="text-body font-semibold">Project image</DialogTitle>
          <DialogDescription className="sr-only">
            Set a custom image for {projectName}
          </DialogDescription>
        </DialogHeader>

        <div className="flex flex-col gap-4">
          {/* Live preview row */}
          <div className="flex items-center gap-3">
            <ProjectAvatar
              name={projectName}
              imageUrl={value || null}
              cacheBust={previewBust}
              size="lg"
              shape="circle"
            />
            <div className="min-w-0 flex-1">
              <div className="truncate text-body font-medium text-foreground">
                {projectName}
              </div>
              <div className="flex items-center gap-1 text-label text-subtle-foreground mt-0.5">
                {isWebsite && (
                  <>
                    <Globe className="size-3 shrink-0" />
                    <span className="truncate">
                      Using favicon for {resolved.domain}
                    </span>
                  </>
                )}
                {isDirect && (
                  <>
                    <ImageIcon className="size-3 shrink-0" />
                    <span className="truncate">Direct image URL</span>
                  </>
                )}
                {!value.trim() && (
                  <span>Letter fallback</span>
                )}
              </div>
            </div>
          </div>

          {/* Input */}
          <div className="flex flex-col gap-1.5">
            <label htmlFor="project-image-url" className="text-label text-muted-foreground">
              Image URL or website
            </label>
            <Input
              id="project-image-url"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              placeholder="codemux.com  or  https://…/logo.png"
              autoFocus
              onKeyDown={(e) => {
                if (e.key === "Enter") handleSave();
              }}
            />
            <p className="text-label text-subtle-foreground leading-snug">
              Paste a direct image URL, or any website to use its favicon.
            </p>
          </div>

          {/* Actions */}
          <div className="flex items-center justify-between gap-2">
            <Button
              variant="destructive"
              className="-ml-2.5"
              onClick={handleClear}
              disabled={!initialValue}
            >
              <Trash2 className="size-3.5" />
              Remove image
            </Button>
            <div className="flex items-center gap-2">
              <Button
                variant="secondary"
                onClick={() => onOpenChange(false)}
              >
                Cancel
              </Button>
              <Button onClick={handleSave}>
                Save
              </Button>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
