/// <reference types="@testing-library/jest-dom/vitest" />
import { cleanup, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { useAppStore } from "@/stores/app-store";
import { ProjectPicker } from "./project-picker";

afterEach(cleanup);

it("renders before the first app state arrives", () => {
  useAppStore.setState({ appState: null });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ProjectPicker value={null} onChange={vi.fn()} />
    </QueryClientProvider>,
  );
  expect(screen.getByRole("button")).toBeInTheDocument();
});
