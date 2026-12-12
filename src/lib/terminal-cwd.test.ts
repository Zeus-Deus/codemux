import { describe, it, expect } from "vitest";
import { formatCwdHint } from "./terminal-cwd";

const ROOT = "/home/zeus/projects/codemux";
const HOME = "/home/zeus";

describe("formatCwdHint", () => {
  it.each([
    // The quiet case: the header stays unchanged at the workspace root.
    ["at the root", ROOT, ROOT, HOME],
    ["with a trailing separator on the cwd", `${ROOT}/`, ROOT, HOME],
    ["with a trailing separator on the root", ROOT, `${ROOT}/`, HOME],
    ["before the cwd is known (null)", null, ROOT, HOME],
    ["before the cwd is known (undefined)", undefined, ROOT, HOME],
    ["before the cwd is known (empty)", "", ROOT, HOME],
    ["at a Windows root, normalising backslashes", "C:\\Users\\z\\proj", "C:\\Users\\z\\proj", null],
  ])("returns null %s", (_name, cwd, root, home) => {
    expect(formatCwdHint(cwd, root, home)).toBeNull();
  });

  it.each([
    // Inside the workspace: relative to the root, eliding the head of deep paths.
    [`${ROOT}/src-tauri`, ROOT, HOME, "src-tauri"],
    [`${ROOT}/src/components`, ROOT, HOME, "src/components"],
    [`${ROOT}/src-tauri/src/pty_daemon`, ROOT, HOME, "…/src/pty_daemon"],
    // A sibling with a shared prefix is not nested (not `codemux` + "-old").
    ["/home/zeus/projects/codemux-old", ROOT, HOME, "~/projects/codemux-old"],
    // Outside the workspace: $HOME contracts to ~.
    ["/home/zeus/dotfiles", ROOT, HOME, "~/dotfiles"],
    ["/home/zeus/a/b/c/notes", ROOT, HOME, "~/…/c/notes"],
    [HOME, ROOT, HOME, "~"],
    // Short absolute paths in full; two segments keep the leading slash so
    // `var/log` never reads as workspace-relative.
    ["/etc", ROOT, HOME, "/etc"],
    ["/", ROOT, HOME, "/"],
    ["/var/log", ROOT, HOME, "/var/log"],
    ["/opt/tools", ROOT, HOME, "/opt/tools"],
    ["/var/lib/docker/volumes", ROOT, HOME, "…/docker/volumes"],
    // Missing context.
    ["/home/zeus/projects/x", null, HOME, "~/projects/x"],
    ["/home/zeus/projects/x", null, null, "…/projects/x"],
    // Windows paths render with forward slashes.
    ["C:\\Users\\z\\proj\\src\\lib", "C:\\Users\\z\\proj", null, "src/lib"],
  ])("labels %j (root %j, home %j) as %j", (cwd, root, home, label) => {
    expect(formatCwdHint(cwd, root, home)?.label).toBe(label);
  });

  it("preserves the untrimmed path for the hover title", () => {
    const deep = `${ROOT}/src-tauri/src/pty_daemon`;
    expect(formatCwdHint(deep, ROOT, HOME)?.full).toBe(deep);
  });
});
