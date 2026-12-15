import type { TerminalSessionSnapshot, TerminalStatusPayload } from "@/tauri/types";

export type TerminalStatusIndicator = "spinner" | "warning" | "exited";

export type TerminalStatusActions = "none" | "restart" | "retry";

export interface TerminalStatusView {
  heading: string;
  indicator: TerminalStatusIndicator;
  exitCode: { label: string; tone: "success" | "danger" } | null;
  actions: TerminalStatusActions;
}

export function describeTerminalStatus(
  status: Pick<TerminalStatusPayload, "state" | "exit_code">,
): TerminalStatusView {
  const exitCode =
    status.exit_code === null
      ? null
      : {
          label: `Exit code ${status.exit_code}`,
          tone: status.exit_code === 0 ? ("success" as const) : ("danger" as const),
        };
  switch (status.state) {
    case "failed":
      return { heading: "Terminal unavailable", indicator: "warning", exitCode, actions: "retry" };
    case "exited":
      return { heading: "Process exited", indicator: "exited", exitCode, actions: "restart" };
    case "migrating":
      return { heading: "Migrating workspace", indicator: "spinner", exitCode: null, actions: "none" };
    default:
      return { heading: "Terminal starting", indicator: "spinner", exitCode: null, actions: "none" };
  }
}

export function reconcileMountedStatus(
  status: TerminalStatusPayload,
  session: Pick<TerminalSessionSnapshot, "state" | "last_message" | "exit_code"> | undefined,
): TerminalStatusPayload {
  if (status.state !== "exited" || !session) return status;
  if (session.state === "exited" || session.state === "failed") {
    return {
      ...status,
      state: session.state,
      message: session.last_message ?? status.message,
      exit_code: status.exit_code ?? session.exit_code,
    };
  }
  return { ...status, state: "starting", message: "Starting shell...", exit_code: null };
}
