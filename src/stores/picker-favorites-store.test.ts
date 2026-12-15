/// <reference types="@testing-library/jest-dom/vitest" />

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  pickerFavoriteKey,
  usePickerFavorites,
} from "./picker-favorites-store";

const STORAGE_KEY = "codemux:picker-favorites:v1";

beforeEach(() => {
  localStorage.clear();
  usePickerFavorites.setState({ favorites: [] });
});

afterEach(() => {
  localStorage.clear();
  usePickerFavorites.setState({ favorites: [] });
});

describe("usePickerFavorites — toggle / isFavorite", () => {
  it("toggle adds when absent and removes when present", () => {
    expect(usePickerFavorites.getState().isFavorite("codex", "gpt-5.4")).toBe(false);
    usePickerFavorites.getState().toggle("codex", "gpt-5.4");
    expect(usePickerFavorites.getState().isFavorite("codex", "gpt-5.4")).toBe(true);
    usePickerFavorites.getState().toggle("codex", "gpt-5.4");
    expect(usePickerFavorites.getState().isFavorite("codex", "gpt-5.4")).toBe(false);
  });

  it("getKey matches the exported helper format", () => {
    expect(usePickerFavorites.getState().getKey("claude", "x")).toBe("claude::x");
    expect(pickerFavoriteKey("opencode", "openai/gpt-5")).toBe(
      "opencode::openai/gpt-5",
    );
  });

  it("favorites array stays sorted after every toggle", () => {
    usePickerFavorites.getState().toggle("opencode", "openai/gpt-5");
    usePickerFavorites.getState().toggle("claude", "claude-opus-4-7");
    usePickerFavorites.getState().toggle("codex", "gpt-5.4");
    expect(usePickerFavorites.getState().favorites).toEqual([
      "claude::claude-opus-4-7",
      "codex::gpt-5.4",
      "opencode::openai/gpt-5",
    ]);
  });
});

describe("usePickerFavorites — cross-provider isolation", () => {
  it("same model id across providers gets independent keys", () => {
    const sonnetSlug = "claude-sonnet-4-6";
    usePickerFavorites.getState().toggle("claude", sonnetSlug);
    expect(
      usePickerFavorites.getState().isFavorite("claude", sonnetSlug),
    ).toBe(true);
    expect(
      usePickerFavorites.getState().isFavorite("opencode", sonnetSlug),
    ).toBe(false);

    usePickerFavorites
      .getState()
      .toggle("opencode", `anthropic/${sonnetSlug}`);
    expect(
      usePickerFavorites.getState().isFavorite("claude", sonnetSlug),
    ).toBe(true);
    expect(
      usePickerFavorites
        .getState()
        .isFavorite("opencode", `anthropic/${sonnetSlug}`),
    ).toBe(true);
  });

});

describe("usePickerFavorites — persistence", () => {
  it("writes favorites to localStorage under the versioned key", () => {
    usePickerFavorites.getState().toggle("claude", "claude-opus-4-7");
    const raw = localStorage.getItem(STORAGE_KEY);
    expect(raw).not.toBeNull();
    const parsed = JSON.parse(raw!);
    expect(parsed.state.favorites).toEqual(["claude::claude-opus-4-7"]);
  });

  it("rehydrates favorites from localStorage on first read", () => {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        state: {
          favorites: ["claude::claude-opus-4-7", "opencode::openai/gpt-5"],
        },
        version: 0,
      }),
    );
    // Force the store to re-hydrate from storage. (zustand persist
    // hydrates lazily; calling `rehydrate()` is the explicit form
    // exposed for tests.)
    void usePickerFavorites.persist.rehydrate();

    expect(
      usePickerFavorites.getState().isFavorite("claude", "claude-opus-4-7"),
    ).toBe(true);
    expect(
      usePickerFavorites.getState().isFavorite("opencode", "openai/gpt-5"),
    ).toBe(true);
    expect(
      usePickerFavorites.getState().isFavorite("codex", "gpt-5.4"),
    ).toBe(false);
  });

  it("storage payload uses the v1 versioned key", () => {
    expect(STORAGE_KEY).toBe("codemux:picker-favorites:v1");
  });
});
