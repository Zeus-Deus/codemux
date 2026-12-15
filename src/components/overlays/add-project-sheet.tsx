import {
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { FolderOpen, X } from "lucide-react";
import { isMobileLayout, useMobileLayout } from "@/hooks/use-mobile-layout";
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
  DIALOG_CRISP_POSITION,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { MenuKeycap } from "@/components/ui/menu-chrome";
import { Spinner } from "@/components/ui/spinner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { CloneProgressRow } from "@/components/overlays/clone-progress-row";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import {
  RecentProjectList,
  useRecentProjects,
} from "@/components/layout/recent-projects";
import { describeError } from "@/lib/describe-error";
import {
  cloneProjectFlow,
  createProjectFlow,
  openDroppedFolder,
  openProjectFlow,
  pointHomeDraftAt,
} from "@/hooks/use-project-actions";
import { useCloneProgress } from "@/hooks/use-clone-progress";
import { useFolderDrop } from "@/hooks/use-folder-drop";
import {
  cloneFolderName,
  defaultProjectsLocation,
  joinPath,
  normalizeCloneUrl,
  projectNameError,
} from "@/lib/add-project";
import { pickFolder } from "@/lib/file-dialog";
import { shortenPath } from "@/lib/shorten-path";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { useHomeDir } from "@/stores/app-store";
import { useFeatureFlags } from "@/stores/feature-flags";
import {
  selectProjectsLocation,
  useUIStore,
  type AddProjectTab,
} from "@/stores/ui-store";

const TABS: { value: AddProjectTab; label: string }[] = [
  { value: "open", label: "Open" },
  { value: "clone", label: "Clone" },
  { value: "new", label: "New" },
];

/** A field's visible label. */
const FIELD_LABEL_CLASS = "text-label text-muted-foreground";

function closeSheet(): void {
  useUIStore.getState().setAddProjectSheet(null);
}

/** A project is open: aim the draft on screen at it and get out of the way. */
function finish(projectPath: string): void {
  // The phone handles its visible draft in the shared project action,
  // including when a folder was picked directly from the command palette.
  if (!isMobileLayout()) pointHomeDraftAt(projectPath);
  closeSheet();
}

/** False once the tab unmounts. Closing the sheet mid-clone leaves the clone
 *  running; when it settles, only a still-mounted tab may close the sheet or
 *  show the error inline — otherwise a failure becomes a toast. */
function useMountedRef() {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

/**
 * The one place projects get added: open a folder, clone a repository, or
 * start a new one. Every entry point (landing tiles, the sidebar project
 * menu, the project picker, the mobile menu, the command palette) opens it
 * on the matching tab via `useUIStore.addProjectSheet`.
 */
export function AddProjectSheet() {
  const mobile = useMobileLayout();
  const { confirm, dialog } = useConfirm();
  const content = useRef<HTMLDivElement>(null);
  const tab = useUIStore((s) => s.addProjectSheet);
  const setTab = useUIStore((s) => s.setAddProjectSheet);
  // A clone or create in flight pins the sheet to its tab, so switching
  // can't unmount the progress it is showing.
  const [busy, setBusy] = useState(false);
  // The last open tab keeps rendering while the sheet fades out, so the
  // closing dialog doesn't collapse to an empty frame.
  const [shownTab, setShownTab] = useState<AddProjectTab>(tab ?? "open");
  if (tab && tab !== shownTab) setShownTab(tab);

  const close = async () => {
    if (mobile && !busy && content.current?.querySelector("[data-mobile-unsaved]") && !(await confirm({
      title: "Discard project details?",
      description: "The information you entered in this form will be lost.",
      confirmLabel: "Discard",
      cancelLabel: "Keep editing",
      destructive: true,
    }))) return;
    setTab(null);
    setBusy(false);
  };

  return (
    <Dialog
      open={tab !== null}
      onOpenChange={(open) => { if (!open) void close(); }}
    >
      <DialogContent
        ref={content}
        showCloseButton={false}
        onOpenAutoFocus={(event) => {
          if (!mobile) return;
          event.preventDefault();
          content.current?.focus({ preventScroll: true });
        }}
        data-mobile-add-project
        className={cn(DIALOG_CRISP_POSITION, "gap-0 px-4 pt-3 pb-4 sm:max-w-[540px]")}
      >
        <DialogDescription className="sr-only">
          Open a folder, clone a repository, or create a new project.
        </DialogDescription>
        <Tabs
          value={shownTab}
          onValueChange={(value) => setTab(value as AddProjectTab)}
        >
          <div data-add-project-heading className="flex min-h-7 items-center gap-2">
            <DialogTitle className="flex-1 text-body font-semibold">Add project</DialogTitle>
            {mobile && (
              <DialogClose aria-label="Close" className="flex items-center justify-center">
                <X aria-hidden />
              </DialogClose>
            )}
            <TabsList aria-label="Add project">
              {TABS.map(({ value, label }) => (
                <TabsTrigger
                  key={value}
                  value={value}
                  disabled={busy && value !== shownTab}
                >
                  {label}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>
          <TabsContent value="open" className="mt-4">
            <OpenTab />
          </TabsContent>
          {/* Switching tabs should preserve both phone forms until
              the sheet is closed. Keep the recent-project query lazy. */}
          <TabsContent value="clone" forceMount={mobile || undefined} className="mt-4 data-[state=inactive]:hidden">
            <CloneTab onBusyChange={setBusy} />
          </TabsContent>
          <TabsContent value="new" forceMount={mobile || undefined} className="mt-4 data-[state=inactive]:hidden">
            <NewTab onBusyChange={setBusy} />
          </TabsContent>
        </Tabs>
      </DialogContent>
      {dialog}
    </Dialog>
  );
}

function OpenTab() {
  const mobile = useMobileLayout();
  const recentProjects = useRecentProjects(true);
  const dragging = useFolderDrop((path) => {
    void openDroppedFolder(path).then((opened) => opened && finish(path));
  });

  const choose = async () => {
    try {
      const result = await openProjectFlow();
      if (result.success && result.path) finish(result.path);
    } catch (err) {
      toast.error(`Couldn't open the project: ${describeError(err)}`);
    }
  };

  return (
    <div className="flex flex-col gap-3">
      <div
        data-drop-target={dragging || undefined}
        className={cn(
          "-mx-2.5 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-md p-2.5 transition-colors duration-150",
          dragging && "bg-sel",
        )}
      >
        <Button variant="outline" onClick={() => void choose()} autoFocus={!mobile}>
          <FolderOpen />
          Choose folder…
          <MenuKeycap actionId="openProject" className="ml-1" />
        </Button>
        {/* A remote client's browser has no local folders to drop. */}
        {!mobile && !isRemoteClient() && (
          <p
            className={cn(
              "text-label",
              dragging ? "font-medium text-foreground" : "text-subtle-foreground",
            )}
          >
            {dragging ? "Drop the folder to open it" : "or drop a folder anywhere in the window"}
          </p>
        )}
      </div>
      <RecentProjectList projects={recentProjects} onOpened={finish} />
    </div>
  );
}

/** The parent folder new projects go into: the remembered choice, or
 *  `~/Projects`. */
function useProjectsLocation() {
  const homeDir = useHomeDir();
  const picked = useUIStore(selectProjectsLocation);
  const location = picked ?? defaultProjectsLocation(homeDir);
  const change = async () => {
    const folder = await pickFolder("Projects location");
    if (folder) useUIStore.getState().setProjectsLocation(folder);
  };
  return { location, homeDir, change };
}

/** "→ ~/Projects/name" — the full destination, always visible, with the
 *  way to move it while nothing is in flight. */
function DestinationPreview({
  name,
  disabled,
}: {
  name: string;
  disabled: boolean;
}) {
  const { location, homeDir, change } = useProjectsLocation();
  const base = shortenPath(location, homeDir);
  return (
    <div className="flex min-h-6 min-w-0 flex-wrap items-center gap-x-2.5 text-caption text-subtle-foreground">
      <span className="min-w-0 break-all font-mono">
        <span aria-hidden>→ </span>
        <span data-testid="destination-path">
          {joinPath(base, "")}
          <span className="text-foreground">{name}</span>
        </span>
      </span>
      {!disabled && (
        <button
          type="button"
          onClick={() => void change()}
          className="shrink-0 text-label font-medium text-foreground underline decoration-line-strong underline-offset-3 transition-colors duration-100 hover:decoration-foreground"
        >
          Change
        </button>
      )}
    </div>
  );
}

/** One reserved line under a form, so the first error doesn't push the
 *  footer down. */
function FormError({ error }: { error: string | null }) {
  return (
    <p role="alert" className="min-h-[1lh] text-label text-bad">
      {error}
    </p>
  );
}

function CloneTab({ onBusyChange }: { onBusyChange: (busy: boolean) => void }) {
  const mobile = useMobileLayout();
  const urlId = useId();
  const nameId = useId();
  const { location } = useProjectsLocation();
  const mounted = useMountedRef();
  const [url, setUrl] = useState("");
  // Null until the user edits the name; until then it follows the URL.
  const [nameOverride, setNameOverride] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The exact path handed to `git clone`, so the progress subscription
  // filters to this clone. Empty = no clone running.
  const [cloneTarget, setCloneTarget] = useState("");
  const cloning = cloneTarget !== "";
  const progress = useCloneProgress(cloning, cloneTarget);
  const name = nameOverride ?? cloneFolderName(url);

  const clone = async () => {
    if (cloning) return;
    const repoUrl = normalizeCloneUrl(url);
    if (!repoUrl) {
      setError("Enter a git URL, or owner/repo for GitHub.");
      return;
    }
    const nameError = projectNameError(name);
    if (nameError) {
      setError(nameError);
      return;
    }
    const target = joinPath(location, name);
    setError(null);
    setCloneTarget(target);
    onBusyChange(true);
    try {
      const stillOpen = () => mounted.current && useUIStore.getState().addProjectSheet === "clone";
      const { path } = await (mobile
        ? cloneProjectFlow(repoUrl, target, stillOpen)
        : cloneProjectFlow(repoUrl, target));
      if (mounted.current) finish(path);
    } catch (err) {
      if (mounted.current) setError(describeError(err));
      else toast.error(`Couldn't clone ${name}: ${describeError(err)}`);
    } finally {
      setCloneTarget("");
      if (mounted.current) onBusyChange(false);
    }
  };

  if (cloning) {
    return (
      <div className="flex flex-col gap-4">
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="truncate text-body font-semibold text-foreground">{name}</div>
          <DestinationPreview name={name} disabled />
        </div>
        <CloneProgressRow progress={progress} />
        {mobile && <p className="text-muted-foreground">You can close this sheet. Cloning will continue on your desktop.</p>}
      </div>
    );
  }

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        void clone();
      }}
    >
      <div className="flex flex-col gap-1.5">
        <label htmlFor={urlId} className={FIELD_LABEL_CLASS}>Repository</label>
        <Input
          id={urlId}
          data-mobile-unsaved={mobile && Boolean(url || nameOverride) || undefined}
          inputMode={mobile ? "url" : undefined}
          enterKeyHint={mobile ? "next" : undefined}
          onKeyDown={(event) => {
            if (mobile && event.key === "Enter" && !event.nativeEvent.isComposing) {
              event.preventDefault();
              document.getElementById(nameId)?.focus();
            }
          }}
          value={url}
          onChange={(e) => {
            setUrl(e.target.value);
            setError(null);
          }}
          placeholder="https://, git@, or owner/repo"
          autoFocus={!mobile}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          autoComplete="off"
        />
      </div>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={nameId} className={FIELD_LABEL_CLASS}>Folder name</label>
        <Input
          id={nameId}
          value={name}
          onChange={(e) => {
            setNameOverride(e.target.value);
            setError(null);
          }}
          placeholder="repo-name"
          enterKeyHint={mobile ? "go" : undefined}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          autoComplete="off"
        />
        <DestinationPreview name={name} disabled={false} />
      </div>
      <div className="flex items-center gap-2.5">
        <div className="min-w-0 flex-1">
          <FormError error={error} />
        </div>
        <Kbd>Enter</Kbd>
        <Button type="submit" disabled={!url.trim()}>
          Clone
        </Button>
      </div>
    </form>
  );
}

type StartWith = "empty" | "agent";

function NewTab({ onBusyChange }: { onBusyChange: (busy: boolean) => void }) {
  const mobile = useMobileLayout();
  const nameId = useId();
  const { location } = useProjectsLocation();
  const mounted = useMountedRef();
  // Agent scaffolding lands in a chat draft, which only the agent-chat
  // interface shows.
  const agentChat = useFeatureFlags(
    (s) => s.enableAgentChat && s.enableLazyWorkspaceCreation,
  );
  const [name, setName] = useState("");
  const [startWith, setStartWith] = useState<StartWith>("empty");
  const [description, setDescription] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const descriptionRef = useRef<HTMLTextAreaElement>(null);
  const withAgent = agentChat && startWith === "agent";

  // Picking the agent card means typing next; put the caret there.
  useEffect(() => {
    if (startWith === "agent") descriptionRef.current?.focus();
  }, [startWith]);

  const create = async () => {
    if (creating) return;
    const nameError = projectNameError(name);
    if (nameError) {
      setError(nameError);
      return;
    }
    if (withAgent && !description.trim()) {
      setError("Describe what the agent should build.");
      return;
    }
    setError(null);
    setCreating(true);
    onBusyChange(true);
    try {
      const { path } = await createProjectFlow(
        location,
        name,
        withAgent ? description.trim() : undefined,
      );
      // The agent flow already put its own draft on screen.
      if (!mounted.current) return;
      if (withAgent) closeSheet();
      else finish(path);
    } catch (err) {
      if (mounted.current) setError(describeError(err));
      else toast.error(`Couldn't create ${name}: ${describeError(err)}`);
    } finally {
      setCreating(false);
      if (mounted.current) onBusyChange(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      void create();
    }
  };

  return (
    <div
      className="flex flex-col gap-4"
      data-mobile-unsaved={mobile && Boolean(name || description) || undefined}
      onKeyDown={onKeyDown}
    >
      <div className="flex flex-col gap-1.5">
        <label htmlFor={nameId} className={FIELD_LABEL_CLASS}>Name</label>
        <Input
          id={nameId}
          value={name}
          onChange={(e) => {
            setName(e.target.value);
            setError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.ctrlKey && !e.metaKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              if (mobile) e.currentTarget.blur();
              else void create();
            }
          }}
          enterKeyHint={mobile ? "done" : undefined}
          placeholder="my-project"
          disabled={creating}
          autoFocus={!mobile}
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          autoComplete="off"
        />
        <DestinationPreview name={name} disabled={creating} />
      </div>
      {agentChat && (
        <div className="flex flex-col gap-1.5">
          <span id={`${nameId}-start`} className={FIELD_LABEL_CLASS}>Start with</span>
          <div
            role="radiogroup"
            aria-labelledby={`${nameId}-start`}
            className="flex flex-col gap-1.5"
          >
            <StartCard
              selected={startWith === "empty"}
              onSelect={() => setStartWith("empty")}
              disabled={creating}
              label="Empty repository"
              hint={
                <>
                  <span className="font-mono text-caption">git init</span> with a first commit
                </>
              }
            />
            <StartCard
              selected={startWith === "agent"}
              onSelect={() => setStartWith("agent")}
              disabled={creating}
              label="Describe it, and an agent builds it"
            >
              <Textarea
                ref={descriptionRef}
                value={description}
                onChange={(e) => {
                  setDescription(e.target.value);
                  setError(null);
                }}
                onFocus={() => setStartWith("agent")}
                aria-label="What should the agent build?"
                placeholder="A tiny habit tracker with a weekly streak view"
                disabled={creating}
                className="mt-2 max-h-40 min-h-14 resize-none text-body-sm"
              />
            </StartCard>
          </div>
        </div>
      )}
      <div className="flex items-center gap-2.5">
        <div className="min-w-0 flex-1">
          <FormError error={error} />
        </div>
        {!creating && <Kbd>Ctrl+Enter</Kbd>}
        <Button onClick={() => void create()} disabled={creating}>
          {creating && <Spinner className="size-3" aria-hidden />}
          {creating ? "Creating…" : "Create"}
        </Button>
      </div>
    </div>
  );
}

/** A radio card. The whole card selects; extra content (the agent prompt)
 *  sits inside it. The chosen card takes the soft selection fill, the other
 *  keeps a quiet ring so it still reads as a choice. */
function StartCard({
  selected,
  onSelect,
  disabled,
  label,
  hint,
  children,
}: {
  selected: boolean;
  onSelect: () => void;
  disabled: boolean;
  label: string;
  hint?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div
      className={cn(
        "rounded-md border px-3 py-2.5 transition-colors duration-150",
        selected ? "border-transparent bg-sel" : "border-line-strong hover:bg-sel",
      )}
      onClick={() => !disabled && onSelect()}
    >
      <button
        type="button"
        role="radio"
        aria-checked={selected}
        disabled={disabled}
        onClick={onSelect}
        className="flex w-full items-center gap-3 text-left text-body font-semibold text-foreground outline-none focus-visible:underline"
      >
        <span
          aria-hidden
          className={cn(
            "size-3.5 shrink-0 rounded-full border",
            selected ? "border-4 border-foreground" : "border-subtle-foreground",
          )}
        />
        {label}
      </button>
      {hint && <p className="mt-0.5 pl-6.5 text-label text-subtle-foreground">{hint}</p>}
      {children}
    </div>
  );
}
