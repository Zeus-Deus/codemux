import { setImmediate } from "node:timers/promises";
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
import { invoke } from "@tauri-apps/api/core";
import { hermesProfileKey, hermesModelUnavailable, pickHermesProfile, useHermes, HERMES_DEFAULT_PROFILE_SETTING, type HermesProfile, type HermesCatalog } from "./hermes-store";
import { useSettingsStore } from "./settings-store";
const profile = (id: string): HermesProfile => ({ schema_version:1, host:"local", installation:"/bin/hermes", root:"/profiles", id, home:`/profiles/${id}`, identity:id });
const catalog = (model: string): HermesCatalog => ({state:"ready",message:null,session:{models:{currentModelId:model,availableModels:[]}}});
beforeEach(() => {vi.mocked(invoke).mockReset();useHermes.setState({selections:{},preferred:{},fixed:{},catalogs:{},profiles:null});useSettingsStore.setState({settings:{}});});
describe("Hermes profile catalogs", () => {
  it("keeps two profiles isolated and rejects an older refresh for the same profile", async () => {
    const pending: Array<(v: HermesCatalog) => void> = [];
    vi.mocked(invoke).mockImplementation(() => new Promise(resolve => pending.push(resolve as (v:HermesCatalog)=>void)));
    const a=profile("a"), b=profile("b");
    const older=useHermes.getState().refresh(a), other=useHermes.getState().refresh(b), newer=useHermes.getState().refresh(a);
    pending[2](catalog("a-new"));await newer;
    pending[1](catalog("b"));await other;
    pending[0](catalog("a-old"));await older;
    expect(useHermes.getState().catalogs[hermesProfileKey(a)].value?.session.models?.currentModelId).toBe("a-new");
    expect(useHermes.getState().catalogs[hermesProfileKey(b)].value?.session.models?.currentModelId).toBe("b");
  });
  it("restores immutable native identity and keeps future project preference separate", async () => {
    const a=profile("a"), b=profile("b");useHermes.getState().select("draft","project",a);
    vi.mocked(invoke).mockResolvedValue({profile:a});await useHermes.getState().restore("live");
    useHermes.getState().select("live","project",b);useHermes.getState().select("new","project",b);
    expect(useHermes.getState().selections.live).toEqual(a);
    expect(useHermes.getState().preferred.project).toEqual(b);
  });
  it("does not turn discovery failure into an empty successful catalog", async () => {
    vi.mocked(invoke).mockRejectedValue("setup_required: ACP dependencies missing");const p=profile("a");await useHermes.getState().refresh(p);
    expect(useHermes.getState().catalogs[hermesProfileKey(p)]).toEqual({loading:false,error:"setup_required: ACP dependencies missing",value:null});
  });
  it("blocks ambiguous custom routes without splitting opaque model IDs", () => {
    expect(hermesModelUnavailable("custom:fixture:gpt-4.1")).toBe(true);
    expect(hermesModelUnavailable("custom:gpt-4.1")).toBe(false);
    expect(hermesModelUnavailable("openrouter:org/model:variant")).toBe(false);
  });
});
describe("pickHermesProfile", () => {
  it("uses the only installed profile without a configured default", () => {
    expect(pickHermesProfile([profile("default")], "project")).toEqual(profile("default"));
    expect(pickHermesProfile([profile("a"), profile("b")], "project")).toBeNull();
  });
  it("prefers the project's last explicit pick, then the Settings default", () => {
    const a=profile("a"), b=profile("b"), c=profile("c");
    useSettingsStore.setState({settings:{[HERMES_DEFAULT_PROFILE_SETTING]:"b"}});
    expect(pickHermesProfile([a,b,c], "project")).toEqual(b);
    useHermes.getState().select("draft","project",c);
    expect(pickHermesProfile([a,b,c], "project")).toEqual(c);
    expect(pickHermesProfile([a,b,c], "other")).toEqual(b);
  });
  it("ignores a default or remembered profile that no longer exists", () => {
    useSettingsStore.setState({settings:{[HERMES_DEFAULT_PROFILE_SETTING]:"gone"}});
    useHermes.setState({preferred:{project:profile("removed")}});
    expect(pickHermesProfile([profile("a"), profile("b")], "project")).toBeNull();
    expect(pickHermesProfile([profile("a")], "project")).toEqual(profile("a"));
  });
  it("does not remember automatic picks as the project's preference", () => {
    useHermes.getState().select("draft","project",profile("a"),false);
    expect(useHermes.getState().selections.draft).toEqual(profile("a"));
    expect(useHermes.getState().preferred.project).toBeUndefined();
  });
});
describe("loadProfiles", () => {
  it("shares one listing between concurrent readers", async () => {
    vi.mocked(invoke).mockResolvedValue([profile("a")]);
    const [first, second] = await Promise.all([useHermes.getState().loadProfiles(), useHermes.getState().loadProfiles()]);
    expect(vi.mocked(invoke)).toHaveBeenCalledTimes(1);
    expect(first).toBe(second);
    expect(useHermes.getState().profiles).toEqual([profile("a")]);
  });
  it("leaves profiles unloaded after a failed listing so the next reader retries", async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error("hermes not found")).mockResolvedValueOnce([profile("a")]);
    await expect(useHermes.getState().loadProfiles()).rejects.toThrow("hermes not found");
    expect(useHermes.getState().profiles).toBeNull();
    await useHermes.getState().loadProfiles();
    expect(useHermes.getState().profiles).toEqual([profile("a")]);
  });
  it("lets an explicit refresh replace a listing that started before settings changed", async () => {
    const pending: Array<(v: HermesProfile[]) => void> = [];
    vi.mocked(invoke).mockImplementation(() => new Promise(resolve => pending.push(resolve as (v: HermesProfile[]) => void)));
    const stale = useHermes.getState().loadProfiles();
    const fresh = useHermes.getState().loadProfiles(true);
    expect(vi.mocked(invoke)).toHaveBeenCalledTimes(2);
    pending[1]([profile("new")]); await fresh;
    pending[0]([profile("old")]);
    await expect(stale).resolves.toEqual([profile("new")]);
    expect(useHermes.getState().profiles).toEqual([profile("new")]);
  });
  it.each(["success", "failure"])("waits for the replacement when the old listing settles first (%s)", async outcome => {
    let finishOld!: (profiles: HermesProfile[]) => void;
    let rejectOld!: (reason: Error) => void;
    let finishNew!: (profiles: HermesProfile[]) => void;
    const old = new Promise<HermesProfile[]>((resolve, reject) => {
      finishOld = resolve;
      rejectOld = reject;
    });
    const fresh = new Promise<HermesProfile[]>(resolve => { finishNew = resolve; });
    vi.mocked(invoke).mockReturnValueOnce(old).mockReturnValueOnce(fresh);
    const first = useHermes.getState().loadProfiles();
    const replacement = useHermes.getState().loadProfiles(true);
    const settled = vi.fn();
    void first.then(settled, settled);
    if (outcome === "success") finishOld([profile("old")]);
    else rejectOld(new Error("superseded"));
    await setImmediate();
    expect(settled).not.toHaveBeenCalled();
    expect(useHermes.getState().profiles).toBeNull();
    expect(useHermes.getState().loadProfiles()).toBe(replacement);
    const profiles = [profile("new")];
    finishNew(profiles);
    await expect(Promise.all([first, replacement])).resolves.toEqual([profiles, profiles]);
    expect(useHermes.getState().profiles).toBe(profiles);
  });
});
