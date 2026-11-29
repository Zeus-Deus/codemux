import { cleanup, render, screen, fireEvent } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { HermesPermissionOptions } from "./HermesPermissionOptions";
afterEach(() => cleanup());
it("preserves actual session and permanent scopes and prevents duplicate submission", () => {
  const onDecide=vi.fn();
  render(<HermesPermissionOptions payload={{options:[{optionId:"allow_session",kind:"allow_always",name:"Allow for session"},{optionId:"allow_always",kind:"allow_always",name:"Allow always"},{optionId:"deny",kind:"reject_once",name:"Deny"}]}} onDecide={onDecide}/>);
  fireEvent.click(screen.getByRole("button",{name:"Allow for session"}));
  fireEvent.click(screen.getByRole("button",{name:"Allow always"}));
  expect(onDecide).toHaveBeenCalledExactlyOnceWith({decision:"provider_option",option_id:"allow_session"});
});

const OPTIONS=[{optionId:"allow_always",kind:"allow_always",name:"Allow always"}];
it("shows the transcript's summary and input when the request names nothing", () => {
  render(<HermesPermissionOptions payload={{options:OPTIONS}} onDecide={vi.fn()} summary="Ran npm test" fallbackInput={'{"command":"npm test"}'}/>);
  expect(screen.getByTestId("permission-tool-summary")).toHaveTextContent("Ran npm test");
  expect(screen.getByText(/"command":"npm test"/)).toBeInTheDocument();
});
it("prefers the request's own input over the transcript's", () => {
  render(<HermesPermissionOptions payload={{options:OPTIONS,toolCall:{title:"Run tests",rawInput:{command:"npm run check"}}}} onDecide={vi.fn()} summary="Ran npm test" fallbackInput={'{"command":"npm test"}'}/>);
  expect(screen.getByText(/npm run check/)).toBeInTheDocument();
  expect(screen.queryByText(/"command":"npm test"/)).toBeNull();
});
