export function geometryFingerprint(element: Element): string {
  return Array.from(element.classList)
    .filter(
      (cls) =>
        (/^(h-|w-|size-|min-w-|min-h-|max-w-|max-h-|px-|py-|p-|gap-|rounded|text-\[)/.test(
          cls,
        ) &&
          !cls.startsWith("text-[#")) ||
        /^text-(micro|caption|label|body-sm|body|body-lg)$/.test(cls),
    )
    .sort()
    .join(" ");
}
