import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { chromePath } from "./chromium.mjs";

const features = {
  chat: {
    path: "/",
    check: "Switch to Second Chat, then back to Agent Chat. The original turn appears once.",
    tests: [
      "src/components/chat/AgentChatPane.test.tsx",
      "src/hooks/use-agent-chat-events.test.tsx",
      "src/lib/agent-chat/cursor-hydrate.test.ts",
      "src/lib/agent-chat/event-batcher.test.ts",
    ],
    async exercise(page) {
      const turn = page.getByText("Implement clipboard-paste fallback", { exact: true })
        .filter({ visible: true });
      const queue = page.getByRole("list", { name: "Queued messages" });
      await turn.waitFor();
      await page.getByRole("button", { name: "Second Chat", exact: true }).click();
      await queue.waitFor();
      await page.getByRole("button", { name: /^Agent Chat/ }).click();
      await queue.waitFor({ state: "hidden" });
      await turn.waitFor();
      assert.equal(await turn.count(), 1);
    },
  },
  profiles: {
    path: "/?fixture=session-import",
    check: "Open the new chat model picker, select Hermes and coding, then choose the coding model.",
    tests: [
      "src/components/chat/pickers/HermesProfileModels.test.tsx",
      "src/stores/hermes-store.test.ts",
      "src/hooks/use-agent-chat-session-actions.test.ts",
    ],
    async exercise(page) {
      await page.getByRole("button", { name: /Mock Sonnet/ }).click();
      await page.getByText("Hermes", { exact: true }).click();
      await page.getByRole("combobox", { name: "Hermes profile" }).click();
      await page.getByRole("option", { name: "coding" }).click();
      await page.getByRole("button", { name: /Example service · Coding model/ }).click();
      await page.getByRole("button", { name: /Hermes.*Coding model/ }).waitFor();
    },
  },
  approvals: {
    path: "/?approval=1",
    check: "Allow the pending Bash request once. The approval controls disappear.",
    tests: ["src/components/chat/ToolCallCard.test.tsx", "src/tauri/tool-permissions.test.ts"],
    async exercise(page) {
      const always = page.getByRole("button", { name: "Allow always", exact: true });
      await always.waitFor();
      await page.getByRole("button", { name: "Allow", exact: true }).first().click();
      await always.waitFor({ state: "hidden" });
    },
  },
  questions: {
    path: "/?asyncq=1",
    check: "Answer the storage question with SQLite. The question clears from the composer.",
    tests: ["src/components/chat/AsyncQuestionPanel.test.tsx"],
    async exercise(page) {
      const questions = page.getByRole("region", { name: "Agent questions" });
      await questions.getByRole("radio", { name: "SQLite" }).click();
      await questions.getByRole("button", { name: "Send" }).click();
      await questions.waitFor({ state: "hidden" });
    },
  },
  workspaces: {
    path: "/?fixture=small",
    check: "Open dev-mock-runtime, check the terminal input, then return to the Context Row chat.",
    tests: [
      "src/components/layout/workspace-main.test.tsx",
      "src/tauri/activate-workspace-command.test.ts",
      "src/components/terminal/TerminalPane.teardown.test.tsx",
    ],
    async exercise(page) {
      await page.getByRole("button", { name: /^dev-mock-runtime / }).click();
      await page.getByRole("textbox", { name: "Terminal input" }).waitFor();
      await page.getByRole("button", { name: /^Context Row loses/ }).click();
      await page.getByRole("heading", { name: "agent-chat-demo", exact: true }).waitFor();
      await page.getByRole("textbox", { name: /Reply or steer/ }).waitFor();
    },
  },
  reviews: {
    path: "/",
    check: "Open Pull requests and verify that the list distinguishes failing checks from a draft.",
    tests: [
      "src/components/pull-requests/pr-list.test.tsx",
      "src/components/pull-requests/pr-detail-refresh.test.tsx",
      "src/components/workspace/review/review-diff-command.test.ts",
    ],
    async exercise(page) {
      await page.getByRole("button", { name: /^Pull requests/ }).click();
      await page.getByRole("option", { name: /Checks failing.*#172/ }).waitFor();
      await page.getByRole("option", { name: /Draft.*#140/ }).waitFor();
    },
  },
};

async function runBrowser(selected) {
  const { chromium } = await import("playwright-core");
  const { createServer } = await import("vite");
  const server = await createServer({
    logLevel: "error",
    server: { host: "127.0.0.1", port: 0, open: false, hmr: false },
  });
  let browser;
  try {
    await server.listen();
    const [url] = server.resolvedUrls.local;
    browser = await chromium.launch({ executablePath: chromePath() });
    for (const { path, check, exercise } of selected) {
      console.log(check);
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
      let pageErrors = 0;
      page.on("pageerror", error => {
        pageErrors++;
        console.error("Uncaught error in the mock UI", error);
      });
      page.setDefaultTimeout(15_000);
      await page.goto(new URL(path, url).href, { waitUntil: "domcontentloaded" });
      await exercise(page);
      await page.close();
      assert.equal(pageErrors, 0, "Uncaught errors in the mock UI");
    }
  } finally {
    await Promise.all([browser?.close(), server.close()]);
  }
}

const { values, positionals } = parseArgs({
  options: { browser: { type: "boolean" } },
  allowPositionals: true,
});
const names = positionals.length ? positionals : Object.keys(features);
const selected = names.map(name => {
  assert(Object.hasOwn(features, name), "Unknown feature. Choose " + Object.keys(features).join(", "));
  const feature = features[name];
  for (const test of feature.tests) assert(existsSync(test), "Missing feature test: " + test);
  return feature;
});

if (values.browser) {
  await runBrowser(selected);
  console.log("Passed", selected.length, "mock browser journeys.");
} else if (positionals.length) {
  const tests = [...new Set(selected.flatMap(feature => feature.tests))];
  assert(process.env.npm_execpath, "Run this command through npm run verify:feature.");
  const result = spawnSync(process.execPath, [process.env.npm_execpath, "run", "test", "--", ...tests], {
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} else {
  for (const [name, feature] of Object.entries(features)) {
    console.log(name, feature.path, feature.check);
  }
  console.log("npm run verify:feature -- <feature> runs its tests. Add --browser to exercise the mock UI.");
  console.log("The browser run uses an installed Chrome or Chromium. Set CODEMUX_CHROMIUM_PATH to select a binary.");
}
