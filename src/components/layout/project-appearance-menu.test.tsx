/// <reference types="@testing-library/jest-dom/vitest" />
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, act } from "@testing-library/react";

let persisted: Record<string, string> = {};

vi.mock("@/tauri/commands", () => ({
  dbGetUiState: vi.fn((key: string) => Promise.resolve(persisted[key] ?? null)),
  dbSetUiState: vi.fn((key: string, value: string) => {
    persisted[key] = value;
    return Promise.resolve();
  }),
}));

vi.mock("@/components/ui/context-menu", () => {
  const passthrough = ({ children }: { children?: React.ReactNode }) => (
    <>{children}</>
  );
  return {
    ContextMenu: passthrough,
    ContextMenuTrigger: passthrough,
    ContextMenuContent: ({ children }: { children?: React.ReactNode }) => (
      <div role="menu">{children}</div>
    ),
    ContextMenuItem: ({
      children,
      onClick,
      ...rest
    }: {
      children?: React.ReactNode;
      onClick?: () => void;
    } & React.HTMLAttributes<HTMLButtonElement>) => (
      <button type="button" role="menuitem" onClick={onClick} {...rest}>
        {children}
      </button>
    ),
    ContextMenuLabel: ({ children }: { children?: React.ReactNode }) => (
      <div>{children}</div>
    ),
    ContextMenuSeparator: () => <hr />,
    ContextMenuSub: passthrough,
    ContextMenuSubTrigger: ({ children }: { children?: React.ReactNode }) => (
      <div>{children}</div>
    ),
    ContextMenuSubContent: passthrough,
  };
});

import { ProjectAppearanceMenu } from "./project-appearance-menu";
import { useProjectAppearance } from "./use-project-appearance";
import {
  __resetProjectAppearanceStoreForTests,
  useProjectAppearanceStore,
} from "@/stores/project-appearance-store";
import { dbGetUiState, dbSetUiState } from "@/tauri/commands";

const PATH = "/home/u/projects/codemux";

function AppearanceProbe({ testId }: { testId: string }) {
  const { customColor, imageUrl, imageVersion } = useProjectAppearance(PATH);
  return (
    <div
      data-testid={testId}
      data-color={customColor ?? ""}
      data-image={imageUrl ?? ""}
      data-version={imageVersion ?? ""}
    />
  );
}

function renderMenu(onRequestImageDialog = () => {}) {
  return render(
    <ProjectAppearanceMenu
      projectName="codemux"
      projectPath={PATH}
      onRequestImageDialog={onRequestImageDialog}
    />,
  );
}

async function flushLoad() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  persisted = {};
  __resetProjectAppearanceStoreForTests();
  vi.mocked(dbSetUiState).mockClear();
  vi.mocked(dbGetUiState).mockClear();
});

afterEach(() => {
  cleanup();
});

describe("ProjectAppearanceMenu", () => {
  it("names the project and offers 'Set image…', which opens the dialog rather than saving inline", async () => {
    const onRequest = vi.fn();
    renderMenu(onRequest);
    await flushLoad();
    expect(screen.getByText(/codemux/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitem", { name: /Set image/ }));
    expect(onRequest).toHaveBeenCalledTimes(1);
    expect(dbSetUiState).not.toHaveBeenCalled();
  });

  it("offers 'Change image…' once an image is stored", async () => {
    persisted[`project.image:${PATH}`] = "codemux.com";
    renderMenu();
    await flushLoad();
    expect(
      screen.getByRole("menuitem", { name: /Change image/ }),
    ).toBeInTheDocument();
  });

  it("clears the color by writing an empty value, not deleting the key", async () => {
    persisted[`project.color:${PATH}`] = "#14b8a6";
    renderMenu();
    await flushLoad();
    fireEvent.click(screen.getByRole("menuitem", { name: /Default/ }));
    expect(dbSetUiState).toHaveBeenCalledWith(`project.color:${PATH}`, "");
  });

  it("loads and marks the stored color as selected", async () => {
    persisted[`project.color:${PATH}`] = "#14b8a6";
    renderMenu();
    await flushLoad();
    expect(screen.getByRole("menuitem", { name: "Teal" })).toHaveAttribute(
      "data-selected",
      "true",
    );
    expect(screen.getByRole("menuitem", { name: "Cyan" })).not.toHaveAttribute(
      "data-selected",
    );
    expect(screen.getByText("Teal")).toBeInTheDocument();
  });
});

describe("project appearance propagation", () => {
  it("persists a picked color and repaints every surface of the same project", async () => {
    render(
      <>
        <AppearanceProbe testId="card" />
        <AppearanceProbe testId="rail" />
        <ProjectAppearanceMenu
          projectName="codemux"
          projectPath={PATH}
          onRequestImageDialog={() => {}}
        />
      </>,
    );
    await flushLoad();

    expect(screen.getByTestId("card")).toHaveAttribute("data-color", "");
    expect(screen.getByTestId("rail")).toHaveAttribute("data-color", "");

    fireEvent.click(screen.getByRole("menuitem", { name: /Purple/ }));

    expect(screen.getByTestId("card")).toHaveAttribute("data-color", "#a855f7");
    expect(screen.getByTestId("rail")).toHaveAttribute("data-color", "#a855f7");
    expect(dbSetUiState).toHaveBeenCalledWith(`project.color:${PATH}`, "#a855f7");
  });

  it("reads a project's persisted appearance only once across many avatars", async () => {
    render(
      <>
        <AppearanceProbe testId="a" />
        <AppearanceProbe testId="b" />
        <AppearanceProbe testId="c" />
      </>,
    );
    await flushLoad();
    expect(vi.mocked(dbGetUiState)).toHaveBeenCalledTimes(3);
  });

  it("surfaces a saved image with a fresh cache-bust token", async () => {
    render(
      <>
        <AppearanceProbe testId="card" />
      </>,
    );
    await flushLoad();

    act(() => {
      useProjectAppearanceStore.getState().setImage(PATH, "codemux.com");
    });

    const card = screen.getByTestId("card");
    expect(card).toHaveAttribute("data-image", "codemux.com");
    expect(card.getAttribute("data-version")).toMatch(/^\d+$/);
    expect(dbSetUiState).toHaveBeenCalledWith(
      `project.image:${PATH}`,
      "codemux.com",
    );
  });

  it("clears image and token together when the image is removed", async () => {
    persisted[`project.image:${PATH}`] = "codemux.com";
    persisted[`project.image.v:${PATH}`] = "123";
    render(<AppearanceProbe testId="card" />);
    await flushLoad();
    expect(screen.getByTestId("card")).toHaveAttribute("data-image", "codemux.com");

    act(() => {
      useProjectAppearanceStore.getState().setImage(PATH, null);
    });

    const card = screen.getByTestId("card");
    expect(card).toHaveAttribute("data-image", "");
    expect(card).toHaveAttribute("data-version", "");
    expect(dbSetUiState).toHaveBeenCalledWith(`project.image:${PATH}`, "");
    expect(dbSetUiState).toHaveBeenCalledWith(`project.image.v:${PATH}`, "");
  });

  it("keeps a color picked during the initial load, and the persisted image", async () => {
    persisted[`project.color:${PATH}`] = "#ef4444";
    persisted[`project.image:${PATH}`] = "codemux.com";
    persisted[`project.image.v:${PATH}`] = "123";
    render(<AppearanceProbe testId="card" />);

    act(() => {
      useProjectAppearanceStore.getState().setColor(PATH, "#3b82f6");
    });
    await flushLoad();

    const card = screen.getByTestId("card");
    expect(card).toHaveAttribute("data-color", "#3b82f6");
    expect(card).toHaveAttribute("data-image", "codemux.com");
    expect(card).toHaveAttribute("data-version", "123");
  });

  it("keeps the persisted color when an image change races the initial load", async () => {
    persisted[`project.color:${PATH}`] = "#14b8a6";
    persisted[`project.image:${PATH}`] = "old.example";
    persisted[`project.image.v:${PATH}`] = "123";
    render(<AppearanceProbe testId="card" />);

    act(() => {
      useProjectAppearanceStore.getState().setImage(PATH, "new.example");
    });
    await flushLoad();

    const card = screen.getByTestId("card");
    expect(card).toHaveAttribute("data-image", "new.example");
    expect(card.getAttribute("data-version")).toMatch(/^\d+$/);
    expect(card.getAttribute("data-version")).not.toBe("123");
    expect(card).toHaveAttribute("data-color", "#14b8a6");
  });
});
