import { readFileSync, readdirSync } from "node:fs";
import { tsxLanguage, typescriptLanguage } from "@codemirror/lang-javascript";
import { expect, it } from "vitest";

const adapters = new Set([
  "components/plugins/platform-adapter.ts",
  "contrib/chat-events.ts",
  "contrib/host-native.ts",
  "contrib/ipc.ts",
  "contrib/mcp.ts",
  "environments/native.ts",
  "lib/delegation.ts",
  "remote/push.ts",
  "sdk/host.ts",
]);

function importsInvoke(source: string, jsx = false): boolean {
  if (!source.includes("@tauri-apps/api")) return false;
  const parser = (jsx ? tsxLanguage : typescriptLanguage).parser;
  let found = false;
  parser.parse(source).iterate({
    enter({ name, node }) {
      if (!["ImportDeclaration", "ExportDeclaration", "DynamicImport"].includes(name)) return;
      const path = node.getChild("String");
      if (!path) return;
      const specifier = source.slice(path.from + 1, path.to - 1);
      const symbol = specifier === "@tauri-apps/api/core" ? "invoke"
        : specifier === "@tauri-apps/api" ? "core" : null;
      if (!symbol || node.getChild("type")) return;
      if (name === "DynamicImport" || node.getChild("Star")) found = true;
      const group = node.getChild("ImportGroup") ?? node.getChild("ExportGroup");
      for (let part = group?.firstChild; part; part = part.nextSibling) {
        if (source.slice(part.from, part.to) === symbol && part.prevSibling?.name !== "as") found = true;
      }
    },
  });
  return found;
}

it.each([
  'import { invoke as run } from "@tauri-apps/api/core";',
  "import * as native from '@tauri-apps/api/core';",
  'import { core } from "@tauri-apps/api";',
  'export { invoke } from "@tauri-apps/api/core";',
  'const api = await import("@tauri-apps/api/core");',
])("identifies direct command access in %s", source => {
  expect(importsInvoke(source)).toBe(true);
});

it("allows other Tauri utilities, type imports and example text", () => {
  expect(importsInvoke(`
    import { convertFileSrc, isTauri } from "@tauri-apps/api/core";
    import type { invoke } from "@tauri-apps/api/core";
    const text = 'import { invoke } from "@tauri-apps/api/core"';
  `)).toBe(false);
});

it("keeps raw Tauri commands in typed wrappers and transport adapters", () => {
  const unexpected = readdirSync("src", { recursive: true, encoding: "utf8" })
    .map(file => file.replace(/\\/g, "/"))
    .filter(file => /\.[cm]?[jt]sx?$/.test(file) && !file.includes(".test."))
    .filter(file => !file.startsWith("tauri/") && !adapters.has(file))
    .filter(file => importsInvoke(readFileSync("src/" + file, "utf8"), file.endsWith("x")));
  expect(unexpected, "Add a typed command in src/tauri/ and call it from the UI").toEqual([]);
});
