import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { useCallback, useEffect, useMemo, useState } from "react";

import { ArrowUpRight, CalendarClock, Plus, RefreshCw } from "lucide-react";
import { openUrl } from "@tauri-apps/plugin-opener";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import {
  groupWorkspacesByProject,
  useAppStore,
  useHomeDir,
} from "@/stores/app-store";
import {
  automationsCheckRepoAccess,
  automationsCreate,
  automationsDelete,
  automationsList,
  automationsRuns,
  automationsSetEnabled,
  automationsUpdate,
  hostsList,
  type AutomationInput,
  type AutomationRunView,
  type AutomationTrigger,
  type AutomationView,
  type HostView,
  type RepoAccessResult,
} from "@/tauri/commands";
import { Eyebrow } from "@/components/ui/eyebrow";
import { Spinner } from "@/components/ui/spinner";
import { Switch } from "@/components/ui/switch";
import { toggleVariants } from "@/components/ui/toggle";
import {
  StatusIndicator,
  StatusSymbol,
  type StatusKind,
} from "@/components/ui/status-indicator";
import { ProviderLogo } from "@/components/chat/provider-logo";
import { escapeClaimedElsewhere } from "@/lib/escape-guard";
import { useProbedProviderHealth } from "@/stores/provider-health-store";
import {
  AUTOMATION_AGENTS,
  AUTOMATION_PROVIDERS,
  AgentReadinessRow,
  agentBlocked,
  preferredAutomationAgent,
} from "./agent-readiness";
import { WEBHOOK_PLACEHOLDERS, WebhookPanel } from "./webhook-panel";

/** A project currently open in the Codemux sidebar — the source for
 *  the project picker. */
interface ProjectOption {
  name: string;
  path: string;
}

/**
 * The Automations management panel — rendered full-screen by
 * `AutomationsView`, reached from the left sidebar.
 *
 * Scheduled agent runs: a named prompt + agent + recurrence that fires
 * on a chosen host. A sidebar-list + detail-pane layout. The schedule
 * is stored as a complete RFC 5545 iCalendar block; the builder below
 * composes the common hourly/daily/weekly cases, and a raw field
 * handles anything else.
 */

type Frequency = "HOURLY" | "DAILY" | "WEEKLY";

const WEEKDAYS: Array<{ value: string; label: string }> = [
  { value: "MO", label: "Monday" },
  { value: "TU", label: "Tuesday" },
  { value: "WE", label: "Wednesday" },
  { value: "TH", label: "Thursday" },
  { value: "FR", label: "Friday" },
  { value: "SA", label: "Saturday" },
  { value: "SU", label: "Sunday" },
];

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

/** Build a complete RFC 5545 schedule from the friendly builder fields. */
function composeSchedule(opts: {
  frequency: Frequency;
  hour: number;
  minute: number;
  weekday: string;
  timezone: string;
}): string {
  const now = new Date();
  const datestamp = `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(
    now.getDate(),
  )}`;
  if (opts.frequency === "HOURLY") {
    return `DTSTART:${datestamp}T000000Z\nRRULE:FREQ=HOURLY;BYMINUTE=${opts.minute};BYSECOND=0`;
  }
  const time = `${pad2(opts.hour)}${pad2(opts.minute)}00`;
  const dtstart = `DTSTART;TZID=${opts.timezone}:${datestamp}T${time}`;
  if (opts.frequency === "WEEKLY") {
    return `${dtstart}\nRRULE:FREQ=WEEKLY;BYDAY=${opts.weekday}`;
  }
  return `${dtstart}\nRRULE:FREQ=DAILY`;
}

interface BuilderState {
  frequency: Frequency;
  hour: number;
  minute: number;
  weekday: string;
}

/** Best-effort reverse of `composeSchedule` so editing an automation
 *  re-opens the builder pre-filled. Returns null for any schedule the
 *  builder cannot represent — the form then falls back to a raw field. */
function parseSchedule(schedule: string): BuilderState | null {
  const freq = schedule.match(/FREQ=(HOURLY|DAILY|WEEKLY)/);
  if (!freq) return null;
  const frequency = freq[1] as Frequency;
  // Reject anything the builder does not emit (intervals, bounds).
  if (/INTERVAL=|COUNT=|UNTIL=/.test(schedule)) return null;

  if (frequency === "HOURLY") {
    const minute = schedule.match(/BYMINUTE=(\d{1,2})/);
    return {
      frequency,
      hour: 0,
      minute: minute ? Number(minute[1]) : 0,
      weekday: "MO",
    };
  }
  const time = schedule.match(/:\d{8}T(\d{2})(\d{2})\d{2}/);
  if (!time) return null;
  const hour = Number(time[1]);
  const minute = Number(time[2]);
  if (frequency === "WEEKLY") {
    const byday = schedule.match(/BYDAY=([A-Z]{2})\b/);
    if (!byday) return null;
    return { frequency, hour, minute, weekday: byday[1] };
  }
  return { frequency, hour, minute, weekday: "MO" };
}

/** Human one-liner for the detail pane and list. */
function describeSchedule(schedule: string): string {
  const parsed = parseSchedule(schedule);
  if (!parsed) return "Custom schedule";
  const time = `${pad2(parsed.hour)}:${pad2(parsed.minute)}`;
  if (parsed.frequency === "HOURLY") {
    return `Hourly at :${pad2(parsed.minute)}`;
  }
  if (parsed.frequency === "DAILY") return `Daily at ${time}`;
  const day = WEEKDAYS.find((d) => d.value === parsed.weekday)?.label ?? parsed.weekday;
  return `Weekly on ${day} at ${time}`;
}

/** One-line description of what starts an automation's runs. */
function describeTrigger(automation: AutomationView): string {
  return automation.trigger_type === "webhook"
    ? "On webhook"
    : describeSchedule(automation.schedule);
}

function byNameInsensitive(a: AutomationView, b: AutomationView): number {
  return a.name.toLowerCase().localeCompare(b.name.toLowerCase());
}

const browserTimezone = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
};

/** Draft state for the create/edit form. */
interface FormDraft {
  /** Fixed once the automation exists. */
  trigger: AutomationTrigger;
  name: string;
  prompt: string;
  agent: string;
  timezone: string;
  hostId: number | null;
  projectPath: string;
  retentionLimit: number;
  builder: BuilderState;
  /** Raw schedule string — used when `rawMode` is on. */
  rawSchedule: string;
  rawMode: boolean;
  /** True once the user has chosen "Other path…" in the project picker,
   *  so the manual-path input stays open even while it is still empty. */
  projectCustom: boolean;
  /** True for a saved agent or an explicit user choice. Automatic defaults
   *  may follow fresh readiness answers until the user chooses an agent. */
  agentPicked: boolean;
}

function emptyDraft(): FormDraft {
  return {
    trigger: "schedule",
    name: "",
    prompt: "",
    agent: "claude",
    timezone: browserTimezone(),
    hostId: null,
    projectPath: "",
    retentionLimit: 10,
    builder: { frequency: "DAILY", hour: 9, minute: 0, weekday: "MO" },
    rawSchedule: "",
    rawMode: false,
    projectCustom: false,
    agentPicked: false,
  };
}

function draftFromAutomation(a: AutomationView): FormDraft {
  const parsed = parseSchedule(a.schedule);
  return {
    trigger: a.trigger_type,
    name: a.name,
    prompt: a.prompt,
    agent: a.agent,
    timezone: a.timezone,
    hostId: a.host_id,
    projectPath: a.project_path ?? "",
    retentionLimit: a.retention_limit,
    builder: parsed ?? { frequency: "DAILY", hour: 9, minute: 0, weekday: "MO" },
    rawSchedule: a.schedule,
    rawMode: a.trigger_type === "schedule" && parsed === null,
    projectCustom: false,
    agentPicked: true,
  };
}

function draftToInput(draft: FormDraft): AutomationInput {
  const webhook = draft.trigger === "webhook";
  const schedule = webhook
    ? ""
    : draft.rawMode
      ? draft.rawSchedule.trim()
      : composeSchedule({ ...draft.builder, timezone: draft.timezone });
  return {
    trigger_type: draft.trigger,
    name: draft.name.trim(),
    prompt: draft.prompt,
    agent: draft.agent,
    schedule,
    timezone: draft.timezone.trim(),
    // Webhook requests arrive at this machine, so the run happens here too.
    host_id: webhook ? null : draft.hostId,
    project_path: draft.projectPath.trim() || null,
    retention_limit: draft.retentionLimit,
  };
}

/** What a form's draft holds that the person typed or chose. An agent the
 *  form picked on its own is not their input, so it does not count. */
function draftSignature(draft: FormDraft): string {
  return JSON.stringify({ ...draft, agent: draft.agentPicked ? draft.agent : null, agentPicked: null });
}

export interface AutomationsSectionProps {
  /**
   * Places the page actions (New automation) and the body. The page puts
   * the actions in its header; on its own the section stacks them.
   */
  frame?: (actions: React.ReactNode, body: React.ReactNode, backToDetail?: () => void) => React.ReactNode;
  /** Leave the page. Given, Escape leaves it — after asking, when a form
   *  holds input that has not been saved. */
  onClose?: () => void;
}

const defaultFrame = (actions: React.ReactNode, body: React.ReactNode) => (
  <div className="flex h-full min-h-0 flex-col">
    {actions && <div className="flex shrink-0 justify-end px-6 pb-2">{actions}</div>}
    {body}
  </div>
);

export function AutomationsSection({ frame = defaultFrame, onClose }: AutomationsSectionProps = {}) {
  const mobile = useMobileLayout();
  const [automations, setAutomations] = useState<AutomationView[]>([]);
  const [hosts, setHosts] = useState<HostView[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // The project picker lists the projects currently open in the
  // sidebar — derived from the live workspace snapshot the same way
  // the sidebar groups them — not every repo ever opened. A project
  // that is not currently open stays reachable through "Other path…",
  // and editing an automation keeps its saved path via custom mode.
  const openWorkspaces = useAppStore((s) => s.appState?.workspaces);
  const homeDir = useHomeDir();
  const projects = useMemo<ProjectOption[]>(() => {
    // Disambiguate a project that lives both locally and on a remote
    // host by host name (local stays clean, remote gets " · <host>"),
    // consistent with the sidebar. `hosts` may be empty until the
    // first load resolves — the memo recomputes when it arrives.
    const hostNameById = new Map(hosts.map((h) => [h.id, h.name] as const));
    return groupWorkspacesByProject(openWorkspaces ?? [], homeDir, hostNameById)
      .map((g) => ({ name: g.projectName, path: g.projectPath }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }, [openWorkspaces, homeDir, hosts]);

  // `null` = not editing. A draft with no matching automation = create.
  const [draft, setDraft] = useState<FormDraft | null>(null);
  const [creating, setCreating] = useState(false);
  // The draft as the form opened, to tell typed input from an untouched form.
  const [baseline, setBaseline] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setError(null);
    try {
      const [fresh, freshHosts] = await Promise.all([
        automationsList(),
        hostsList(),
      ]);
      setAutomations(fresh);
      setHosts(freshHosts);
      if (fresh.length > 0 && selectedId === null) {
        setSelectedId(fresh[0].id);
      } else if (fresh.length === 0) {
        setSelectedId(null);
      } else if (selectedId !== null && !fresh.find((a) => a.id === selectedId)) {
        setSelectedId(fresh[0]?.id ?? null);
      }
    } catch (err) {
      setError(typeof err === "string" ? err : String(err));
    } finally {
      setLoading(false);
    }
  }, [selectedId]);

  useEffect(() => {
    void reload();
    // Mount-only — `reload` closes over `selectedId` but we only want
    // the initial fetch here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const selected = useMemo(
    () => automations.find((a) => a.id === selectedId) ?? null,
    [automations, selectedId],
  );

  const startCreate = useCallback(() => {
    const next = emptyDraft();
    setCreating(true);
    setDraft(next);
    setBaseline(draftSignature(next));
    setError(null);
  }, []);

  const startEdit = useCallback((automation: AutomationView) => {
    const next = draftFromAutomation(automation);
    setCreating(false);
    setDraft(next);
    setBaseline(draftSignature(next));
    setError(null);
  }, []);

  const cancelForm = useCallback(() => {
    setDraft(null);
    setCreating(false);
    setError(null);
  }, []);

  const handleSave = useCallback(async () => {
    if (!draft) return;
    setBusy(true);
    setError(null);
    try {
      const input = draftToInput(draft);
      const saved =
        creating || selected === null
          ? await automationsCreate(input)
          : await automationsUpdate(selected.id, input);
      setAutomations((prev) => {
        const without = prev.filter((a) => a.id !== saved.id);
        return [...without, saved].sort(byNameInsensitive);
      });
      setSelectedId(saved.id);
      setDraft(null);
      setCreating(false);
    } catch (err) {
      setError(typeof err === "string" ? err : String(err));
    } finally {
      setBusy(false);
    }
  }, [draft, creating, selected]);

  const handleToggleEnabled = useCallback(async (automation: AutomationView) => {
    setBusy(true);
    setError(null);
    try {
      const updated = await automationsSetEnabled(
        automation.id,
        !automation.enabled,
      );
      setAutomations((prev) =>
        prev.map((a) => (a.id === updated.id ? updated : a)),
      );
    } catch (err) {
      setError(typeof err === "string" ? err : String(err));
    } finally {
      setBusy(false);
    }
  }, []);

  const handleDelete = useCallback(async (automation: AutomationView) => {
    if (
      !window.confirm(
        `Delete the automation "${automation.name}"? Its run history is kept.`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await automationsDelete(automation.id);
      setAutomations((prev) => prev.filter((a) => a.id !== automation.id));
      if (selectedId === automation.id) setSelectedId(null);
    } catch (err) {
      setError(typeof err === "string" ? err : String(err));
    } finally {
      setBusy(false);
    }
  }, [selectedId]);

  const unsaved = draft !== null && baseline !== null && draftSignature(draft) !== baseline;
  const canDiscard = useCallback(
    () => !unsaved || window.confirm("Discard the automation you were editing?"),
    [unsaved],
  );
  const editingOnMobile = mobile && draft !== null;
  const backToDetail = useCallback(() => {
    if (!busy && canDiscard()) cancelForm();
  }, [busy, canDiscard, cancelForm]);

  // Escape leaves the page, but never takes typed input with it: the key
  // belongs to a field, menu or dialog that has focus, and an open form
  // with unsaved input asks first.
  useEffect(() => {
    if (!onClose) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || escapeClaimedElsewhere(event)) return;
      if (editingOnMobile) backToDetail();
      else if (canDiscard()) onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose, canDiscard, editingOnMobile, backToDetail]);

  if (loading) {
    return frame(
      null,
      <div className="flex items-center justify-center gap-2 py-12 text-body-sm text-subtle-foreground">
        <Spinner className="size-3.5" />
        Loading automations…
      </div>,
    );
  }

  // First run: no automations and not mid-create. A single inviting
  // hero reads far better than an empty list beside an empty pane.
  if (automations.length === 0 && draft === null) {
    return frame(
      null,
      <div className="flex min-h-0 flex-1 items-center justify-center px-6 py-12">
        <div className="flex max-w-sm flex-col items-center gap-3 text-center">
          <CalendarClock aria-hidden className="size-5 text-subtle-foreground" />
          <h2 className="text-body-lg font-semibold text-foreground">No automations yet</h2>
          <p className="text-body-sm leading-relaxed text-muted-foreground">
            Run an agent on a schedule — triage issues each morning,
            sweep stale branches nightly, post a weekly summary — or when
            a webhook arrives, like a new GitHub issue.
          </p>
          <Button type="button" size="sm" className="mt-2" onClick={startCreate}>
            <Plus className="size-3.5" />
            New automation
          </Button>
          {error && <ErrorLine message={error} />}
        </div>
      </div>,
    );
  }

  const newButton = (
    <Button type="button" size="sm" onClick={startCreate}>
      <Plus className="size-3.5" />
      New automation
    </Button>
  );

  return frame(
    mobile || (draft !== null && creating) ? null : newButton,
    <div
      key={mobile ? (draft ? "editor" : selectedId) : "desktop"}
      data-mobile-automations
      data-mobile-unsaved={editingOnMobile && unsaved || undefined}
      className={cn(
        "thin-scrollbar flex min-h-0 flex-1 overflow-y-auto",
        mobile ? "flex-col gap-4 px-4 pb-6" : "gap-x-4",
      )}
    >
      {mobile && !draft && (
        <div className="flex items-center gap-2">
          <select
            aria-label="Automation"
            className="mobile-pane-picker flex-1"
            value={selectedId ?? ""}
            onChange={(event) => setSelectedId(Number(event.target.value))}
          >
            <option value="" disabled>Select automation</option>
            {automations.map((automation) => (
              <option key={automation.id} value={automation.id}>
                {automation.name}
              </option>
            ))}
          </select>
          <Button onClick={startCreate}>New</Button>
        </div>
      )}

      <nav
        aria-label="Automations"
        style={{ display: mobile ? "none" : undefined }}
        className="flex w-70 min-w-50 shrink flex-col self-start pl-4 pr-3 pt-1"
      >
        <ul className="flex flex-col">
          {automations.map((automation) => {
            const active = selectedId === automation.id && (draft === null || !creating);
            const status = listStatus(automation);
            return (
              <li key={automation.id}>
                <button
                  type="button"
                  aria-current={active || undefined}
                  onClick={() => {
                    setSelectedId(automation.id);
                    setDraft(null);
                  }}
                  className={cn(
                    "flex w-full flex-col gap-0.75 rounded-control p-2 text-left transition-colors duration-150",
                    active ? "bg-sel" : "hover:bg-sel",
                  )}
                >
                  <span
                    className={cn(
                      "truncate text-body-sm",
                      active || status?.kind === "failed"
                        ? "font-semibold text-foreground"
                        : "text-subtle-foreground",
                    )}
                  >
                    {automation.name}
                  </span>
                  <span className="flex min-w-0 items-center gap-2 text-label text-subtle-foreground">
                    {status && (
                      <StatusIndicator
                        status={status.kind}
                        label={status.word}
                        showLabel
                        size="sm"
                        className={cn("shrink-0", status.className)}
                      />
                    )}
                    {automation.dirty && (
                      <span className="flex shrink-0 items-center gap-1.5 font-medium text-muted-foreground">
                        <RefreshCw aria-hidden className="size-3" />
                        Pending sync
                      </span>
                    )}
                    <span className="min-w-0 flex-1 truncate">{describeTrigger(automation)}</span>
                  </span>
                </button>
              </li>
            );
          })}
        </ul>
      </nav>

      <main className={cn("min-w-0 pt-1", mobile ? "flex-none" : "flex-[999_1_0%] pb-6 pl-3 pr-6")}>
        <div className="flex w-full max-w-[720px] flex-col gap-4">
          {error && <ErrorLine message={error} />}

          {draft !== null ? (
            <AutomationForm
              draft={draft}
              setDraft={setDraft}
              hosts={hosts}
              projects={projects}
              busy={busy}
              creating={creating || selected === null}
              onSave={handleSave}
              onCancel={mobile ? backToDetail : cancelForm}
            />
          ) : !selected ? (
            <p className="py-12 text-center text-body-sm text-subtle-foreground">
              Select an automation, or create a new one.
            </p>
          ) : (
            <AutomationDetail
              automation={selected}
              hosts={hosts}
              busy={busy}
              onEdit={() => startEdit(selected)}
              onToggleEnabled={() => void handleToggleEnabled(selected)}
              onDelete={() => void handleDelete(selected)}
              onChanged={(updated) =>
                setAutomations((prev) =>
                  prev.map((a) => (a.id === updated.id ? updated : a)),
                )
              }
            />
          )}
        </div>
      </main>
    </div>,
    editingOnMobile ? backToDetail : undefined,
  );
}

function ErrorLine({ message }: { message: string }) {
  return (
    <p role="alert" className="flex items-start gap-2 text-body-sm leading-relaxed text-bad">
      <StatusSymbol status="failed" size="sm" labelled={false} className="mt-1" />
      <span className="min-w-0 select-text">{message}</span>
    </p>
  );
}

/** The one state worth a word in the list; a healthy enabled automation
 *  says nothing. */
function listStatus(
  automation: AutomationView,
): { kind: StatusKind; word: string; className?: string } | null {
  if (!automation.enabled) return { kind: "idle", word: "Paused" };
  if (automation.last_run_status === "failed") return { kind: "failed", word: "Last run failed" };
  return null;
}

// ── Detail view ──

function AutomationDetail({
  automation,
  hosts,
  busy,
  onEdit,
  onToggleEnabled,
  onDelete,
  onChanged,
}: {
  automation: AutomationView;
  hosts: HostView[];
  busy: boolean;
  onEdit: () => void;
  onToggleEnabled: () => void;
  onDelete: () => void;
  onChanged: (updated: AutomationView) => void;
}) {
  const webhook = automation.trigger_type === "webhook";
  const hostLabel =
    automation.host_id === null
      ? "This machine"
      : (hosts.find((h) => h.id === automation.host_id)?.name ??
        "Removed host");
  const agent = AUTOMATION_AGENTS.find((a) => a.value === automation.agent);
  const agentLabel = agent?.label ?? automation.agent;
  const lastRun = automation.last_run_status ? RUN_STATUS[automation.last_run_status] : undefined;

  return (
    <div className="flex flex-col gap-7">
      <div className="flex flex-col gap-3.5">
        <div className="flex min-h-8 flex-wrap items-center gap-x-3.5 gap-y-2">
          <h2 className="min-w-0 flex-[1_1_260px] truncate text-title font-semibold text-foreground">
            {automation.name}
          </h2>
          <label className="flex shrink-0 items-center gap-2 text-label text-foreground">
            <Switch
              checked={automation.enabled}
              disabled={busy}
              onCheckedChange={onToggleEnabled}
              aria-label="Enabled"
            />
            {automation.enabled ? "Enabled" : "Paused"}
          </label>
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={onEdit}>
            Edit
          </Button>
        </div>

        <dl className="flex flex-col text-body-sm">
          <Fact label="Starts">{describeTrigger(automation)}</Fact>
          {!webhook && automation.next_run_at && (
            <Fact label="Next run">{formatStamp(automation.next_run_at)}</Fact>
          )}
          {automation.last_run_at && (
            <Fact label="Last run">
              {formatStamp(automation.last_run_at)}
              {lastRun && (
                <StatusIndicator status={lastRun.kind} label={lastRun.word} showLabel size="sm" className="text-label" />
              )}
            </Fact>
          )}
          <Fact label="Agent">
            {agent && (
              <span aria-hidden className="flex">
                <ProviderLogo provider={agent.value} className="size-3.5" />
              </span>
            )}
            {agentLabel}
          </Fact>
          <Fact label="Runs on">{hostLabel}</Fact>
          {automation.dirty && (
            <Fact label="Sync">
              <span className="flex items-center gap-1.5 text-muted-foreground">
                <RefreshCw aria-hidden className="size-3" />
                Pending sync
              </span>
            </Fact>
          )}
        </dl>

        <RepoAccessRow
          hostId={automation.host_id}
          projectPath={automation.project_path}
          projectRemote={automation.project_remote}
        />
      </div>

      {webhook && (
        // Keyed so a slow load or rotation for one automation can never land
        // in another's panel.
        <WebhookPanel key={automation.id} automation={automation} onChanged={onChanged} />
      )}

      <section aria-labelledby="automation-prompt" className="flex flex-col gap-2">
        <Eyebrow id="automation-prompt" asChild>
          <h3>Prompt</h3>
        </Eyebrow>
        <p className="thin-scrollbar max-h-40 select-text overflow-y-auto whitespace-pre-wrap rounded-md bg-popover px-3.5 py-2.5 text-body-sm leading-5 text-foreground">
          {automation.prompt}
        </p>
      </section>

      <RunHistory automationId={automation.id} />

      <div className="flex min-h-7 items-center">
        <Button
          type="button"
          variant="destructive"
          size="sm"
          className="-ml-2.5"
          disabled={busy}
          onClick={onDelete}
        >
          Delete automation
        </Button>
      </div>
    </div>
  );
}

function Fact({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-h-7.5 items-center gap-2.5">
      <dt className="w-19 shrink-0 text-subtle-foreground">{label}</dt>
      <dd className="flex min-w-0 flex-1 items-center gap-2 text-foreground tabular-nums">
        {children}
      </dd>
    </div>
  );
}

function formatStamp(stamp: string | null): string {
  if (!stamp) return "—";
  const date = new Date(stamp);
  if (Number.isNaN(date.getTime())) return stamp;
  return date.toLocaleString();
}

// ── Run history ──

const RUN_STATUS: Record<string, { kind: StatusKind; word: string }> = {
  scheduled: { kind: "idle", word: "Scheduled" },
  running: { kind: "working", word: "Running" },
  succeeded: { kind: "done", word: "Succeeded" },
  failed: { kind: "failed", word: "Failed" },
  skipped_offline: { kind: "idle", word: "Skipped offline" },
  skipped_busy: { kind: "idle", word: "Skipped busy" },
};

function runStatus(status: string): { kind: StatusKind; word: string } {
  const known = RUN_STATUS[status];
  if (known) return known;
  const word = status.replace(/_/g, " ");
  return { kind: "idle", word: word.charAt(0).toUpperCase() + word.slice(1) };
}

function RunHistory({ automationId }: { automationId: number }) {
  const [runs, setRuns] = useState<AutomationRunView[]>([]);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    automationsRuns(automationId, 20)
      .then((fresh) => {
        if (!cancelled) setRuns(fresh);
      })
      .catch(() => {
        if (!cancelled) setRuns([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [automationId]);

  return (
    <section aria-labelledby="automation-runs" className="flex flex-col gap-1.5">
      <div className="flex items-baseline gap-2">
        <Eyebrow id="automation-runs" asChild>
          <h3>Run history</h3>
        </Eyebrow>
        {runs.length > 0 && (
          <span className="text-caption tabular-nums text-subtle-foreground">{runs.length}</span>
        )}
      </div>
      {loading ? (
        <p className="text-label leading-5 text-subtle-foreground">Loading…</p>
      ) : runs.length === 0 ? (
        <p className="text-label leading-5 text-subtle-foreground">
          No runs yet. Each run will appear here.
        </p>
      ) : (
        <ul className="flex flex-col">
          {runs.map((run) => {
            const status = runStatus(run.status);
            return (
              <li
                key={run.id}
                title={run.error ?? undefined}
                className="flex h-7.5 items-center gap-3.5 text-label"
              >
                <span className="w-39 shrink-0 truncate tabular-nums text-subtle-foreground">
                  {formatStamp(run.scheduled_for)}
                </span>
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  {run.pr_url ? (
                    <button
                      type="button"
                      onClick={() => void openUrl(run.pr_url as string)}
                      className="inline-flex min-w-0 items-center gap-1 truncate text-left text-muted-foreground transition-colors duration-100 hover:text-foreground hover:underline"
                    >
                      Pull request
                      <ArrowUpRight aria-hidden className="size-3 shrink-0" />
                    </button>
                  ) : run.branch ? (
                    <span className="min-w-0 truncate font-mono text-caption text-muted-foreground">
                      {run.branch}
                    </span>
                  ) : null}
                  {run.trigger_type === "webhook" && (
                    <span className="shrink-0 text-caption text-subtle-foreground">Webhook</span>
                  )}
                </span>
                <StatusIndicator
                  status={status.kind}
                  label={status.word}
                  showLabel
                  size="sm"
                  className="shrink-0"
                />
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

// ── Create / edit form ──

function AutomationForm({
  draft,
  setDraft,
  hosts,
  projects,
  busy,
  creating,
  onSave,
  onCancel,
}: {
  draft: FormDraft;
  setDraft: React.Dispatch<React.SetStateAction<FormDraft | null>>;
  hosts: HostView[];
  projects: ProjectOption[];
  busy: boolean;
  creating: boolean;
  onSave: () => void;
  onCancel: () => void;
}) {
  const mobile = useMobileLayout();
  const patch = (next: Partial<FormDraft>) =>
    setDraft((prev) => (prev ? { ...prev, ...next } : prev));
  const patchBuilder = (next: Partial<BuilderState>) =>
    setDraft((prev) =>
      prev ? { ...prev, builder: { ...prev.builder, ...next } } : prev,
    );

  const canSave =
    draft.name.trim() !== "" &&
    draft.prompt.trim() !== "" &&
    draft.projectPath.trim() !== "";

  const webhook = draft.trigger === "webhook";
  const local = webhook || draft.hostId === null;
  const agentHealth = useProbedProviderHealth(AUTOMATION_PROVIDERS, local);
  const preferredAgent =
    local && !draft.agentPicked ? preferredAutomationAgent(agentHealth) : null;
  useEffect(() => {
    if (!preferredAgent) return;
    setDraft((prev) =>
      prev && !prev.agentPicked
        ? { ...prev, agent: preferredAgent }
        : prev,
    );
  }, [preferredAgent, setDraft]);
  const agentLabel =
    AUTOMATION_AGENTS.find((a) => a.value === draft.agent)?.label ??
    draft.agent;
  const agentWarning = local && agentBlocked(agentHealth, draft.agent);
  const title = creating ? "New automation" : "Edit automation";

  return (
    <form
      aria-label={title}
      className="flex w-full max-w-[660px] flex-col gap-6"
      onSubmit={(event) => {
        event.preventDefault();
        if (!busy && canSave) onSave();
      }}
    >
      <h2 className="text-title font-semibold text-foreground">{title}</h2>

      <div className="flex flex-col gap-4">
        <Field
          label="Starts"
          hint={
            creating
              ? undefined
              : "The trigger is fixed once an automation exists."
          }
        >
          <div
            role="radiogroup"
            aria-label="What starts a run"
            className="flex min-h-8 flex-wrap items-center gap-0.5"
          >
            {(
              [
                ["schedule", "On a schedule"],
                ["webhook", "On a webhook"],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={draft.trigger === value}
                disabled={!creating}
                onClick={() => patch({ trigger: value })}
                className={cn(toggleVariants({ size: "sm" }), "disabled:cursor-not-allowed")}
              >
                {label}
              </button>
            ))}
          </div>
        </Field>

        <Field label="Name" htmlFor="automation-name">
          <Input
            id="automation-name"
            value={draft.name}
            onChange={(e) => patch({ name: e.target.value })}
            placeholder="Daily issue triage"
            autoFocus={!mobile}
          />
        </Field>

        <Field
          label="Prompt"
          htmlFor="automation-prompt-input"
          hint={
            webhook
              ? `What the agent does on every request. Read the request with ${WEBHOOK_PLACEHOLDERS.join(", ")}.`
              : "What the agent does on every run."
          }
        >
          <Textarea
            id="automation-prompt-input"
            value={draft.prompt}
            onChange={(e) => patch({ prompt: e.target.value })}
            placeholder={
              webhook
                ? "Triage issue #{{body.issue.number}}: {{body.issue.title}}"
                : "Review newly opened issues and add labels…"
            }
            className="min-h-24"
          />
        </Field>

        <ProjectField draft={draft} patch={patch} projects={projects} />

        <Field
          label="Runs on"
          htmlFor="automation-host"
          hint={webhook ? "Webhooks arrive at this machine, so they run here." : undefined}
        >
          <Select
            disabled={webhook}
            value={webhook || draft.hostId === null ? "local" : String(draft.hostId)}
            onValueChange={(v) =>
              patch({ hostId: v === "local" ? null : Number(v) })
            }
          >
            <SelectTrigger id="automation-host" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="local">This machine</SelectItem>
              {hosts.map((host) => (
                <SelectItem key={host.id} value={String(host.id)}>
                  {host.name}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <RepoAccessRow
            hostId={webhook ? null : draft.hostId}
            projectPath={draft.projectPath || null}
            projectRemote={null}
          />
        </Field>

        <Field label="Agent" htmlFor="automation-agent">
          <Select
            value={draft.agent}
            onValueChange={(v) => {
              // Radix reports "" when its hidden native select resets.
              if (v) patch({ agent: v, agentPicked: true });
            }}
          >
            <SelectTrigger id="automation-agent" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {AUTOMATION_AGENTS.map((agent) => (
                <SelectItem key={agent.value} value={agent.value}>
                  <span aria-hidden className="flex">
                    <ProviderLogo provider={agent.value} className="size-3.5" />
                  </span>
                  {agent.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
          <AgentReadinessRow
            agent={draft.agent}
            local={local}
            health={agentHealth}
          />
        </Field>

        {!webhook && (
          <ScheduleField draft={draft} patch={patch} patchBuilder={patchBuilder} />
        )}

        {!webhook && (
          <Field label="Timezone" htmlFor="automation-timezone">
            <Input
              id="automation-timezone"
              value={draft.timezone}
              onChange={(e) => patch({ timezone: e.target.value })}
              className="font-mono md:text-label"
            />
          </Field>
        )}
        <Field label="Keep last N runs" htmlFor="automation-retention" inlineHint="Older run worktrees are pruned.">
          <Input
            id="automation-retention"
            type="number"
            min={1}
            max={1000}
            value={draft.retentionLimit}
            onChange={(e) =>
              patch({ retentionLimit: Number(e.target.value) || 10 })
            }
            className="w-24 tabular-nums"
          />
        </Field>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2">
        {!canSave ? (
          <span className="mr-auto text-label text-subtle-foreground">
            Name, prompt and project are required.
          </span>
        ) : agentWarning ? (
          <span
            data-testid="automation-agent-save-warning"
            className="mr-auto flex items-center gap-1.5 text-label font-medium text-needs-you"
          >
            <StatusSymbol status="needs-you" size="sm" labelled={false} />
            {agentLabel} isn't ready here, so runs will fail until it is.
          </span>
        ) : null}
        <Button type="button" variant="secondary" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy || !canSave}>
          {busy && <Spinner className="size-3.5" aria-hidden />}
          {creating ? "Create" : "Save"}
        </Button>
      </div>
    </form>
  );
}

function ScheduleField({
  draft,
  patch,
  patchBuilder,
}: {
  draft: FormDraft;
  patch: (next: Partial<FormDraft>) => void;
  patchBuilder: (next: Partial<BuilderState>) => void;
}) {
  const composed = draft.rawMode
    ? draft.rawSchedule
    : composeSchedule({ ...draft.builder, timezone: draft.timezone });

  return (
    <Field
      label="Schedule"
      hint={
        draft.rawMode
          ? "Raw RFC 5545 — a DTSTART line and one RRULE line."
          : undefined
      }
    >
      {draft.rawMode ? (
        <Textarea
          aria-label="Raw schedule"
          value={draft.rawSchedule}
          onChange={(e) => patch({ rawSchedule: e.target.value })}
          className="min-h-20 font-mono md:text-label"
          placeholder={"DTSTART:20260101T090000Z\nRRULE:FREQ=DAILY"}
        />
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <Select
            value={draft.builder.frequency}
            onValueChange={(v) => patchBuilder({ frequency: v as Frequency })}
          >
            <SelectTrigger aria-label="Frequency" className="w-32">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="HOURLY">Hourly</SelectItem>
              <SelectItem value="DAILY">Daily</SelectItem>
              <SelectItem value="WEEKLY">Weekly</SelectItem>
            </SelectContent>
          </Select>

          {draft.builder.frequency === "WEEKLY" && (
            <Select
              value={draft.builder.weekday}
              onValueChange={(v) => patchBuilder({ weekday: v })}
            >
              <SelectTrigger aria-label="Day of the week" className="w-36">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {WEEKDAYS.map((day) => (
                  <SelectItem key={day.value} value={day.value}>
                    {day.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}

          <Input
            type="time"
            aria-label="Time of day"
            value={`${pad2(
              draft.builder.frequency === "HOURLY" ? 0 : draft.builder.hour,
            )}:${pad2(draft.builder.minute)}`}
            onChange={(e) => {
              const [h, m] = e.target.value.split(":");
              patchBuilder({ hour: Number(h) || 0, minute: Number(m) || 0 });
            }}
            className="w-32 tabular-nums"
          />
          {draft.builder.frequency === "HOURLY" && (
            <span className="text-label text-subtle-foreground">
              past each hour
            </span>
          )}
        </div>
      )}

      <div className="flex items-center gap-3 text-label leading-4.5 text-subtle-foreground">
        <span className="min-w-0 flex-1 truncate">
          Runs {describeSchedule(composed).toLowerCase()}
        </span>
        <button
          type="button"
          className="shrink-0 font-medium text-muted-foreground transition-colors duration-100 hover:text-foreground"
          onClick={() => {
            if (draft.rawMode) {
              patch({ rawMode: false });
            } else {
              patch({ rawMode: true, rawSchedule: composed });
            }
          }}
        >
          {draft.rawMode ? "Use builder" : "Edit raw"}
        </button>
      </div>
    </Field>
  );
}

/** The project picker — choose one of the projects currently open in
 *  the sidebar, or fall back to a manual path. Solves the "why am I
 *  typing a path?" confusion: you pick a project, the automation
 *  handles the worktree. */
function ProjectField({
  draft,
  patch,
  projects,
}: {
  draft: FormDraft;
  patch: (next: Partial<FormDraft>) => void;
  projects: ProjectOption[];
}) {
  const known = projects.some((p) => p.path === draft.projectPath);
  // Custom mode: the user explicitly chose "Other path…", or we are
  // editing an automation whose project is not currently open.
  const custom = draft.projectCustom || (draft.projectPath !== "" && !known);
  const selectValue = custom ? "__custom__" : known ? draft.projectPath : "";

  return (
    <Field
      label="Project"
      htmlFor="automation-project"
      hint="The repository the agent works in. Each run gets a fresh worktree of it automatically — you don't set one up yourself."
    >
      <Select
        value={selectValue || undefined}
        onValueChange={(value) => {
          if (value === "__custom__") {
            patch({ projectCustom: true });
          } else {
            patch({ projectCustom: false, projectPath: value });
          }
        }}
      >
        <SelectTrigger id="automation-project" className="w-full">
          <SelectValue placeholder="Choose a project…" />
        </SelectTrigger>
        {/* `popper` + a capped height keeps the menu anchored under
            the trigger and scrollable when many projects are open,
            instead of stretching into a full-height strip. */}
        <SelectContent position="popper" className="max-h-72">
          {projects.map((project) => (
            <SelectItem key={project.path} value={project.path}>
              {project.name}
            </SelectItem>
          ))}
          <SelectItem value="__custom__">Other path…</SelectItem>
        </SelectContent>
      </Select>
      {custom && (
        <Input
          aria-label="Project path"
          value={draft.projectPath}
          onChange={(e) => patch({ projectPath: e.target.value })}
          placeholder="/home/you/code/my-repo"
          className="font-mono md:text-label"
        />
      )}
    </Field>
  );
}

/** Live "can this host reach the repo" status. Renders nothing for
 *  "This machine" (the project is local — no access question). For a
 *  remote host it probes on mount and offers a "Check again" link, so
 *  the user fixes credentials and re-verifies without waiting for a
 *  scheduled run. Never blocks — purely informational. */
function RepoAccessRow({
  hostId,
  projectPath,
  projectRemote,
}: {
  hostId: number | null;
  projectPath: string | null;
  projectRemote: string | null;
}) {
  const [checking, setChecking] = useState(false);
  const [result, setResult] = useState<RepoAccessResult | null>(null);

  const check = useCallback(() => {
    setChecking(true);
    setResult(null);
    automationsCheckRepoAccess(hostId, projectPath, projectRemote)
      .then(setResult)
      .catch((err) =>
        setResult({
          ok: false,
          message: typeof err === "string" ? err : String(err),
        }),
      )
      .finally(() => setChecking(false));
  }, [hostId, projectPath, projectRemote]);

  useEffect(() => {
    check();
  }, [check]);

  // "This machine" uses the local project — no repo-access question.
  if (hostId === null) return null;

  return (
    <div className="flex items-start gap-2 text-label leading-4.5">
      {checking ? (
        <>
          <Spinner className="mt-0.5 size-3 shrink-0 text-subtle-foreground" />
          <span className="text-subtle-foreground">
            Checking repository access…
          </span>
        </>
      ) : result ? (
        <>
          <StatusSymbol
            status={result.ok ? "done" : "needs-you"}
            size="sm"
            labelled={false}
            className="mt-0.75"
          />
          <span
            className={cn(
              "min-w-0",
              result.ok ? "text-subtle-foreground" : "font-medium text-needs-you",
            )}
          >
            {result.message}
          </span>
          <button
            type="button"
            onClick={check}
            className="ml-auto shrink-0 font-medium text-muted-foreground transition-colors duration-100 hover:text-foreground"
          >
            Check again
          </button>
        </>
      ) : null}
    </div>
  );
}

/** A form row: the label in a fixed column, the control and its hint
 *  beside it. Stacks on a narrow window. */
function Field({
  label,
  htmlFor,
  hint,
  inlineHint,
  children,
}: {
  label: string;
  htmlFor?: string;
  hint?: string;
  /** A short hint that sits beside a narrow control instead of under it. */
  inlineHint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-1.5 sm:flex-row sm:items-start sm:gap-4">
      <Label
        htmlFor={htmlFor}
        className="text-body-sm font-normal text-muted-foreground sm:w-33 sm:shrink-0 sm:leading-8"
      >
        {label}
      </Label>
      <div
        className={cn(
          "flex min-w-0 flex-1 gap-1.5",
          inlineHint ? "flex-wrap items-center gap-x-3" : "flex-col",
        )}
      >
        {children}
        {(hint || inlineHint) && (
          <p className="text-label leading-4.5 text-subtle-foreground">
            {hint ?? inlineHint}
          </p>
        )}
      </div>
    </div>
  );
}
