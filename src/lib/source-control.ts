/**
 * Per-provider presentation: the words, sigils, icons and CLI names the
 * UI needs to talk about a checkout's hosting product.
 *
 * The backend classifies a checkout and puts the answer on the workspace
 * snapshot as `provider_kind` (see `src-tauri/src/git_provider/detect.rs`).
 * This module is the single place that turns that string into copy, so a
 * third product only needs a row added here rather than a sweep through
 * every component that says "PR".
 *
 * Two rules keep the sweep safe:
 *
 * - **Absent means GitHub.** Snapshots written before detection existed,
 *   and hosts detection cannot classify, have no `provider_kind`. Those
 *   used to render GitHub wording and must keep rendering it, so
 *   `resolveProvider(undefined)` is the GitHub row. Every existing GitHub
 *   surface therefore resolves to exactly the string it had before.
 * - **Unknown is neutral, not wrong.** A positively-detected product
 *   Codemux has no adapter for gets generic wording ("change request")
 *   instead of borrowed GitHub nouns.
 */

import {
  GitBranch,
  Github,
  Gitlab,
  type LucideIcon,
} from "lucide-react";

export type ProviderKind =
  | "github"
  | "gitlab"
  | "bitbucket"
  | "azure_devops"
  | "unknown";

export interface ProviderPresentation {
  kind: ProviderKind;
  name: string;
  shortNoun: string;
  noun: string;
  nounTitle: string;
  nounTitleCase: string;
  nounPlural: string;
  sigil: string;
  cli: string | null;
  cliLabel: string | null;
  loginCommand: string | null;
  installUrl: string | null;
  canonicalHosts: readonly string[];
  Icon: LucideIcon;
  supported: boolean;
}

const GITHUB: ProviderPresentation = {
  kind: "github",
  name: "GitHub",
  shortNoun: "PR",
  noun: "pull request",
  nounTitle: "Pull request",
  nounTitleCase: "Pull Request",
  nounPlural: "pull requests",
  sigil: "#",
  cli: "gh",
  cliLabel: "GitHub CLI (gh)",
  loginCommand: "gh auth login",
  installUrl: "cli.github.com",
  canonicalHosts: ["github.com"],
  Icon: Github,
  supported: true,
};

const GITLAB: ProviderPresentation = {
  kind: "gitlab",
  name: "GitLab",
  shortNoun: "MR",
  noun: "merge request",
  nounTitle: "Merge request",
  nounTitleCase: "Merge Request",
  nounPlural: "merge requests",
  sigil: "!",
  cli: "glab",
  cliLabel: "GitLab CLI (glab)",
  loginCommand: "glab auth login",
  installUrl: "gitlab.com/gitlab-org/cli",
  canonicalHosts: ["gitlab.com"],
  Icon: Gitlab,
  supported: true,
};

function unimplemented(
  kind: ProviderKind,
  name: string,
  canonicalHosts: readonly string[] = [],
): ProviderPresentation {
  return {
    kind,
    name,
    shortNoun: "CR",
    noun: "change request",
    nounTitle: "Change request",
    nounTitleCase: "Change Request",
    nounPlural: "change requests",
    sigil: "#",
    cli: null,
    cliLabel: null,
    loginCommand: null,
    installUrl: null,
    canonicalHosts,
    Icon: GitBranch,
    supported: false,
  };
}

const BITBUCKET = unimplemented("bitbucket", "Bitbucket", ["bitbucket.org"]);
const AZURE_DEVOPS = unimplemented("azure_devops", "Azure DevOps", [
  "dev.azure.com",
]);

const UNKNOWN: ProviderPresentation = {
  ...unimplemented("unknown", "Unknown provider"),
  kind: "unknown",
};

const BY_KIND: Record<ProviderKind, ProviderPresentation> = {
  github: GITHUB,
  gitlab: GITLAB,
  bitbucket: BITBUCKET,
  azure_devops: AZURE_DEVOPS,
  unknown: UNKNOWN,
};

export const ALL_PROVIDER_KINDS: ProviderKind[] = [
  "github",
  "gitlab",
  "bitbucket",
  "azure_devops",
];

export const CUSTOM_HOST_KINDS: ProviderKind[] = ["github", "gitlab"];

export const GITHUB_HOSTS = GITHUB.canonicalHosts;
export const GITLAB_HOSTS = GITLAB.canonicalHosts;

export function resolveProvider(
  kind: string | null | undefined,
): ProviderPresentation {
  if (kind == null) return GITHUB;
  const normalized = kind.trim().toLowerCase();
  if (normalized === "") return GITHUB;
  return BY_KIND[normalized as ProviderKind] ?? UNKNOWN;
}

export function providerForWorkspace(
  workspace: { provider_kind?: string | null } | null | undefined,
): ProviderPresentation {
  return resolveProvider(workspace?.provider_kind);
}

export function providerRef(
  provider: ProviderPresentation,
  number: number | null | undefined,
): string {
  return number == null ? "" : `${provider.sigil}${number}`;
}

export function providerRefLabel(
  provider: ProviderPresentation,
  number: number | null | undefined,
): string {
  return number == null
    ? provider.nounTitle
    : `${provider.shortNoun} ${providerRef(provider, number)}`;
}

export function changeRequestListUrl(
  provider: ProviderPresentation,
  url: string | null | undefined,
): string | null {
  if (!url) return null;
  switch (provider.kind) {
    case "gitlab":
      return url.replace(/\/-\/merge_requests\/\d+$/, "/-/merge_requests");
    case "github":
      return url.replace(/\/pull\/\d+$/, "/pulls");
    default:
      return url;
  }
}

export function unsupportedRepoMessage(
  provider: ProviderPresentation,
): string {
  if (provider.supported) return `Not a ${provider.name} repository`;
  if (provider.kind === "unknown") {
    return "No supported source control host for this repository";
  }
  return `Codemux has no ${provider.name} integration yet.`;
}

export function providerHostLabel(
  provider: ProviderPresentation,
  host: string | null | undefined,
): string {
  if (!host) return provider.name;
  const bare = host.trim().toLowerCase();
  if (bare === "" || provider.canonicalHosts.includes(bare)) {
    return provider.name;
  }
  return `${provider.name} · ${bare}`;
}

export function repoSlugFromUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const path = new URL(url).pathname.replace(/^\/+/, "");
    const stopped = path.split(
      /\/(?:-|pull|pulls|merge_requests|pull-requests|pullrequest)\//,
    )[0];
    const parts = stopped.split("/").filter(Boolean);
    if (parts.length < 2) return null;
    return parts.slice(-2).join("/");
  } catch {
    return null;
  }
}
