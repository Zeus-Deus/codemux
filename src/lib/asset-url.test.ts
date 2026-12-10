import { describe, it, expect, vi } from "vitest";

// Mock convertFileSrc so the test runs outside Tauri and we can
// observe the exact path the resolver would have handed to the
// asset protocol.
vi.mock("@tauri-apps/api/core", () => ({
  convertFileSrc: (path: string) => `mock-asset:${path}`,
}));

import {
  dirname,
  isAbsoluteFsPath,
  isRemoteOrDataUrl,
  joinPath,
  resolveAssetSrc,
} from "./asset-url";

describe("isRemoteOrDataUrl", () => {
  it.each([
    "https://example.com/x.png",
    "http://example.com/x.png",
    "data:image/png;base64,AAA",
    "blob:https://example.com/abc",
    "asset://localhost/foo",
    "tauri://localhost/foo",
  ])("returns true for %s", (url) => {
    expect(isRemoteOrDataUrl(url)).toBe(true);
  });

  it.each([
    "/abs/path.png",
    "./relative.png",
    "../sibling.png",
    "no-scheme.png",
    "C:\\Users\\me\\x.png",
  ])("returns false for %s", (path) => {
    expect(isRemoteOrDataUrl(path)).toBe(false);
  });
});

describe("isAbsoluteFsPath", () => {
  it("recognises POSIX absolute paths", () => {
    expect(isAbsoluteFsPath("/foo/bar.png")).toBe(true);
    expect(isAbsoluteFsPath("/")).toBe(true);
  });

  it("recognises Windows drive paths", () => {
    expect(isAbsoluteFsPath("C:\\foo\\bar.png")).toBe(true);
    expect(isAbsoluteFsPath("D:/foo/bar.png")).toBe(true);
  });

  it("rejects relative paths and remote URLs", () => {
    expect(isAbsoluteFsPath("./foo.png")).toBe(false);
    expect(isAbsoluteFsPath("foo.png")).toBe(false);
    expect(isAbsoluteFsPath("../foo.png")).toBe(false);
    expect(isAbsoluteFsPath("https://example.com/x.png")).toBe(false);
  });
});

describe("dirname", () => {
  it("returns the parent directory for POSIX paths", () => {
    expect(dirname("/a/b/c.md")).toBe("/a/b");
    expect(dirname("/README.md")).toBe("/");
    expect(dirname("/docs/report\\draft.md")).toBe("/docs");
    expect(resolveAssetSrc("./image.png", "/docs/report\\draft.md")).toBe(
      "mock-asset:/docs/image.png",
    );
  });

  it("returns the parent directory for Windows paths", () => {
    expect(dirname("C:\\a\\b\\c.md")).toBe("C:\\a\\b");
    expect(dirname("C:\\README.md")).toBe("C:\\");
  });

  it("returns empty string when there is no separator", () => {
    expect(dirname("c.md")).toBe("");
  });
});

describe("joinPath", () => {
  it.each([
    ["POSIX dir + relative file", "/a/b", "c.png", "/a/b/c.png"],
    ["strips a leading ./", "/a/b", "./c.png", "/a/b/c.png"],
    ["keeps ../ for the OS to resolve", "/a/b", "../c.png", "/a/b/../c.png"],
    ["uses \\ for Windows-shaped dirs", "C:\\a\\b", "c.png", "C:\\a\\b\\c.png"],
    ["treats a trailing \\ in a POSIX dir as part of its name", "/tmp/folder\\", "image.png", "/tmp/folder\\/image.png"],
    ["returns the path verbatim for an empty dir", "", "c.png", "c.png"],
    ["strips ./ for an empty dir", "", "./c.png", "c.png"],
    ["keeps the POSIX root absolute", "/", "./logo.png", "/logo.png"],
    ["keeps a Windows root absolute", "C:\\", "./logo.png", "C:\\logo.png"],
  ])("%s", (_name, dir, rel, expected) => {
    expect(joinPath(dir, rel)).toBe(expected);
  });
});

describe("resolveAssetSrc", () => {
  it.each([
    ["undefined src", undefined, "/a/b.md", undefined],
    ["a remote URL", "https://example.com/x.png", "/a/b.md", "https://example.com/x.png"],
    ["a data URL", "data:image/png;base64,xxx", "/a/b.md", "data:image/png;base64,xxx"],
    ["an absolute POSIX path", "/abs/path/x.png", "/a/b.md", "mock-asset:/abs/path/x.png"],
    ["an absolute Windows path", "C:\\abs\\x.png", "C:\\a\\b.md", "mock-asset:C:\\abs\\x.png"],
    ["a ./ path against the markdown dir", "./img/x.png", "/docs/guide.md", "mock-asset:/docs/img/x.png"],
    ["a bare relative path", "img/x.png", "/docs/guide.md", "mock-asset:/docs/img/x.png"],
    ["a ../ path, kept as is", "../assets/x.png", "/docs/guide.md", "mock-asset:/docs/../assets/x.png"],
    ["a relative path under a POSIX dir ending in \\", "./image.png", "/tmp/folder\\/notes.md", "mock-asset:/tmp/folder\\/image.png"],
    ["a relative path with no base (null)", "./x.png", null, "./x.png"],
    ["a relative path with no base (undefined)", "./x.png", undefined, "./x.png"],
  ])("resolves %s", (_name, src, base, expected) => {
    expect(resolveAssetSrc(src, base)).toBe(expected);
  });
});
