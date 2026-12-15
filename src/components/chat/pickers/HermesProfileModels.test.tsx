import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn(), Channel: class {} }));
import { invoke } from "@tauri-apps/api/core";
import { HermesProfileModels } from "./HermesProfileModels";
import { useHermes, HERMES_DEFAULT_PROFILE_SETTING, type HermesProfile } from "@/stores/hermes-store";
import { useSettingsStore } from "@/stores/settings-store";
const profile: HermesProfile = {schema_version:1, host:"local", installation:"/bin/hermes", root:"/hermes", id:"coder", home:"/hermes/profiles/coder", identity:"1"};
const catalog = {state:"ready", session:{models:{currentModelId:"service:current", availableModels:[{modelId:"service:current",name:"Native model label",_meta:{provider:"Native service"}},{modelId:"custom:named:model",name:"Unsupported named custom"}]}}};
beforeEach(() => {
  vi.mocked(invoke).mockReset();
  useHermes.setState({selections:{},preferred:{},fixed:{},modes:{},catalogs:{}});
  useSettingsStore.setState({settings:{}});
  vi.mocked(invoke).mockImplementation(async command => command === "hermes_binding" ? null : command === "hermes_profiles" ? [profile] : catalog);
});
afterEach(cleanup);
it("shares an in-flight profile listing with Settings", async () => {
  let finish!: (profiles: HermesProfile[]) => void;
  const pending = new Promise<HermesProfile[]>(resolve => { finish = resolve; });
  vi.mocked(invoke).mockImplementation(async command =>
    command === "hermes_binding" ? null : command === "hermes_profiles" ? pending : catalog,
  );
  const settings = useHermes.getState().loadProfiles();
  render(<HermesProfileModels threadId="draft" projectPath="/project" model={null} onSelect={vi.fn()} />);
  await waitFor(() => expect(invoke).toHaveBeenCalledWith("hermes_binding", { threadId: "draft" }));
  finish([profile]);
  await settings;
  await screen.findByRole("heading", { name: "Native service" });
  expect(vi.mocked(invoke).mock.calls.filter(([cmd]) => cmd === "hermes_profiles")).toHaveLength(1);
});
it("starts with the only installed profile without remembering it for the project", async () => {
  render(<HermesProfileModels threadId="draft" projectPath="/project" model={null} onSelect={vi.fn()}/>);
  await screen.findByRole("heading",{name:"Native service"});
  expect(screen.getByRole("combobox",{name:"Hermes profile"}).textContent).toBe("coder");
  expect(useHermes.getState().selections.draft).toEqual(profile);
  expect(useHermes.getState().preferred["/project"]).toBeUndefined();
});
it("starts with the Settings default when several profiles exist", async () => {
  const research = {...profile, id:"research", home:"/hermes/profiles/research", identity:"2"};
  vi.mocked(invoke).mockImplementation(async command => command === "hermes_binding" ? null : command === "hermes_profiles" ? [profile, research] : catalog);
  useSettingsStore.setState({settings:{[HERMES_DEFAULT_PROFILE_SETTING]:"research"}});
  render(<HermesProfileModels threadId="draft" projectPath="/project" model={null} onSelect={vi.fn()}/>);
  await waitFor(() => expect(useHermes.getState().selections.draft).toEqual(research));
});
it("asks for a profile when several exist and no default is set", async () => {
  vi.mocked(invoke).mockImplementation(async command => command === "hermes_binding" ? null : command === "hermes_profiles" ? [profile, {...profile, id:"research", home:"/hermes/profiles/research", identity:"2"}] : catalog);
  render(<HermesProfileModels threadId="draft" projectPath="/project" model={null} onSelect={vi.fn()}/>);
  const trigger = screen.getByRole("combobox",{name:"Hermes profile"});
  await waitFor(() => expect(trigger.textContent).toBe("Choose a profile"));
  await userEvent.click(trigger);
  await screen.findByRole("option",{name:"research"});
  expect(useHermes.getState().selections.draft).toBeUndefined();
});
it("selects an existing profile, groups its native catalog and gates the known resume route", async () => {
  const onSelect=vi.fn(), onProfileChange=vi.fn();
  vi.mocked(invoke).mockImplementation(async command => command === "hermes_binding" ? null : command === "hermes_profiles" ? [profile, {...profile, id:"research", home:"/hermes/profiles/research", identity:"2"}] : catalog);
  render(<HermesProfileModels threadId="draft" projectPath="/project" model={null} onSelect={onSelect} onProfileChange={onProfileChange}/>);
  const trigger = screen.getByRole("combobox",{name:"Hermes profile"});
  await waitFor(() => expect((trigger as HTMLButtonElement).disabled).toBe(false));
  await userEvent.click(trigger);
  await userEvent.click(await screen.findByRole("option",{name:"coder"}));
  await screen.findByRole("heading",{name:"Native service"});
  expect((screen.getByRole("button",{name:/Unsupported named custom/}) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button",{name:/Use profile default/}));
  expect(onSelect).toHaveBeenCalledWith("profile_default");
  expect(onProfileChange).toHaveBeenCalledOnce();
  expect(useHermes.getState().preferred["/project"]).toEqual(profile);
});
it("locks restored profiles and reports replacement instead of selecting a different profile", async () => {
  vi.mocked(invoke).mockImplementation(async command => command === "hermes_binding" ? {profile} : command === "hermes_profiles" ? [{...profile,identity:"replacement"}] : catalog);
  render(<HermesProfileModels threadId="existing" model="service:missing" onSelect={vi.fn()}/>);
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("Profile missing or replaced"));
  expect((screen.getByRole("combobox",{name:"Hermes profile"}) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByRole("status").textContent).toContain("service:missing");
});
it("surfaces catalog failures without erasing the profile selection", async () => {
  useHermes.setState({selections:{draft:profile}});
  vi.mocked(invoke).mockImplementation(async command => {
    if(command === "hermes_catalog") throw new Error("setup_required: credentials revoked");
    return command === "hermes_profiles" ? [profile] : null;
  });
  render(<HermesProfileModels threadId="draft" model="service:current" onSelect={vi.fn()}/>);
  await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("credentials revoked"));
  expect(useHermes.getState().selections.draft).toEqual(profile);
  expect(screen.queryByRole("button",{name:/Use profile default/})).toBeNull();
});
it("marks the current model so the selection is visible in the list", async () => {
  render(<HermesProfileModels threadId="draft" projectPath="/project" model="service:current" onSelect={vi.fn()}/>);
  const current = await screen.findByRole("button",{name:/Native model label/});
  expect(current.getAttribute("aria-current")).toBe("true");
  expect(screen.getByRole("button",{name:/Use profile default/}).getAttribute("aria-current")).toBeNull();
});
