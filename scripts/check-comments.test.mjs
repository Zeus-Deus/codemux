import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { addedComments, inspect } from "./check-comments.mjs";

it.each([
  ["a.ts", 'const url = "https://host/path"; const re = /[//]/; // added'],
  ["a.tsx", 'const x = <div>// literal{/* added */}</div>;'],
  ["a.script.js", 'return await run("/* text */"); // added'],
  ["a.rs", 'let s = r##"// value"##; /* added /* nested */ */'],
  ["a.py", 'value = """# string""" # added'],
  ["a.css", 'body { content: "/* value */"; } /* added */'],
])("distinguishes comments from data in %s", (file, source) => {
  const { lines, review } = inspect(file, source);
  expect(lines).toBe(1);
  expect(review).toHaveLength(1);
  expect(review[0].raw).toContain("added");
});

it("counts lines once and detects replacements and extra copies despite removals", () => {
  const before = inspect("a.ts", "// old\n// retained\n/* gone */");
  const after = inspect("a.ts", "// retained\r\n/* changed\r\n */ /* another */\r\n// retained");
  expect(after.lines).toBe(4);
  expect(addedComments(before, after).map(c => c.line)).toEqual([2, 3, 4]);
});

it("ignores new indentation but catches changed wording in block comments", () => {
  const before = inspect("a.ts", "/**\n * Existing\n */");
  const after = inspect("a.ts", "if (ready) {\n  /**\n   * Existing\n   */\n}");
  expect(addedComments(before, after)).toEqual([]);
  expect(addedComments(before, inspect("a.ts", "/**\n * Different\n */"))).toHaveLength(1);
});

it("limits exceptions to directives, contracts and explicit constraints", () => {
  expect(inspect("src/sdk/areas.ts", "/** API */").review).toEqual([]);
  expect(inspect("src/components/plugins/contract.ts", "/** Wire format */").review).toEqual([]);
  expect(inspect("src-tauri/src/cli/args.rs", "/// Help").review).toEqual([]);
  expect(inspect("iroh-wasm/src/lib.rs", "/// Returns bytes or null").review).toEqual([]);
  expect(inspect("a.css", "/*! @license MIT */").review).toEqual([]);
  expect(inspect("a.py", "#!/usr/bin/env python3\n# foo").review.map(c => c.line)).toEqual([2]);
  expect(inspect("a.rs", "// SAFETY: single thread\n/// Phase 1").review).toHaveLength(1);
  expect(inspect("a.ts", [
    "/// <reference types=\"vite/client\" />",
    "// @vitest-environment node",
    "/* @vite-ignore */",
    "/* SPDX-License-Identifier: MIT */",
    "// External: WebKit pauses animation frames in hidden tabs.",
    "/** Internal */",
    "// @ts-ignore",
    "// External:",
  ].join("\n")).review.map(c => c.line)).toEqual([6, 7, 8]);
});

it("checks committed, unstaged and untracked code without flagging a rename", () => {
  const cwd = mkdtempSync(join(tmpdir(), "comment-test-"));
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
  const commit = () => git("-c", "user.name=Test", "-c", "user.email=test@example.com",
    "-c", "commit.gpgsign=false", "commit", "-qm", "test");
  try {
    git("init", "-q");
    mkdirSync(join(cwd, "src"));
    const write = (file, source) => writeFileSync(join(cwd, "src", file), source);
    write("a.ts", "// original\nexport const a = 1;\n");
    write("old.ts", "// moved\nexport const old = 'discarded';\n");
    write("other.ts", "// stays\nexport const other = 1;\n");
    git("add", "src");
    commit();
    renameSync(join(cwd, "src/a.ts"), join(cwd, "src/moved file.ts"));
    rmSync(join(cwd, "src/old.ts"));
    write("other.ts", "// stays\nexport const other = 2;\n// moved\n");
    write("b.ts", "// committed");
    git("add", "src");
    commit();
    write("b.ts", "// committed\n// unstaged\n// stays");
    write("new.rs", "let x = 1; // untracked");
    const result = spawnSync(process.execPath, [resolve("scripts/check-comments.mjs"), "HEAD^1"],
      { cwd, encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("src/b.ts:1");
    expect(result.stderr).toContain("src/b.ts:2");
    expect(result.stderr).toContain("src/b.ts:3");
    expect(result.stderr).not.toContain("src/other.ts");
    expect(result.stderr).toContain("src/new.rs:1");
    expect(result.stderr).not.toContain("moved file");
  } finally {
    rmSync(cwd, { force: true, recursive: true });
  }
});
