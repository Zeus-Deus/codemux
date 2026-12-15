export function isRemoteClient(): boolean {
  return (
    typeof window !== "undefined" &&
    (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__ === true
  );
}
