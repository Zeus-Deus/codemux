import { isRemoteClient } from "@/components/remote/is-remote-client";
import { useCallback, useEffect, useMemo, useState } from "react";

import { AlertTriangle, Check, HelpCircle, X } from "lucide-react";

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
import { listToolPermissions, removeToolPermission } from "@/tauri/commands";
import type { PermissionRule, ToolPermissionList } from "@/tauri/commands";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { eyebrowVariants } from "@/components/ui/eyebrow";
import { Spinner } from "@/components/ui/spinner";
import { SectionHeader, SettingsNotice } from "./settings-primitives";

interface Props {
  /** Active workspace's project root, or null when no project is
   *  selected (e.g. the user opened settings from the home pane).
   *  Project-scoped rules and the local-settings file are unavailable
   *  when this is null. */
  projectRoot: string | null;
}

interface Group {
  scope: PermissionRule["scope"];
  heading: string;
  filename: string;
  rules: PermissionRule[];
}

/**
 * "Permissions" settings section. Reads `~/.claude/settings.json`,
 * `<project>/.claude/settings.json`, and
 * `<project>/.claude/settings.local.json` and lists each tool-permission
 * rule grouped by scope. Removing a rule rewrites the source file in
 * place — the change applies to *new* sessions; live sessions retain
 * their cached permission map until they restart.
 */
export function PermissionsSection({ projectRoot }: Props) {
  // A project's rules, outstanding reads, and removal dialog belong to
  // the root that opened them.
  return <PermissionRules key={projectRoot ?? undefined} projectRoot={projectRoot} />;
}

function PermissionRules({ projectRoot }: Props) {
  const [list, setList] = useState<ToolPermissionList | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<PermissionRule | null>(
    null,
  );
  const [removing, setRemoving] = useState(false);

  const refresh = useCallback(() => {
    setError(null);
    listToolPermissions(projectRoot)
      .then(setList)
      .catch((err) => {
        setList({ rules: [], scope_errors: [] });
        setError(String(err));
      });
  }, [projectRoot]);

  useEffect(() => {
    refresh();
  }, [refresh]);

  const groups = useMemo<Group[]>(
    () => groupRules(list?.rules ?? [], projectRoot),
    [list?.rules, projectRoot],
  );

  const handleConfirmRemove = async () => {
    if (!pendingRemoval) return;
    setRemoving(true);
    try {
      await removeToolPermission(pendingRemoval, projectRoot);
      // Optimistic local update; refetch from disk to stay in sync
      // with anything Claude CLI may have written concurrently.
      const removed = pendingRemoval;
      setList((cur) =>
        cur
          ? { ...cur, rules: cur.rules.filter((rule) => !sameRule(rule, removed)) }
          : cur,
      );
      toast.success("Rule removed", {
        description: "New sessions will use the updated rules.",
      });
      setPendingRemoval(null);
      // Background refresh keeps us in sync with the file on disk.
      refresh();
    } catch (err) {
      toast.error("Failed to remove rule", { description: String(err) });
      // Close the dialog on failure too — the toast has the error
      // detail, and leaving it open with no inline error left users
      // confused (they tend to retry, hitting "rule not found" the
      // second time when the first attempt actually succeeded).
      setPendingRemoval(null);
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div>
      <SectionHeader
        title="Permissions"
        description="Tool-permission rules persist approvals so the agent doesn't keep asking for the same tools."
      />

      <p className="mb-6 flex items-start gap-2 text-label text-muted-foreground">
        <AlertTriangle
          className="mt-0.5 size-3.5 shrink-0 text-muted-foreground"
          aria-hidden
        />
        <span>
          Rules in <code className="font-mono text-foreground">~/.claude/settings.json</code>{" "}
          are also used by the Claude CLI when running outside Codemux.
        </span>
      </p>

      {error && (
        <SettingsNotice status="failed" className="mb-4 text-bad">
          Failed to load rules: {error}
        </SettingsNotice>
      )}

      {list === null ? (
        <div className="flex items-center gap-2 py-4 text-body-sm text-subtle-foreground">
          <Spinner className="size-3.5" aria-hidden />
          Loading rules…
        </div>
      ) : (
        <div className="space-y-6">
          {groups.map((group) => (
            <RuleGroup
              key={group.scope}
              group={group}
              readOnly={isRemoteClient() || !!list.read_only_scopes?.includes(group.scope)}
              error={
                list.scope_errors.find((entry) => entry.scope === group.scope)
                  ?.message
              }
              onRemove={(rule) => setPendingRemoval(rule)}
            />
          ))}
        </div>
      )}

      <AlertDialog
        open={pendingRemoval !== null}
        onOpenChange={(open) => {
          if (!open && !removing) setPendingRemoval(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove this permission rule?</AlertDialogTitle>
            <AlertDialogDescription>
              {pendingRemoval && (
                <>
                  Removing <span className="font-mono">{describeRule(pendingRemoval)}</span> from{" "}
                  <span className="font-mono">{shortPath(pendingRemoval.source_path)}</span>.
                  New sessions will use the updated rules; sessions that are
                  already running keep their current permissions until they
                  restart.
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removing}>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleConfirmRemove} disabled={removing}>
              {removing ? "Removing…" : "Remove rule"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function RuleGroup({
  group,
  readOnly,
  error,
  onRemove,
}: {
  group: Group;
  readOnly: boolean;
  error?: string;
  onRemove: (rule: PermissionRule) => void;
}) {
  return (
    <section aria-label={group.heading}>
      <header className="mb-1">
        <div className="flex flex-wrap items-baseline gap-x-2">
          <h3 className={cn(eyebrowVariants())}>
            {group.heading}
          </h3>
          <p className="font-mono text-caption text-subtle-foreground">
            {group.filename}
          </p>
        </div>
        {readOnly && group.rules.length > 0 && (
          <p className="mt-1 text-label text-muted-foreground">
            {isRemoteClient() ? "Manage these rules on the desktop." : "Edit this file directly to change its rules."}
          </p>
        )}
      </header>
      {error ? (
        <p role="status" className="text-label text-bad">
          {error}
        </p>
      ) : group.rules.length === 0 ? (
        <p className="text-label text-subtle-foreground">
          No rules in this scope.
        </p>
      ) : (
        <ul className="-mx-2">
          {group.rules.map((rule, idx) => (
            <li
              key={`${rule.scope}-${rule.behavior}-${rule.tool_name}-${rule.rule_content ?? ""}-${idx}`}
              className={cn(
                "group flex min-h-7.5 items-center gap-3 rounded-control px-2 transition-colors duration-100 hover:bg-sel",
              )}
            >
              <BehaviorIcon behavior={rule.behavior} />
              <div className="min-w-0 flex-1">
                <span className="font-mono text-label text-foreground">
                  {rule.tool_name}
                </span>
                {rule.rule_content && (
                  <span className="font-mono text-label text-muted-foreground">
                    ({rule.rule_content})
                  </span>
                )}
              </div>
              {!readOnly && (
                <Button
                  variant="destructive"
                  size="xs"
                  aria-label="Remove rule"
                  className="opacity-0 transition-opacity duration-150 group-focus-within:opacity-100 group-hover:opacity-100 focus-visible:opacity-100"
                  onClick={() => onRemove(rule)}
                >
                  Remove
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function BehaviorIcon({ behavior }: { behavior: PermissionRule["behavior"] }) {
  switch (behavior) {
    case "allow":
      return (
        <span className="flex w-16 shrink-0 items-center gap-1.5 text-label text-muted-foreground">
          <Check className="size-3 shrink-0" aria-hidden />
          Allow
        </span>
      );
    case "deny":
      return (
        <span className="flex w-16 shrink-0 items-center gap-1.5 text-label text-bad">
          <X className="size-3 shrink-0" aria-hidden />
          Deny
        </span>
      );
    case "ask":
      return (
        <span className="flex w-16 shrink-0 items-center gap-1.5 text-label text-muted-foreground">
          <HelpCircle className="size-3 shrink-0" aria-hidden />
          Ask
        </span>
      );
  }
}

function groupRules(rules: PermissionRule[], projectRoot: string | null): Group[] {
  const groups: Group[] = [
    {
      scope: "user",
      heading: "User-wide",
      filename: "~/.claude/settings.json",
      rules: [],
    },
  ];
  if (projectRoot) {
    groups.push(
      {
        scope: "local",
        heading: "This project (gitignored)",
        filename: ".claude/settings.local.json",
        rules: [],
      },
      {
        scope: "project",
        heading: "This project (shared)",
        filename: ".claude/settings.json",
        rules: [],
      },
    );
  }
  for (const rule of rules) {
    const target = groups.find((g) => g.scope === rule.scope);
    if (target) target.rules.push(rule);
  }
  return groups;
}

function sameRule(a: PermissionRule, b: PermissionRule): boolean {
  return (
    a.scope === b.scope &&
    a.behavior === b.behavior &&
    a.tool_name === b.tool_name &&
    (a.rule_content ?? null) === (b.rule_content ?? null) &&
    a.source_path === b.source_path
  );
}

function describeRule(rule: PermissionRule): string {
  if (rule.rule_content) {
    return `${rule.behavior} ${rule.tool_name}(${rule.rule_content})`;
  }
  return `${rule.behavior} ${rule.tool_name}`;
}

function shortPath(path: string): string {
  // Trim the user's home prefix so the dialog stays readable.
  const home = "/home/";
  const idx = path.indexOf(home);
  if (idx === 0) {
    const rest = path.slice(home.length);
    const slash = rest.indexOf("/");
    if (slash >= 0) return `~${rest.slice(slash)}`;
  }
  return path;
}
