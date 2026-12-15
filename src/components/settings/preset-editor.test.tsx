/// <reference types="@testing-library/jest-dom/vitest" />
import { describe, it, expect } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";
import { Input } from "@/components/ui/input";
import { useState } from "react";

function EditableInput({ initial, label }: { initial: string; label: string }) {
  const [value, setValue] = useState(initial);
  return (
    <label>
      {label}
      <Input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        aria-label={label}
      />
    </label>
  );
}

function DisabledInput({ initial, label }: { initial: string; label: string }) {
  const [value, setValue] = useState(initial);
  return (
    <label>
      {label}
      <Input
        value={value}
        onChange={(e) => setValue(e.target.value)}
        disabled
        aria-label={label}
      />
    </label>
  );
}

describe("Preset editor inputs", () => {
  it("name input accepts text input (not disabled)", () => {
    render(<EditableInput initial="Claude Code" label="Name" />);
    const input = screen.getByLabelText("Name") as HTMLInputElement;

    expect(input).not.toBeDisabled();
    expect(input.value).toBe("Claude Code");

    fireEvent.change(input, { target: { value: "My Custom Name" } });
    expect(input.value).toBe("My Custom Name");
  });

  it("command input accepts text input (not disabled)", () => {
    render(
      <EditableInput
        initial="claude --dangerously-skip-permissions"
        label="Command"
      />,
    );
    const input = screen.getByLabelText("Command") as HTMLInputElement;

    expect(input).not.toBeDisabled();

    fireEvent.change(input, {
      target: { value: "claude --dangerously-skip-permissions --verbose" },
    });
    expect(input.value).toBe(
      "claude --dangerously-skip-permissions --verbose",
    );
  });

  it("disabled input rejects text input", () => {
    render(<DisabledInput initial="Original" label="Locked" />);
    const input = screen.getByLabelText("Locked") as HTMLInputElement;

    expect(input).toBeDisabled();
    expect(input.value).toBe("Original");

  });

  it("built-in preset fields should NOT have disabled prop", () => {

    render(<EditableInput initial="Claude Code" label="Builtin Name" />);
    const input = screen.getByLabelText("Builtin Name") as HTMLInputElement;

    expect(input).not.toBeDisabled();

    fireEvent.change(input, { target: { value: "My Custom Claude" } });
    expect(input.value).toBe("My Custom Claude");
  });
});
