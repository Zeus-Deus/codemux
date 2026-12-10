import { describe, it, expect } from "vitest";
import { shareStructural } from "./structural-share";

/**
 * Deep clone via JSON — mirrors what Tauri IPC does to the snapshot: every
 * object/array becomes a fresh reference, primitives/null survive, and there
 * are no Dates/Maps/undefined values. Perfect for simulating a backend tick
 * that ships a structurally-identical payload with all-new refs.
 */
function ipcClone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

/** Deep freeze so any accidental mutation of the inputs throws. */
function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

describe("shareStructural — identity fast paths", () => {
  it("returns prev when Object.is(prev, next) (same ref / dev-mock case)", () => {
    const obj = { a: { b: 1 } };
    expect(shareStructural(obj, obj)).toBe(obj);
    const arr = [1, 2, 3];
    expect(shareStructural(arr, arr)).toBe(arr);
  });

  it("returns prev for a fully deep-equal next with all fresh refs", () => {
    const prev = deepFreeze({
      workspaces: [
        { id: "w1", surfaces: [{ id: "s1", root: { kind: "term", pane: "p1" } }] },
        { id: "w2", surfaces: [] },
      ],
      pane_statuses: { p1: "idle", p2: "working" },
    });
    const next = deepFreeze(ipcClone(prev));
    // Sanity: next really is all-fresh refs.
    expect(next).not.toBe(prev);
    expect(next.workspaces).not.toBe(prev.workspaces);
    expect(next.workspaces[0]).not.toBe(prev.workspaces[0]);

    const result = shareStructural(prev, next);
    expect(result).toBe(prev);
  });
});

describe("shareStructural — primitives & type mismatch", () => {
  const obj = { a: 1 };
  const arr = [1, 2];
  const arrayLike = { 0: 1, 1: 2 };
  it.each([
    ["differing primitives", 1, 2],
    ["differing strings", "a", "b"],
    ["differing booleans", true, false],
    ["number → string", 1, "1"],
    ["number → boolean", 0, false],
    ["null → object", null, obj],
    ["object → null", obj, null],
    ["object → array", arrayLike, arr],
    ["array → object", arr, arrayLike],
  ] as [string, unknown, unknown][])("returns next for %s", (_name, prev, next) => {
    expect(shareStructural(prev, next)).toBe(next);
  });

  it("compares non-plain objects (class instances) by identity, taking next", () => {
    class Box {
      constructor(public v: number) {}
    }
    const prev = new Box(1);
    const next = new Box(1);
    // Different refs, non-plain → next.
    expect(shareStructural(prev, next)).toBe(next);
  });
});

describe("shareStructural — nested subtree sharing", () => {
  it("shares all unchanged workspaces/surfaces when one nested field changes", () => {
    const prev = deepFreeze({
      active: "w1",
      workspaces: [
        {
          id: "w1",
          surfaces: [
            { id: "s1", root: { kind: "term", pane: "p1" } },
            { id: "s2", root: { kind: "browser", pane: "p2" } },
          ],
          pane_statuses: { p1: "idle" },
        },
        {
          id: "w2",
          surfaces: [{ id: "s3", root: { kind: "term", pane: "p3" } }],
          pane_statuses: { p3: "idle" },
        },
      ],
    });

    // Fresh-ref clone with exactly one leaf changed: w1's pane p1 status.
    const nextRaw = ipcClone(prev);
    nextRaw.workspaces[0].pane_statuses.p1 = "working";
    const next = deepFreeze(nextRaw);

    const result = shareStructural(prev, next);

    // Top ref is new (something changed).
    expect(result).not.toBe(prev);
    // The changed workspace is a new ref...
    expect(result.workspaces[0]).not.toBe(prev.workspaces[0]);
    expect(result.workspaces[0].pane_statuses).not.toBe(
      prev.workspaces[0].pane_statuses,
    );
    // ...but its UNCHANGED surfaces keep prev identity.
    expect(result.workspaces[0].surfaces).toBe(prev.workspaces[0].surfaces);
    // ...and the untouched workspace keeps prev identity entirely.
    expect(result.workspaces[1]).toBe(prev.workspaces[1]);
    // Data correctness: result is deep-equal to next.
    expect(result).toEqual(next);
    expect(result.workspaces[0].pane_statuses.p1).toBe("working");
  });

  it("shares unchanged branches of a recursive pane split tree", () => {
    const prev = deepFreeze({
      root: {
        kind: "split",
        pane: "root",
        children: [
          { kind: "term", pane: "a", title: "A" },
          {
            kind: "split",
            pane: "inner",
            children: [
              { kind: "term", pane: "b", title: "B" },
              { kind: "term", pane: "c", title: "C" },
            ],
          },
        ],
      },
    });

    const nextRaw = ipcClone(prev);
    // Change only the deeply-nested pane "c".
    (nextRaw.root.children[1] as { children: { title: string }[] }).children[1].title =
      "C2";
    const next = deepFreeze(nextRaw);

    const result = shareStructural(prev, next) as typeof prev;

    expect(result).not.toBe(prev);
    // Sibling branch "a" untouched → shared.
    expect(result.root.children[0]).toBe(prev.root.children[0]);
    // Inner split changed (its child c changed) → new ref...
    const prevInner = prev.root.children[1] as { children: unknown[] };
    const resInner = result.root.children[1] as { children: unknown[] };
    expect(resInner).not.toBe(prevInner);
    // ...but the unchanged sibling "b" inside it is shared.
    expect(resInner.children[0]).toBe(prevInner.children[0]);
    expect(result).toEqual(next);
  });
});

describe("shareStructural — arrays", () => {
  it("returns a new array (not prev) when length grows, sharing unchanged elements", () => {
    const prev = deepFreeze({
      workspaces: [{ id: "w1", v: 1 }, { id: "w2", v: 2 }],
    });
    const nextRaw = ipcClone(prev);
    (nextRaw.workspaces as { id: string; v: number }[]).push({ id: "w3", v: 3 });
    const next = deepFreeze(nextRaw);

    const result = shareStructural(prev, next);
    expect(result).not.toBe(prev);
    expect(result.workspaces).not.toBe(prev.workspaces);
    // Existing elements keep identity even though the array ref changed.
    expect(result.workspaces[0]).toBe(prev.workspaces[0]);
    expect(result.workspaces[1]).toBe(prev.workspaces[1]);
    expect(result).toEqual(next);
  });

  it("returns a new array when length shrinks (workspace removed)", () => {
    const prev = deepFreeze({
      workspaces: [{ id: "w1", v: 1 }, { id: "w2", v: 2 }],
    });
    const nextRaw = ipcClone(prev);
    nextRaw.workspaces = [nextRaw.workspaces[0]];
    const next = deepFreeze(nextRaw);

    const result = shareStructural(prev, next);
    expect(result.workspaces).not.toBe(prev.workspaces);
    expect(result.workspaces[0]).toBe(prev.workspaces[0]);
    expect(result.workspaces).toHaveLength(1);
    expect(result).toEqual(next);
  });

  it("reconciles element-wise on reorder (index-based, no keying)", () => {
    const prev = deepFreeze({
      list: [{ id: "a", v: 1 }, { id: "b", v: 2 }],
    });
    const nextRaw = ipcClone(prev);
    nextRaw.list = [nextRaw.list[1], nextRaw.list[0]];
    const next = deepFreeze(nextRaw);

    const result = shareStructural(prev, next);
    // Reordered: each index's content differs from prev's element at that
    // index, so nothing at those indices is shared, and the array ref is new.
    expect(result.list).not.toBe(prev.list);
    expect(result.list[0]).not.toBe(prev.list[0]);
    expect(result.list[1]).not.toBe(prev.list[1]);
    expect(result).toEqual(next);
  });
});

describe("shareStructural — Record<string, ...> key changes", () => {
  it("preserves an own __proto__ key from an IPC record", () => {
    const prev: Record<string, unknown> = JSON.parse('{"__proto__":{"value":1},"stable":{"value":3}}');
    const next: Record<string, unknown> = JSON.parse('{"__proto__":{"value":2},"stable":{"value":3}}');
    const result = shareStructural(prev, next);
    expect(Object.prototype.hasOwnProperty.call(result, "__proto__")).toBe(true);
    expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
    expect(result).toEqual(next);
    expect(result.stable).toBe(prev.stable);
  });

  it("preserves null-prototype records when their values change", () => {
    const prev: Record<string, unknown> = Object.assign(Object.create(null), { value: 1 });
    const next: Record<string, unknown> = Object.assign(Object.create(null), { value: 2 });
    const result = shareStructural(prev, next);
    expect(Object.getPrototypeOf(result)).toBeNull();
    expect(result.value).toBe(2);
  });

  it("distinguishes an own property from an inherited property of the same name", () => {
    const prev: Record<string, unknown> = { removed: undefined };
    const next: Record<string, unknown> = { toString: Object.prototype.toString };
    const result = shareStructural(prev, next);
    expect(Object.keys(result)).toEqual(["toString"]);
  });

  // Covers optional IPC fields (e.g. project_uid) appearing or disappearing.
  it.each([
    ["added", { p1: "idle" }, { p1: "idle", p2: "working" }],
    ["removed", { p1: "idle", p2: "working" }, { p1: "idle" }],
    ["swapped at the same size", { a: 1, b: 2 }, { a: 1, c: 2 }],
  ] as [string, Record<string, unknown>, Record<string, unknown>][])(
    "returns a new object when a key is %s",
    (_name, prevRecord, nextRecord) => {
      const prev = deepFreeze({ m: prevRecord });
      const next = deepFreeze({ m: nextRecord });
      const result = shareStructural(prev, next);
      expect(result).not.toBe(prev);
      expect(result.m).not.toBe(prev.m);
      expect(result).toEqual(next);
    },
  );

  it("returns new object when a value changes, sharing sibling object values", () => {
    const prev = deepFreeze({
      statuses: { p1: { s: "idle" }, p2: { s: "idle" } },
    });
    const nextRaw = ipcClone(prev);
    nextRaw.statuses.p1.s = "working";
    const next = deepFreeze(nextRaw);
    const result = shareStructural(prev, next);
    expect(result.statuses).not.toBe(prev.statuses);
    expect(result.statuses.p1).not.toBe(prev.statuses.p1);
    // Unchanged sibling value keeps identity.
    expect(result.statuses.p2).toBe(prev.statuses.p2);
    expect(result).toEqual(next);
  });
});
