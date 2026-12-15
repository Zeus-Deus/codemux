import { describe, it, expect } from "vitest";

describe("bootstrap-entry", () => {
  it("evaluates the web-remote module graph", async () => {
    const entry = await import("./bootstrap-entry");
    expect(entry.bootstrapRemote).toBeTypeOf("function");
  });
});
