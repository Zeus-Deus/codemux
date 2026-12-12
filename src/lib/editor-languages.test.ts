import { describe, it, expect } from "vitest";
import {
  isBinaryExtension,
  isImageExtension,
  isVideoExtension,
  loadLanguage,
} from "./editor-languages";

describe("loadLanguage", () => {
  it.each([
    "ts", "tsx", "js", "mjs", "cjs", "jsx", "rs", "json", "jsonc",
    "css", "scss", "less", "html", "htm", "svelte", "vue", "md", "mdx",
    "py", "go", "yaml", "yml",
  ])("loads the supported .%s extension case-insensitively", async (ext) => {
    expect(await loadLanguage(`notes.${ext}`)).not.toBeNull();
    expect(await loadLanguage(`notes.${ext.toUpperCase()}`)).not.toBeNull();
  });

  it.each(["notes.txt", "notes.constructor", "notes.CONSTRUCTOR", "notes.__proto__", "README", "notes.", ""])(
    "returns null for an unsupported extension: %s",
    async (filename) => {
      expect(await loadLanguage(filename)).toBeNull();
    },
  );
});

describe("file kind classification", () => {
  it.each([
    "a.png", "a.jpg", "a.jpeg", "a.gif", "a.webp", "a.avif", "a.bmp", "a.ico",
    "logo.svg", "Photo.PNG", "Photo.JpG",
    // The last extension wins on dotted filenames.
    "backup.zip.png",
  ])("treats %s as an image", (file) => {
    expect(isImageExtension(file)).toBe(true);
    // The image viewer short-circuits before the binary check, but every
    // other consumer of `isBinaryExtension` must keep seeing images as
    // binary or they'll start trying to read PNG bytes as UTF-8.
    expect(isBinaryExtension(file)).toBe(true);
  });

  it.each(["a.pdf", "a.zip", "a.mp4", "a.woff", "a.woff2", "a.exe", "archive.png.zip"])(
    "treats %s as a non-image binary",
    (file) => {
      expect(isImageExtension(file)).toBe(false);
      expect(isBinaryExtension(file)).toBe(true);
    },
  );

  it.each(["README.md", "main.ts", "main.rs", "Cargo.toml", "Makefile", "LICENSE", "notes"])(
    "treats %s as neither image nor binary",
    (file) => {
      expect(isImageExtension(file)).toBe(false);
      expect(isBinaryExtension(file)).toBe(false);
    },
  );

  it("recognises common video containers case-insensitively, and nothing else", () => {
    for (const f of ["demo.mp4", "demo.m4v", "demo.webm", "demo.mov", "demo.ogv", "demo.mkv", "demo.AVI"]) {
      expect(isVideoExtension(f)).toBe(true);
    }
    for (const f of ["song.mp3", "sound.ogg", "photo.png", "README.md"]) {
      expect(isVideoExtension(f)).toBe(false);
    }
  });
});
