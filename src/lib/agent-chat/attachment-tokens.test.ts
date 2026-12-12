import { describe, expect, it } from "vitest";

import { buildCommandRegistry } from "./command-tokens";
import {
  activeAttachments,
  parseFileTokens,
  parseIssueTokens,
  parsePrTokens,
  parseSessionTokens,
  segmentDraftHighlight,
} from "./attachment-tokens";
import type { Attachment } from "@/stores/agent-chat-store";
import type { Skill } from "@/tauri/commands";

function makeFileAttachment(overrides: Partial<Attachment> = {}): Attachment {
  return {
    id: "att-1",
    kind: "file",
    ref: "/repo/src/components/chat/Composer.tsx",
    metadata: { label: "Composer.tsx", lineCount: 421 },
    resolvedContent: "```tsx\n// composer\n```",
    ...overrides,
  };
}

function makeSkill(name: string): Skill {
  return {
    id: `skill-${name}`,
    name,
    description: `${name} skill`,
    provider: "claude",
    scope: "user",
    skillDir: `/skills/${name}`,
    filePath: `/skills/${name}/SKILL.md`,
    body: `body of ${name}`,
    rawFrontmatter: {},
    bundledFiles: [],
    compatibility: "compatible",
    compatibilitySignals: [],
    symlinked: false,
    pluginSlug: null,
  };
}

function makeSessionAttachment(
  overrides: Partial<Attachment> = {},
): Attachment {
  return {
    id: "att-session",
    kind: "session",
    ref: "thread-123456",
    metadata: {
      label: "Harden authentication",
      mentionToken: "harden-auth-123456",
      sourceProvider: "codex",
    },
    resolvedContent: "User:\nFix auth\n\nAssistant:\nDone",
    ...overrides,
  };
}

describe("parseFileTokens", () => {
  it("returns no matches for empty text or no staged attachments", () => {
    expect(parseFileTokens("", [makeFileAttachment()])).toEqual([]);
    expect(parseFileTokens("@Composer.tsx", [])).toEqual([]);
  });

  it("matches @<basename> when a staged attachment label matches", () => {
    const att = makeFileAttachment();
    const matches = parseFileTokens("look at @Composer.tsx now", [att]);
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      basename: "Composer.tsx",
      token: "@Composer.tsx",
      attachment: att,
    });
    expect(matches[0]?.start).toBe(8);
    expect(matches[0]?.end).toBe(8 + "@Composer.tsx".length);
  });

  it("anchors at start-of-text or whitespace, never in-word", () => {
    const att = makeFileAttachment();
    expect(parseFileTokens("a@Composer.tsx", [att])).toEqual([]);
    const matches = parseFileTokens("@Composer.tsx and more", [att]);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.start).toBe(0);
  });

  it("matches multiple distinct tokens", () => {
    const a = makeFileAttachment({ id: "a", metadata: { label: "A.ts" } });
    const b = makeFileAttachment({ id: "b", metadata: { label: "B.ts" } });
    const matches = parseFileTokens("first @A.ts then @B.ts done", [a, b]);
    expect(matches.map((m) => m.basename)).toEqual(["A.ts", "B.ts"]);
  });

  it("ignores tokens whose basename has no staged attachment", () => {
    const att = makeFileAttachment();
    const matches = parseFileTokens("@Composer.tsx and @Unknown.ts", [att]);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.basename).toBe("Composer.tsx");
  });

  it("ignores image attachments (image kind has no inline token)", () => {
    const img: Attachment = {
      id: "img",
      kind: "image",
      ref: "image:1",
      metadata: { label: "screenshot.png" },
    };
    expect(parseFileTokens("@screenshot.png here", [img])).toEqual([]);
  });

  it("matches folder kind too (folders share the inline-token model with files)", () => {
    const folder: Attachment = {
      id: "f",
      kind: "folder",
      ref: "/repo/src",
      metadata: { label: "src" },
    };
    const matches = parseFileTokens("look at @src folder", [folder]);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.attachment.kind).toBe("folder");
  });

  it("requires a non-name terminator after the basename (rejects partial)", () => {
    const att = makeFileAttachment();
    // Token is `@Composer.tsxxxx` — name continues, doesn't match `Composer.tsx`.
    expect(parseFileTokens("@Composer.tsxxxx", [att])).toEqual([]);
  });

  it("is stable across multiple calls (regex global flag handled)", () => {
    const att = makeFileAttachment();
    const text = "@Composer.tsx";
    const a = parseFileTokens(text, [att]);
    const b = parseFileTokens(text, [att]);
    expect(a).toEqual(b);
  });
});

describe("session attachment tokens", () => {
  it("matches the compact token while retaining the full source thread ref", () => {
    const attachment = makeSessionAttachment();
    const matches = parseSessionTokens(
      "continue @session:harden-auth-123456 here",
      [attachment],
    );
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      basename: "harden-auth-123456",
      attachment,
    });
    expect(matches[0]?.attachment.ref).toBe("thread-123456");
  });

  it("participates in send-time activation and mirror highlighting", () => {
    const attachment = makeSessionAttachment();
    const text = "Use @session:harden-auth-123456 then verify";
    expect(activeAttachments(text, [attachment])).toEqual([attachment]);
    expect(activeAttachments("token deleted", [attachment])).toEqual([]);
    const segments = segmentDraftHighlight(text, [], [attachment]);
    expect(segments.map((segment) => segment.text).join("")).toBe(text);
    expect(segments).toContainEqual({
      kind: "session-attachment",
      text: "@session:harden-auth-123456",
      ref: "harden-auth-123456",
      provider: "codex",
      isLoading: false,
      hasError: false,
    });
  });

  it("does not let the file parser consume the @session prefix", () => {
    const fileNamedSession = makeFileAttachment({
      metadata: { label: "session" },
    });
    expect(
      parseFileTokens("@session:harden-auth-123456", [fileNamedSession]),
    ).toEqual([]);
  });
});

describe("activeAttachments", () => {
  it("filters out attachments whose token is not present in text", () => {
    const a = makeFileAttachment({ id: "a", metadata: { label: "A.ts" } });
    const b = makeFileAttachment({ id: "b", metadata: { label: "B.ts" } });
    expect(activeAttachments("only @A.ts", [a, b])).toEqual([a]);
    expect(activeAttachments("nothing here", [a, b])).toEqual([]);
  });

  it("preserves source-position order for tokens", () => {
    const a = makeFileAttachment({ id: "a", metadata: { label: "A.ts" } });
    const b = makeFileAttachment({ id: "b", metadata: { label: "B.ts" } });
    expect(activeAttachments("@B.ts then @A.ts", [a, b])).toEqual([b, a]);
  });

  it("dedupes when the same attachment is mentioned twice", () => {
    const att = makeFileAttachment();
    const out = activeAttachments(
      "@Composer.tsx and again @Composer.tsx",
      [att],
    );
    expect(out).toHaveLength(1);
    expect(out[0]).toBe(att);
  });

  it("keeps image attachments unconditionally (out-of-text)", () => {
    const file = makeFileAttachment({ id: "f", metadata: { label: "f.ts" } });
    const img: Attachment = {
      id: "i",
      kind: "image",
      ref: "image:1",
      metadata: { label: "shot.png" },
    };
    // No text token for the file → file dropped, image kept.
    expect(activeAttachments("nothing", [file, img])).toEqual([img]);
  });
});

describe("segmentDraftHighlight", () => {
  it("returns an empty array for empty text", () => {
    expect(segmentDraftHighlight("", [], [])).toEqual([]);
  });

  it("returns a single plain segment when nothing matches", () => {
    expect(segmentDraftHighlight("hello world", [], [])).toEqual([
      { kind: "plain", text: "hello world" },
    ]);
  });

  it("emits skill segments for `/<skill>` tokens", () => {
    const skill = makeSkill("plan");
    const out = segmentDraftHighlight("/plan now", [skill], []);
    expect(out).toEqual([
      { kind: "skill", text: "/plan", name: "plan" },
      { kind: "plain", text: " now" },
    ]);
  });

  it("promotes a leading registered token to a command segment", () => {
    const registry = buildCommandRegistry([], [{ name: "goal" }]);
    const out = segmentDraftHighlight("/goal ship it", [], [], registry);
    expect(out).toEqual([
      { kind: "command", text: "/goal", name: "goal", commandKind: "provider" },
      { kind: "plain", text: " ship it" },
    ]);
  });

  it("claims a leading skill once, as a command rather than a skill segment", () => {
    const skill = makeSkill("plan");
    const registry = buildCommandRegistry([skill], []);
    const out = segmentDraftHighlight("/plan now", [skill], [], registry);
    // The character range must be emitted exactly once, or the mirror's
    // glyph advances drift out of step with the textarea's caret.
    expect(out).toEqual([
      { kind: "command", text: "/plan", name: "plan", commandKind: "skill" },
      { kind: "plain", text: " now" },
    ]);
  });

  it("leaves a non-leading skill as a plain skill segment", () => {
    const skill = makeSkill("plan");
    const registry = buildCommandRegistry([skill], []);
    const out = segmentDraftHighlight("do /plan now", [skill], [], registry);
    expect(out.map((segment) => segment.kind)).toEqual([
      "plain",
      "skill",
      "plain",
    ]);
  });

  it("emits attachment segments for `@<basename>` tokens", () => {
    const att = makeFileAttachment();
    const out = segmentDraftHighlight("look @Composer.tsx", [], [att]);
    expect(out).toEqual([
      { kind: "plain", text: "look " },
      {
        kind: "attachment",
        text: "@Composer.tsx",
        basename: "Composer.tsx",
        isLoading: false,
        hasError: false,
      },
    ]);
  });

  it("interleaves skill + attachment segments by source position", () => {
    const skill = makeSkill("plan");
    const att = makeFileAttachment();
    const out = segmentDraftHighlight(
      "/plan look @Composer.tsx",
      [skill],
      [att],
    );
    expect(out.map((s) => s.kind)).toEqual([
      "skill",
      "plain",
      "attachment",
    ]);
  });

  it.each([
    { metadata: { label: "Composer.tsx", isLoading: true }, isLoading: true, hasError: false },
    { metadata: { label: "Composer.tsx", error: "permission denied" }, isLoading: false, hasError: true },
  ])("propagates isLoading=$isLoading / hasError=$hasError to the segment", ({ metadata, isLoading, hasError }) => {
    const out = segmentDraftHighlight("@Composer.tsx", [], [makeFileAttachment({ metadata })]);
    expect(out).toContainEqual(expect.objectContaining({ kind: "attachment", isLoading, hasError }));
  });

  it("preserves text byte-for-byte across plain runs (cursor alignment)", () => {
    const att = makeFileAttachment();
    const text = "  hello\t@Composer.tsx\nworld  ";
    const out = segmentDraftHighlight(text, [], [att]);
    const reassembled = out.map((s) => s.text).join("");
    expect(reassembled).toBe(text);
  });
});

function makeIssueAttachment(
  overrides: Partial<Attachment> = {},
): Attachment {
  return {
    id: "att-issue-21",
    kind: "issue",
    ref: "#21",
    metadata: {
      label: "#21 Login redirect bug",
      state: "open",
    },
    resolvedContent: undefined,
    ...overrides,
  };
}

function makePrAttachment(overrides: Partial<Attachment> = {}): Attachment {
  return {
    id: "att-pr-7",
    kind: "pr",
    ref: "!7",
    metadata: {
      label: "#7 Refactor auth",
      state: "open",
    },
    resolvedContent: undefined,
    ...overrides,
  };
}

// Issues (`@#<n>`) and PRs (`@!<n>`) share one token model; each case runs
// against both parsers.
describe.each([
  { kind: "issue", parse: parseIssueTokens, make: makeIssueAttachment, token: "@#21", other: "@#42", foreign: "@!21", segment: "issue-attachment" },
  { kind: "pr", parse: parsePrTokens, make: makePrAttachment, token: "@!7", other: "@!42", foreign: "@#7", segment: "pr-attachment" },
] as const)("$kind tokens", ({ parse, make, token, other, foreign, segment }) => {
  const ref = token.slice(1);

  it("matches the token against a staged attachment by ref", () => {
    const att = make();
    const matches = parse(`triage ${token} today`, [att]);
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({ basename: ref, token, attachment: att });
  });

  it("ignores unstaged numbers, the other kind's sigil, and file-style tokens", () => {
    const att = make();
    expect(parse(`look at ${other}`, [att])).toHaveLength(0);
    expect(parse(foreign, [att])).toHaveLength(0);
    expect(parse("@Composer.tsx", [att])).toHaveLength(0);
    expect(parse(token, [makeFileAttachment()])).toHaveLength(0);
  });

  it("anchors at start-of-text or whitespace, not inside a word", () => {
    const att = make();
    expect(parse(`a${token}`, [att])).toHaveLength(0);
    expect(parse(token, [att])).toHaveLength(1);
    expect(parse(` ${token}`, [att])).toHaveLength(1);
    expect(parse(`\n${token}`, [att])).toHaveLength(1);
  });

  it("stops the match at non-digit characters (no comma sweep)", () => {
    const matches = parse(`see ${token}, please`, [make()]);
    expect(matches).toHaveLength(1);
    expect(matches[0]?.token).toBe(token);
  });

  it("is active only while its token is in the text", () => {
    const att = make();
    expect(activeAttachments(`close ${token} first`, [att])).toEqual([att]);
    expect(activeAttachments("nothing here", [att])).toEqual([]);
  });

  it("emits a segment carrying ref, state and load/error flags from metadata", () => {
    const out = segmentDraftHighlight(`see ${token} now`, [], [make()]);
    expect(out).toContainEqual({
      kind: segment,
      text: token,
      ref,
      state: "open",
      isLoading: false,
      hasError: false,
    });
    const flagged = segmentDraftHighlight(token, [], [
      make({ metadata: { label: ref, state: "open", isLoading: true, error: "rate-limited" } }),
    ]);
    expect(flagged).toContainEqual(
      expect.objectContaining({ kind: segment, isLoading: true, hasError: true }),
    );
  });
});

describe("activeAttachments / segmentDraftHighlight — mixed tokens", () => {
  it("interleaves file + issue + PR tokens by source position", () => {
    const file = makeFileAttachment();
    const issue = makeIssueAttachment();
    const pr = makePrAttachment();
    // Tokens appear in source order: pr → file → issue, regardless of the
    // staged-attachments array order.
    const out = activeAttachments(
      "see @!7 then @Composer.tsx and @#21",
      [file, issue, pr],
    );
    expect(out).toEqual([pr, file, issue]);
  });

  it("forwards issue and PR states, defaulting an unknown state to 'open'", () => {
    const stateOf = (att: Attachment, text: string) => {
      const seg = segmentDraftHighlight(text, [], [att]).find(
        (s) => s.kind === "issue-attachment" || s.kind === "pr-attachment",
      );
      return seg && "state" in seg ? seg.state : undefined;
    };
    expect(stateOf(makeIssueAttachment({ metadata: { label: "#21", state: "closed" } }), "@#21")).toBe("closed");
    for (const state of ["merged", "draft", "closed"] as const) {
      expect(stateOf(makePrAttachment({ metadata: { label: "#7", state } }), "@!7")).toBe(state);
    }
    // An addStagedAttachment without state set still resolves to a sensible
    // default rather than crashing the renderer.
    expect(stateOf(makePrAttachment({ metadata: { label: "#7" } }), "@!7")).toBe("open");
  });

  it("preserves byte-for-byte text with file + issue + pr tokens", () => {
    const text = "fix @Composer.tsx + @#21 + @!7";
    const out = segmentDraftHighlight(text, [], [
      makeFileAttachment(),
      makeIssueAttachment(),
      makePrAttachment(),
    ]);
    expect(out.map((s) => s.text).join("")).toBe(text);
  });
});
