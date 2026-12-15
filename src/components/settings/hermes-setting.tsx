import { isRemoteClient } from "@/components/remote/is-remote-client";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { ChevronRight, MoreHorizontal, RefreshCw } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";
import { Button } from "@/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ProviderLogo } from "@/components/chat/provider-logo";
import { cn } from "@/lib/utils";
import { useSettingsStore } from "@/stores/settings-store";
import { useHermes, hermesProfileKey, HERMES_DEFAULT_PROFILE_SETTING, type HermesProfile } from "@/stores/hermes-store";
import { DetailHeader, DetailRow, DetailSection, StatusLine, type ProviderStatus } from "./provider-parts";

const AUTOMATIC = "__automatic__";

function useHermesProfiles() {
  const profiles = useHermes(s => s.profiles);
  useEffect(() => {
    // A failed listing stays unloaded so the next mount retries instead of reporting profiles as missing.
    if (!useHermes.getState().profiles) useHermes.getState().loadProfiles().catch(() => {});
  }, []);
  return profiles;
}

/** Which profile a new Hermes chat starts with; the chat picker can still switch before the first turn. */
export function HermesDefaultProfileSetting() {
  const id = useSettingsStore(s => s.settings[HERMES_DEFAULT_PROFILE_SETTING] ?? "");
  const set = useSettingsStore(s => s.set);
  const profiles = useHermesProfiles();
  const unlisted = id && !profiles?.some(p => p.id === id);
  return <Select value={id || AUTOMATIC} onValueChange={v => set(HERMES_DEFAULT_PROFILE_SETTING, v === AUTOMATIC ? "" : v)}>
    <SelectTrigger aria-label="Default Hermes profile" className="w-44">
      <SelectValue />
    </SelectTrigger>
    <SelectContent>
      <SelectItem value={AUTOMATIC}>Automatic</SelectItem>
      {unlisted && <SelectItem value={id}>{profiles ? `${id} · not found` : id}</SelectItem>}
      {profiles?.map(p => <SelectItem key={hermesProfileKey(p)} value={p.id}>{p.id}</SelectItem>)}
    </SelectContent>
  </Select>;
}

type CatalogSlot = ReturnType<typeof useHermes.getState>["catalogs"][string];

function profileStatus(slot: CatalogSlot | undefined): ProviderStatus | null {
  if (!slot) return null;
  if (slot.loading) return { tone: "pending", label: "Checking…" };
  if (slot.error) return { tone: "error", label: "Not working" };
  if (slot.value?.state === "ready") return { tone: "ok", label: "Ready" };
  if (slot.value) return { tone: "warn", label: "Unsupported" };
  return null;
}

/** Settings → Providers → Hermes: its profiles, the default one, and where
 *  Hermes is installed. */
export function HermesProviderDetail({
  status,
  enabled,
  onEnabledChange,
}: {
  status: ProviderStatus;
  enabled: boolean;
  onEnabledChange: (enabled: boolean) => void;
}) {
  return <div>
    <DetailHeader
      logo={<ProviderLogo provider="hermes" className="size-5" />}
      name="Hermes"
      tag="Experimental"
      status={status}
      enabled={enabled}
      onEnabledChange={onEnabledChange}
    />
    {enabled ? <HermesSetting /> : <DetailSection title="Turned off">
      <p className="text-body-sm text-muted-foreground">Hermes is hidden from the model picker and new chats. Chats that already use it keep working.</p>
    </DetailSection>}
  </div>;
}

export function HermesSetting() {
  const settings = useSettingsStore(s => s.settings);
  const set = useSettingsStore(s => s.set);
  const [installation, setInstallation] = useState(settings["hermes.installation"] ?? "hermes");
  const [root, setRoot] = useState(settings["hermes.root"] ?? "");
  const profiles = useHermesProfiles();
  const catalogs = useHermes(s => s.catalogs);
  const defaultId = settings[HERMES_DEFAULT_PROFILE_SETTING] ?? "";
  const [status, setStatus] = useState("");
  // Which action is in flight ("save" or a profile key), so a slow Hermes
  // probe reads as working and cannot be fired twice.
  const [busy, setBusy] = useState<string | null>(null);
  const run = (key: string, action: () => Promise<void>) => {
    setBusy(key);
    void action().catch(e => setStatus(String(e))).finally(() => setBusy(null));
  };
  const [advancedOpen, setAdvancedOpen] = useState(false);
  // Disconnecting can cut off background learning, so it asks first. The
  // target outlives the open flag so the title keeps its name while closing.
  const [disconnectOpen, setDisconnectOpen] = useState(false);
  const [disconnectTarget, setDisconnectTarget] = useState<HermesProfile | null>(null);
  const spinner = <Spinner className="size-3.5" aria-hidden />;
  const check = (p: HermesProfile) => run(hermesProfileKey(p), async () => {
    await useHermes.getState().refresh(p);
    const slot = useHermes.getState().catalogs[hermesProfileKey(p)];
    setStatus(slot.error ?? slot.value?.message ?? `${p.id}: ${slot.value?.state ?? "unknown"}. External authentication and compressed-history recovery are not certified.`);
  });
  return <section aria-label="Hermes setup">
    <DetailSection
      title="Profiles"
      description="Create profiles, credentials and ACP dependencies in Hermes. Use one active interface per profile."
    >
      <div className="space-y-1">
        {profiles === null && <p className="text-body-sm text-subtle-foreground">Looking for profiles…</p>}
        {profiles?.length === 0 && <p className="text-body-sm text-muted-foreground">No Hermes profiles found. {isRemoteClient() ? "Check the installation on your desktop." : "Check where Hermes is installed under Advanced."}</p>}
        {profiles?.map(p => {
          const key = hermesProfileKey(p);
          const ps = profileStatus(catalogs[key]);
          return <DetailRow key={p.home}>
            <div className="flex min-w-0 flex-1 items-baseline gap-2 text-body-sm font-medium text-foreground">
              <span className="truncate">{p.id}</span>
              {defaultId === p.id && <span className="shrink-0 text-caption font-normal text-subtle-foreground">Default</span>}
            </div>
            {busy === key ? spinner : ps && <StatusLine status={ps} />}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button type="button" variant="ghost" size="icon-xs" aria-label={`${p.id} actions`} disabled={busy !== null}>
                  <MoreHorizontal />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => check(p)}>Check runtime</DropdownMenuItem>
                <DropdownMenuItem disabled={defaultId === p.id} onSelect={() => set(HERMES_DEFAULT_PROFILE_SETTING, p.id)}>Make default</DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onSelect={() => { setDisconnectTarget(p); setDisconnectOpen(true); }}>Disconnect…</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </DetailRow>;
        })}
        <div data-default-profile className="flex items-center justify-between gap-4 pt-3">
          <div className="min-w-0">
            <div className="text-body-sm font-medium text-foreground">Default profile</div>
            <div className="text-label text-subtle-foreground">New Hermes chats start here. A project remembers the profile you last picked.</div>
          </div>
          <HermesDefaultProfileSetting />
        </div>
        <p role="status" className="text-label text-muted-foreground empty:hidden">{status}</p>
      </div>
    </DetailSection>
    {!isRemoteClient() && <DetailSection title="Advanced">
      <Collapsible open={advancedOpen} onOpenChange={setAdvancedOpen}>
        <CollapsibleTrigger className="-mt-1 flex items-center gap-1.5 text-body-sm text-muted-foreground transition-colors duration-100 hover:text-foreground">
          <ChevronRight className={cn("size-3.5 transition-transform duration-150", advancedOpen && "rotate-90")} />
          {advancedOpen ? "Hide" : "Executable and Hermes root"}
        </CollapsibleTrigger>
        <CollapsibleContent className="mt-3 space-y-3">
          <label className="block text-label text-muted-foreground">Hermes executable<Input className="mt-1 font-mono" value={installation} onChange={e => setInstallation(e.target.value)} /></label>
          <label className="block text-label text-muted-foreground">Hermes root<Input className="mt-1 font-mono" placeholder="Default Hermes root" value={root} onChange={e => setRoot(e.target.value)} /></label>
          <Button type="button" variant="outline" size="sm" disabled={busy !== null} onClick={() => run("save", async () => {
            await set("hermes.installation", installation);
            await set("hermes.root", root);
            useHermes.setState({catalogs:{}});
            const values = await useHermes.getState().loadProfiles(true);
            setStatus(`${values.length} profiles found.`);
          })}>{busy === "save" ? spinner : <RefreshCw />}Save and refresh</Button>
        </CollapsibleContent>
      </Collapsible>
    </DetailSection>}
    <AlertDialog open={disconnectOpen} onOpenChange={setDisconnectOpen}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Disconnect {disconnectTarget?.id}?</AlertDialogTitle>
          <AlertDialogDescription>Codemux stops its Hermes session for this profile. Background learning may not finish; worktrees are kept.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => {
            const profile = disconnectTarget;
            if (!profile) return;
            run(hermesProfileKey(profile), async () => {
              await invoke("hermes_disconnect", { profile });
              setStatus("Disconnected. Background learning completion is not guaranteed; worktrees are retained.");
            });
          }}>Disconnect</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  </section>;
}
