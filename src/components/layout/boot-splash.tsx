import { useState } from "react";
import { WindowChrome } from "@/components/layout/window-chrome";
import wordmarkSource from "@/assets/codemux-wordmark.svg?raw";

const PULSE_MS = 2000;

const WORDMARK_GLYPHS = wordmarkSource
  .replace(/^[\s\S]*?<svg[^>]*>|<\/svg>\s*$/g, "")
  .replace(/fill="[^"]*"/g, 'fill="currentColor"');

export function BootSplash() {
  const [phase] = useState(() =>
    typeof performance === "undefined" ? 0 : performance.now() % PULSE_MS,
  );
  return (
    <div
      className="relative flex h-screen w-screen items-center justify-center bg-background"
      role="status"
      aria-label="Loading Codemux"
    >
      <WindowChrome />
      <svg
        xmlns="http://www.w3.org/2000/svg"
        width="320"
        height="69"
        viewBox="78 18 204 44"
        fill="none"
        aria-hidden="true"
        data-testid="boot-wordmark"
        className="shrink-0 select-none text-foreground opacity-80 motion-safe:animate-pulse"
        style={{ animationDelay: `-${Math.round(phase)}ms` }}
        dangerouslySetInnerHTML={{ __html: WORDMARK_GLYPHS }}
      />
    </div>
  );
}
