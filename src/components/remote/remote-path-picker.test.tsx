/// <reference types="@testing-library/jest-dom/vitest" />
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listDirectory } from "@/tauri/commands";
import type { FileEntry } from "@/tauri/types";
import { RemotePathPicker } from "./remote-path-picker";
import { openRemotePathPicker, useRemotePathPickerStore } from "./remote-path-picker-store";

vi.mock("@/stores/app-store", () => ({ useHomeDir: () => "/home/demo" }));
vi.mock("@/hooks/use-mobile-layout", () => ({ useMobileLayout: () => true }));
vi.mock("@/tauri/commands", () => ({ listDirectory: vi.fn() }));

function entry(name: string, dir = false): FileEntry {
  return { name, path: `/home/demo/${name}`, is_dir: dir, is_gitignored: false, size: null };
}

beforeEach(() => {
  vi.mocked(listDirectory).mockReset().mockResolvedValue([entry("projects", true), entry("notes.txt")]);
});
afterEach(() => {
  cleanup();
  useRemotePathPickerStore.getState().finish(null);
});

describe("remote phone file browser", () => {
  it("keeps the keyboard closed and cannot confirm the old location during a slow listing", async () => {
    const result = openRemotePathPicker("folder", "Projects location");
    render(<RemotePathPicker />);
    const folder = await screen.findByRole("button", { name: "projects" });
    const path = screen.getByLabelText("Folder path");
    expect(path).not.toHaveFocus();
    expect(path).toHaveAttribute("autocapitalize", "none");
    expect(screen.getByRole("button", { name: "notes.txt" })).toBeDisabled();
    let finish!: (entries: FileEntry[]) => void;
    vi.mocked(listDirectory).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    fireEvent.click(folder);
    const accept = screen.getByRole("button", { name: "Use this folder" });
    expect(accept).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Loading folder");
    await act(async () => finish([]));
    expect(path).toHaveValue("/home/demo/projects");
    expect(accept).toBeEnabled();
    fireEvent.click(accept);
    expect(await result).toEqual(["/home/demo/projects"]);
  });

  it("requires a typed location to load successfully and recovers after a failed request", async () => {
    openRemotePathPicker("folder", "Choose folder");
    render(<RemotePathPicker />);
    await screen.findByText("projects");
    const path = screen.getByLabelText("Folder path");
    const accept = screen.getByRole("button", { name: "Use this folder" });
    fireEvent.change(path, { target: { value: "/unavailable" } });
    expect(accept).toBeDisabled();
    vi.mocked(listDirectory).mockRejectedValueOnce(new Error("Desktop offline"));
    fireEvent.keyDown(path, { key: "Enter" });
    expect(await screen.findByRole("alert")).toHaveTextContent("Desktop offline");
    expect(accept).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByText("projects");
    expect(path).toHaveValue("/home/demo");
    expect(accept).toBeEnabled();
  });

  it("announces selected files and resolves the chosen paths", async () => {
    const result = openRemotePathPicker("files", "Attach files");
    render(<RemotePathPicker />);
    const item = await screen.findByRole("button", { name: "notes.txt" });
    expect(item).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(item);
    expect(item).toHaveAttribute("aria-pressed", "true");
    fireEvent.click(screen.getByRole("button", { name: "Select 1 file" }));
    expect(await result).toEqual(["/home/demo/notes.txt"]);
  });
});
