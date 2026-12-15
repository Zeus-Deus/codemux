import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Sheet, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { MobileSheetContent } from "./mobile-sheet";

afterEach(cleanup);

function Example() {
  const [open, setOpen] = useState(true);
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <MobileSheetContent onDismiss={() => setOpen(false)} aria-describedby={undefined}>
        <SheetHeader>
          <SheetTitle>Sessions</SheetTitle>
          <button type="button">Action</button>
        </SheetHeader>
        <div>Content</div>
      </MobileSheetContent>
    </Sheet>
  );
}

function setup() {
  render(<Example />);
  const sheet = screen.getByRole("dialog");
  Object.defineProperty(sheet, "clientHeight", { value: 500 });
  sheet.setPointerCapture = vi.fn();
  const header = screen.getByRole("heading");
  const point = (y: number) => ({
    button: 0, pointerId: 1, pointerType: "touch", isPrimary: true, clientY: y,
  });
  return { sheet, header, point };
}

describe("mobile sheet", () => {
  it("resets a cancelled drag, then dismisses on a committed downward drag", () => {
    const { sheet, header, point } = setup();
    fireEvent.pointerDown(header, point(20));
    fireEvent.pointerMove(sheet, point(150));
    expect(sheet.style.getPropertyValue("--sheet-drag")).toBe("130px");
    fireEvent.pointerCancel(sheet, point(152));
    expect(sheet.style.getPropertyValue("--sheet-drag")).toBe("");
    expect(screen.getByRole("dialog")).toBe(sheet);
    fireEvent.pointerDown(header, point(20));
    fireEvent.pointerUp(sheet, point(145));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("leaves scrolling, header actions, and small movements alone", () => {
    const { sheet, header, point } = setup();
    for (const target of [screen.getByText("Content"), screen.getByText("Action")]) {
      fireEvent.pointerDown(target, point(20));
      fireEvent.pointerUp(sheet, point(170));
    }
    expect(sheet.setPointerCapture).not.toHaveBeenCalled();
    fireEvent.pointerDown(header, point(20));
    fireEvent.pointerMove(sheet, point(8));
    fireEvent.pointerUp(sheet, point(24));
    expect(screen.getByRole("dialog")).toBe(sheet);
  });
});
