import { describe, expect, it } from "vitest";

import type { Skill } from "@/tauri/commands";

import { buildSkillCommands } from "./skill-commands";
import {
  parseSkillTokens,
  rebaseSkillSelection,
  resolveSkillSelection,
  resolveSkillBodies,
  segmentForHighlight,
  skillsForProvider,
} from "./skill-tokens";

function makeSkill(name: string, body = `Body for ${name}.`): Skill {
  return {
    id: `id-${name}`,
    name,
    description: null,
    provider: "claude",
    scope: "user",
    skillDir: `/skills/${name}`,
    filePath: `/skills/${name}/SKILL.md`,
    body,
    rawFrontmatter: {},
    bundledFiles: [],
    compatibility: "compatible",
    compatibilitySignals: [],
    symlinked: false,
    pluginSlug: null,
  };
}

const REGISTRY = [
  makeSkill("omarchy", "OMARCHY BODY"),
  makeSkill("codemux-release", "RELEASE BODY"),
  makeSkill("codemux-ui", "UI BODY"),
];

describe("parseSkillTokens", () => {
  it("matches a single token at start of text", () => {
    const matches = parseSkillTokens("/omarchy", REGISTRY);
    expect(matches).toHaveLength(1);
    expect(matches[0]).toMatchObject({
      start: 0,
      end: 8,
      token: "/omarchy",
      name: "omarchy",
    });
  });

  it.each<[string, string, string[]]>([
    ["a token after whitespace", "hi test /omarchy", ["omarchy"]],
    ["trailing punctuation as a boundary", "Run /omarchy.", ["omarchy"]],
    ["hyphenated skill names", "/codemux-release", ["codemux-release"]],
    ["multiple tokens in order", "first /omarchy then /codemux-release end", ["omarchy", "codemux-release"]],
    // No dedupe at the parse layer.
    ["the same token twice", "/omarchy and /omarchy again", ["omarchy", "omarchy"]],
    ["a token on its own line", "line one\n/omarchy\nline three", ["omarchy"]],
    ["no slash inside a word", "text/omarchy a/b/omarchy", []],
    // Silent miss, not error.
    ["no unregistered name", "/unknown", []],
    // Case-sensitive, to avoid surprising substitutions.
    ["no case-variant name", "/Omarchy", []],
    ["nothing in empty text", "", []],
  ])("matches %s", (_name, text, names) => {
    expect(parseSkillTokens(text, REGISTRY).map((m) => m.name)).toEqual(names);
  });

  it("matches nothing against an empty registry", () => {
    expect(parseSkillTokens("/omarchy", [])).toEqual([]);
  });

  it("is stateless across calls (regex.lastIndex is reset)", () => {
    parseSkillTokens("/omarchy", REGISTRY);
    const again = parseSkillTokens("/omarchy", REGISTRY);
    expect(again).toHaveLength(1);
    expect(again[0].start).toBe(0);
  });
});

describe("resolveSkillBodies", () => {
  it("returns null when no skills match", () => {
    expect(resolveSkillBodies("plain text", REGISTRY)).toBeNull();
    expect(resolveSkillBodies("", REGISTRY)).toBeNull();
    expect(resolveSkillBodies("/notreal", REGISTRY)).toBeNull();
  });

  it("returns the trimmed body for a single match", () => {
    expect(resolveSkillBodies("/omarchy", REGISTRY)).toBe("OMARCHY BODY");
  });

  it("concatenates multiple bodies with --- separators in source order", () => {
    expect(resolveSkillBodies("/omarchy then /codemux-release", REGISTRY)).toBe(
      "OMARCHY BODY\n\n---\n\nRELEASE BODY",
    );
  });

  it("dedupes by skill id when the same skill is mentioned twice", () => {
    expect(resolveSkillBodies("/omarchy /omarchy", REGISTRY)).toBe(
      "OMARCHY BODY",
    );
  });

  it("skips skills with empty / whitespace-only body", () => {
    const empty = makeSkill("blank", "   \n  ");
    expect(resolveSkillBodies("/blank", [empty])).toBeNull();
  });

  it("requires a qualified token when a name is duplicated", () => {
    const duplicated = [
      makeSkill("omarchy", "CLAUDE COPY"),
      {
        ...makeSkill("omarchy", "CODEX COPY"),
        id: "id-omarchy-codex",
        provider: "codex" as const,
      },
    ];
    expect(resolveSkillBodies("/omarchy", duplicated)).toBeNull();
    expect(resolveSkillBodies("/claude:user:omarchy", duplicated)).toBe(
      "CLAUDE COPY",
    );
    expect(resolveSkillBodies("/codex:user:omarchy", duplicated)).toBe(
      "CODEX COPY",
    );
  });
});

describe("popup / send-time agreement", () => {
  it("resolves every collision row to the exact offered skill", () => {
    const duplicated = [
      makeSkill("omarchy", "CLAUDE COPY"),
      {
        ...makeSkill("omarchy", "CODEX COPY"),
        id: "id-omarchy-codex",
        provider: "codex" as const,
      },
      {
        ...makeSkill("omarchy", "CODEMUX COPY"),
        id: "id-omarchy-codemux",
        provider: "codemux" as const,
      },
    ];

    const rows = buildSkillCommands({
      skills: duplicated,
      onInvoke: () => {},
    });
    expect(rows.map((row) => row.command)).toEqual([
      "/claude:user:omarchy",
      "/codex:user:omarchy",
      "/codemux:user:omarchy",
    ]);
    for (const row of rows) {
      const [resolved] = parseSkillTokens(row.command, duplicated);
      expect(resolved.skill.provider).toBe(row.command.split(":")[0].slice(1));
    }
  });

  it("keeps case-variant names reachable from both surfaces", () => {
    // The dedupe must not fold case, because the resolver does not.
    const variants = [
      { ...makeSkill("Deploy", "UPPER BODY"), id: "id-Deploy" },
      { ...makeSkill("deploy", "lower body"), id: "id-deploy" },
    ];
    const rows = buildSkillCommands({ skills: variants, onInvoke: () => {} });
    expect(rows).toHaveLength(2);
    expect(resolveSkillBodies("/Deploy", variants)).toBe("UPPER BODY");
    expect(resolveSkillBodies("/deploy", variants)).toBe("lower body");
  });

  it("gives every popup row a unique id so menu keys cannot collide", () => {
    // Symlinked copies share a canonical path, hence the same skill id
    // — duplicate React keys / menu values before the dedupe.
    const symlinked = [
      makeSkill("omarchy", "BODY"),
      makeSkill("omarchy", "BODY"),
    ];
    expect(symlinked[0].id).toBe(symlinked[1].id);

    const ids = buildSkillCommands({
      skills: symlinked,
      onInvoke: () => {},
    }).map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});

describe("segmentForHighlight", () => {
  const skill = { kind: "skill", text: "/omarchy", name: "omarchy" } as const;
  it.each<[string, ReturnType<typeof segmentForHighlight>]>([
    ["", []],
    ["plain text", [{ kind: "plain", text: "plain text" }]],
    ["/notreal", [{ kind: "plain", text: "/notreal" }]],
    ["/omarchy", [skill]],
    ["text /omarchy", [{ kind: "plain", text: "text " }, skill]],
    ["hi /omarchy bye", [{ kind: "plain", text: "hi " }, skill, { kind: "plain", text: " bye" }]],
    // Whitespace runs and newlines survive verbatim.
    ["  /omarchy\n\nmore", [{ kind: "plain", text: "  " }, skill, { kind: "plain", text: "\n\nmore" }]],
  ])("segments %j", (text, expected) => {
    expect(segmentForHighlight(text, REGISTRY)).toEqual(expected);
  });
});

describe("resolveSkillSelection", () => {
  it("carries exact ids and strips only recognized skill tokens", () => {
    expect(
      resolveSkillSelection(
        "/omarchy please keep /compact and /not-a-skill",
        REGISTRY,
      ),
    ).toEqual({
      skillIds: ["id-omarchy"],
      text: "please keep /compact and /not-a-skill",
    });
  });

  it("preserves unrelated indentation and repeated spaces byte-for-byte", () => {
    expect(
      resolveSkillSelection(
        "  keep  spacing\n    /omarchy next  value",
        REGISTRY,
      ),
    ).toEqual({
      skillIds: ["id-omarchy"],
      text: "  keep  spacing\n    next  value",
    });
  });

  it("preserves collision identity through qualified tokens", () => {
    const duplicated = [
      makeSkill("deploy", "CLAUDE"),
      {
        ...makeSkill("deploy", "CODEX"),
        id: "id-deploy-codex",
        provider: "codex" as const,
      },
    ];
    expect(
      resolveSkillSelection("/codex:user:deploy now", duplicated),
    ).toEqual({ skillIds: ["id-deploy-codex"], text: "now" });
  });

  it("uses provider availability consistently when addressing collisions", () => {
    const available = {
      ...makeSkill("deploy", "CLAUDE"),
      projections: [
        {
          targetProvider: "claude" as const,
          availability: "native" as const,
          compatibility: "compatible" as const,
          reasons: [],
          invocation: "native-command" as const,
        },
      ],
    };
    const unavailable = {
      ...makeSkill("deploy", "CODEX"),
      id: "id-deploy-codex",
      provider: "codex" as const,
      projections: [
        {
          targetProvider: "claude" as const,
          availability: "unavailable" as const,
          compatibility: "compatible" as const,
          reasons: [],
          invocation: "none" as const,
        },
      ],
    };
    const registry = skillsForProvider([available, unavailable], "claude");

    expect(resolveSkillSelection("/deploy now", registry)).toEqual({
      skillIds: [available.id],
      text: "now",
    });
  });

  it("extends collision suffixes until every textual address is unique", () => {
    const first = { ...makeSkill("deploy"), id: "abcdef1aaa" };
    const second = { ...makeSkill("deploy"), id: "abcdef2bbb" };
    const registry = [first, second];

    expect(resolveSkillSelection("/claude:user:deploy:abcdef1 run", registry)).toEqual({
      skillIds: [first.id],
      text: "run",
    });
    expect(resolveSkillSelection("/claude:user:deploy:abcdef2 run", registry)).toEqual({
      skillIds: [second.id],
      text: "run",
    });
  });

  it("rebases an exact project definition into a deferred worktree", () => {
    const source = {
      ...makeSkill("review"),
      id: "source-id",
      scope: "project" as const,
      filePath: "/repo/.claude/skills/review/SKILL.md",
    };
    const target = {
      ...source,
      id: "target-id",
      filePath: "/repo-review/.claude/skills/review/SKILL.md",
    };

    expect(
      rebaseSkillSelection(
        { skillIds: [source.id], text: "check it" },
        [source],
        "/repo",
        "/repo-review",
        [target],
      ),
    ).toEqual({ skillIds: [target.id], text: "check it" });
  });
});

describe("skillsForProvider", () => {
  function withProjection(
    skill: Skill,
    targetProvider: "claude" | "codex" | "opencode",
    availability: "native" | "explicit-portable" | "native-only" | "unavailable",
  ): Skill {
    return {
      ...skill,
      projections: [
        {
          targetProvider,
          availability,
          compatibility: "compatible",
          reasons: [],
          invocation:
            availability === "unavailable" || availability === "native-only"
              ? "none"
              : "prompt-prefix",
        },
      ],
    };
  }

  it("uses the Codex-portable projection for Grok", () => {
    const portable = withProjection(
      makeSkill("portable"),
      "codex",
      "explicit-portable",
    );
    const unavailable = withProjection(
      makeSkill("unavailable"),
      "codex",
      "unavailable",
    );

    expect(skillsForProvider([portable, unavailable], "grok")).toEqual([
      portable,
    ]);
  });

  it("fails closed when a projection-aware skill omits Grok's Codex target", () => {
    const claudeOnly = withProjection(
      makeSkill("claude-only"),
      "claude",
      "native",
    );

    expect(skillsForProvider([claudeOnly], "grok")).toEqual([]);
  });
});


describe("native dollar skill syntax", () => {
  it("resolves dollar and slash aliases to the same exact skill and deduplicates", () => {
    const skill = makeSkill("deploy");
    expect(resolveSkillSelection("$deploy /deploy ship", [skill])).toEqual({ skillIds: ["id-deploy"], text: "ship" });
    expect(parseSkillTokens("$deploy ship", [skill])[0]?.token).toBe("$deploy");
    expect(parseSkillTokens("cost$deploy", [skill])).toEqual([]);
  });
});


it("keeps a native slash command when a same-named skill exists", () => {
  const skill = makeSkill("review");
  const commands = [{ name: "review" }];
  expect(resolveSkillSelection("/review branch main", [skill], commands)).toEqual({ skillIds: [], text: "/review branch main" });
  expect(resolveSkillSelection("$review check security", [skill], commands)).toEqual({ skillIds: [skill.id], text: "check security" });
});
