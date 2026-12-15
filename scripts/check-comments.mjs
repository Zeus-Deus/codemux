import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "@babel/parser";
import { cssLanguage } from "@codemirror/lang-css";
import { pythonLanguage } from "@codemirror/lang-python";
import { rustLanguage } from "@codemirror/lang-rust";

const languages = { rs: rustLanguage, py: pythonLanguage, css: cssLanguage };
const sources = /^(?:src|src-tauri|sidecar|public|services|iroh-wasm|scripts|packages\/plugin-sdk\/src)\/.*\.(?:[cm]?[jt]sx?|rs|py|css)$/;
const rustDocs = /^(?:iroh-wasm\/src\/.*|src-tauri\/src\/(?:cli(?:\/.*)?|bin\/codemux_remote|remote\/tasks\/cli))\.rs$/;
const sdkDocs = /^(?:src\/sdk\/|packages\/plugin-sdk\/src\/|src\/contrib\/types\.ts$|src\/components\/plugins\/contract\.ts$)/;

function comments(file, text) {
  const language = languages[file.split(".").at(-1)];
  if (language) {
    const ranges = [];
    language.parser.parse(text).iterate({
      enter({ name, from, to }) {
        if (name.endsWith("Comment")) {
          ranges.push([from, to]);
          return false;
        }
      },
    });
    return ranges;
  }
  const plugins = [];
  if (/\.[cm]?tsx?$/.test(file)) plugins.push(["typescript", { dts: file.endsWith(".d.ts") }]);
  if (file.endsWith("x")) plugins.push("jsx");
  return parse(text, {
    sourceType: "unambiguous",
    allowReturnOutsideFunction: file.endsWith(".script.js"),
    plugins,
    attachComment: false,
  }).comments.map(({ start, end }) => [start, end]);
}

function allowed(file, raw, line) {
  if (rustDocs.test(file) && /^\/\/\/(?!\/)/.test(raw)) return true;
  if (sdkDocs.test(file) && raw.startsWith("/**")) return true;
  if (file.endsWith(".py") && line === 1 && raw.startsWith("#!/")) return true;
  if (/^\/\/\/\s*<reference\s/.test(raw)) return true;
  const body = raw.replace(/^(?:\/\/|\/\*+!?|#)\s*/, "").replace(/\*\/$/, "").trim();
  if (/^(?:@license\b|SPDX-License-Identifier:|Copyright\b)/i.test(body)) return true;
  if (/^(?:@vite-ignore|@vitest-environment \S+|[#@]__PURE__|prettier-ignore)$/.test(body)) return true;
  if (file.endsWith(".rs") && /^SAFETY:\s*\S/.test(body)) return true;
  return /^External:\s*\S/.test(body);
}

export function inspect(file, source) {
  const text = source.replaceAll("\r\n", "\n");
  let offset = 0;
  let line = 1;
  const lines = new Set();
  const review = [];
  let ranges;
  try {
    ranges = comments(file, text);
  } catch (error) {
    throw new Error(file + ": " + error.message, { cause: error });
  }
  for (const [from, to] of ranges) {
    while (offset < from) {
      if (text[offset++] === "\n") line++;
    }
    const raw = text.slice(from, to);
    const length = raw.split("\n").length;
    for (let i = 0; i < length; i++) lines.add(line + i);
    if (!allowed(file, raw, line)) review.push({ file, line, raw: raw.replace(/^[ \t]+/gm, "") });
  }
  return { lines: lines.size, review };
}

export function addedComments(before, after) {
  const counts = new Map();
  for (const { raw } of before.review) counts.set(raw, (counts.get(raw) ?? 0) + 1);
  return after.review.filter(({ raw }) => {
    const remaining = counts.get(raw) ?? 0;
    if (!remaining) return true;
    counts.set(raw, remaining - 1);
    return false;
  });
}

function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
}

function paths(...args) {
  return git(...args).split("\0").filter(Boolean);
}

function changes(base) {
  const names = paths("diff", "--name-status", "-z", "--no-renames", "--diff-filter=AMDT", base, "--");
  const files = new Map();
  for (let i = 0; i < names.length; i += 2) {
    files.set(names[i + 1], names[i] !== "A");
  }
  for (const file of paths("ls-files", "-z", "--others", "--exclude-standard")) {
    if (!files.has(file)) files.set(file, false);
  }
  return files;
}

function main(arg) {
  const inventory = arg === "--inventory";
  const base = inventory ? null : resolveBase(arg);
  const files = inventory
    ? paths("ls-files", "-z", "--cached", "--others", "--exclude-standard").map(file => [file, false])
    : changes(base);
  let count = 0;
  let lines = 0;
  const removed = { review: [] };
  const added = { review: [] };
  for (const [file, existed] of files) {
    if (!sources.test(file)) continue;
    const present = lstatSync(file, { throwIfNoEntry: false })?.isFile();
    if (!present && inventory) continue;
    const after = present ? inspect(file, readFileSync(file, "utf8")) : { review: [], lines: 0 };
    count++;
    lines += after.lines;
    if (inventory) {
      if (after.lines) console.log(file, after.lines);
      continue;
    }
    const before = existed ? inspect(file, git("show", base + ":" + file)) : { review: [] };
    removed.review.push(...addedComments(after, before));
    added.review.push(...addedComments(before, after));
  }
  const failures = addedComments(removed, added);
  if (inventory) console.log(count, "files,", lines, "lines containing comments");
  else if (failures.length) {
    for (const { file, line, raw } of failures.slice(0, 30)) {
      console.error(file + ":" + line, raw.split("\n")[0].slice(0, 100));
    }
    console.error(failures.length, "new comments. Express intent in names, types or tests. See Code clarity in AGENTS.md for exceptions.");
    process.exitCode = 1;
  } else console.log("Checked", count, "changed source files.");
}

function resolveBase(arg) {
  return arg
    ? git("rev-parse", "--verify", "--end-of-options", arg + "^{commit}").trim()
    : git("merge-base", "HEAD", "origin/main").trim();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv[2]);
