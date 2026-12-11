/**
 * Keeps a browser's own chrome on the active palette: the `theme-color` meta
 * (Android's status bar and task switcher, iOS's standalone status bar) and the
 * html/body fill that shows through overscroll and, on newer iOS, is what the
 * status bar samples.
 *
 * `background` must already be a resolved `#rrggbb`: iOS ignores `oklch()` in
 * `theme-color`. The desktop WebView has no browser chrome, so this only runs
 * where `initializeBrowserApp` marked the document as a browser client.
 */
export function syncBrowserChrome(background: string): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (root.dataset.browserClient !== "true") return;
  root.style.backgroundColor = background;
  document.body.style.backgroundColor = background;
  const metas = document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]');
  if (metas.length === 0) {
    const meta = document.createElement("meta");
    meta.name = "theme-color";
    meta.content = background;
    document.head.append(meta);
    return;
  }
  for (const meta of metas) meta.content = background;
}
