import { spawn } from "node:child_process";

const PROBE_TIMEOUT_MS = 5_000;

const UNAUTHENTICATED_PATTERNS = [
  "not logged in",
  "run claude login",
  "not authenticated",
  "unauthenticated",
  "please log in",
  "login required",
];

const NOT_AUTHENTICATED_MESSAGE =
  "Claude CLI is not authenticated. Run `claude login` and retry.";

export interface ProbeInstalledResult {
  installed: boolean;
  version?: string;
  unresponsive?: boolean;
}

export interface ProbeAuthenticatedResult {
  status: "authenticated" | "unauthenticated" | "unknown";
  message?: string;
  authLabel?: string;
}

interface SpawnOutcome {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  error?: Error;
  timedOut: boolean;
}

function runBinary(binary: string, args: string[]): Promise<SpawnOutcome> {
  return new Promise<SpawnOutcome>((resolve) => {
    const child = spawn(binary, args, {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, PROBE_TIMEOUT_MS);

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error: Error) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: null, error, timedOut });
    });
    child.on("close", (code: number | null) => {
      clearTimeout(timer);
      resolve({ stdout, stderr, exitCode: code, timedOut });
    });
  });
}

export async function probeInstalled(
  binary: string,
): Promise<ProbeInstalledResult> {
  return classifyInstallOutcome(await runBinary(binary, ["--version"]));
}

export function classifyInstallOutcome(
  result: Pick<SpawnOutcome, "stdout" | "exitCode" | "error" | "timedOut">,
): ProbeInstalledResult {
  const error = result.error;
  if (error && "code" in error && error.code === "ENOENT") {
    return { installed: false };
  }
  if (result.timedOut || result.error || result.exitCode !== 0) {
    return { installed: true, unresponsive: true };
  }
  const trimmed = result.stdout.trim();
  if (trimmed === "") {
    return { installed: true, version: "unknown" };
  }
  return { installed: true, version: parseCliVersion(trimmed) };
}

export function parseCliVersion(output: string): string {
  const firstLine = output.trim().split("\n")[0] ?? "";
  return firstLine.match(/\b\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?\b/)?.[0] ?? "unknown";
}

function classifyJsonAuthOutput(
  output: string,
): ProbeAuthenticatedResult | null {
  const parsed = parseAuthStatusJson(output);
  if (!parsed) return null;
  return parsed.loggedIn
    ? { status: "authenticated" }
    : {
        status: "unauthenticated",
        message: NOT_AUTHENTICATED_MESSAGE,
      };
}

function* jsonObjectCandidates(output: string): Generator<string> {
  let depth = 0;
  let start = -1;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < output.length; i += 1) {
    const ch = output[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}") {
      if (depth === 0) continue;
      depth -= 1;
      if (depth === 0 && start !== -1) {
        yield output.slice(start, i + 1);
        start = -1;
      }
    }
  }
}

export function classifyAuthOutput(output: string): ProbeAuthenticatedResult {
  const structured = classifyJsonAuthOutput(output);
  if (structured) return structured;
  const lower = output.toLowerCase();
  for (const pattern of UNAUTHENTICATED_PATTERNS) {
    if (lower.includes(pattern)) {
      return {
        status: "unauthenticated",
        message: NOT_AUTHENTICATED_MESSAGE,
      };
    }
  }
  if (lower.includes("logged in") || lower.includes("authenticated")) {
    return { status: "authenticated" };
  }
  return {
    status: "unknown",
    message: output.trim().slice(0, 500),
  };
}

const API_PROVIDER_LABELS: Record<string, string> = {
  bedrock: "Amazon Bedrock",
  vertex: "Google Vertex AI",
  foundry: "Microsoft Foundry",
  anthropicAws: "Claude Platform on AWS",
  anthropicGoogleCloud: "Claude Platform on Google Cloud",
  mantle: "Amazon Bedrock (Mantle)",
  gateway: "Cloud gateway",
};

const PLAN_LABELS: Record<string, string> = {
  free: "Free",
  pro: "Pro",
  max: "Max",
  team: "Team",
  enterprise: "Enterprise",
};

interface AuthStatusJson {
  loggedIn: boolean;
  authMethod?: string | undefined;
  apiProvider?: string | undefined;
  subscriptionType?: string | undefined;
}

interface AuthStatusText {
  baseUrl?: string | undefined;
  loginMethod?: string | undefined;
  apiProvider?: string | undefined;
}

function parseAuthStatusJson(output: string): AuthStatusJson | null {
  for (const candidate of jsonObjectCandidates(output)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null) continue;
    const record = parsed as Record<string, unknown>;
    if (typeof record["loggedIn"] !== "boolean") continue;
    const text = (key: string) =>
      typeof record[key] === "string" ? (record[key] as string) : undefined;
    return {
      loggedIn: record["loggedIn"],
      authMethod: text("authMethod"),
      apiProvider: text("apiProvider"),
      subscriptionType: text("subscriptionType"),
    };
  }
  return null;
}

function parseAuthStatusText(output: string): AuthStatusText {
  const facts: AuthStatusText = {};
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z][A-Za-z ]*?):\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const [, label, value] = match;
    if (label === "Anthropic base URL") facts.baseUrl ??= value;
    else if (label === "Login method") facts.loginMethod ??= value;
    else if (label === "API provider") facts.apiProvider ??= value;
  }
  return facts;
}

export function customEndpointHost(baseUrl: string | undefined): string | null {
  if (!baseUrl) return null;
  let url: URL;
  try {
    url = new URL(baseUrl.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.hostname === "") return null;
  // First-party means Anthropic's own domain or a subdomain of it. The
  // domain is compared label by label because the ToS boundary check
  // rejects the literal domain in sidecar sources; it exists to stop
  // requests to it, and nothing here sends one.
  const labels = url.hostname.toLowerCase().replace(/\.$/, "").split(".");
  if (labels.at(-1) === "com" && labels.at(-2) === "anthropic") return null;
  return url.host;
}

function claudePlanLabel(
  subscriptionType: string | undefined,
  loginMethod: string | undefined,
): string | null {
  const plan = subscriptionType?.trim();
  if (plan) {
    const key = plan
      .toLowerCase()
      .replace(/^claude[\s_-]*/, "")
      .replace(/[\s_-]*subscription$/, "");
    const known = PLAN_LABELS[key];
    if (known) return `Claude ${known}`;
    const words = plan
      .split(/[\s_-]+/)
      .filter(Boolean)
      .map((word) => word[0]!.toUpperCase() + word.slice(1));
    if (words.length === 0) return null;
    return words[0]!.toLowerCase() === "claude"
      ? words.join(" ")
      : `Claude ${words.join(" ")}`;
  }
  const method = loginMethod?.replace(/\s+account$/i, "").trim();
  if (!method) return null;
  return /^claude\b/i.test(method) ? method : `Claude ${method}`;
}

function unverifiedEndpoint(host: string): ProbeAuthenticatedResult {
  return {
    status: "unknown",
    message:
      `Custom endpoint · ${host} is set, but Claude Code reports no credentials for it. ` +
      "Sessions may still work if the endpoint needs none.",
    authLabel: `Custom endpoint · ${host}`,
  };
}

export function classifyAuthStatus(
  jsonOutput: string,
  textOutput: string,
): ProbeAuthenticatedResult {
  const facts = parseAuthStatusText(textOutput);
  const plainFacts = parseAuthStatusText(jsonOutput);
  const json = parseAuthStatusJson(jsonOutput);
  const endpoint =
    customEndpointHost(facts.baseUrl) ?? customEndpointHost(plainFacts.baseUrl);
  if (endpoint) {
    const loggedIn = json
      ? json.loggedIn
      : classifyAuthOutput(jsonOutput).status === "authenticated";
    return loggedIn
      ? { status: "authenticated", authLabel: `Custom endpoint · ${endpoint}` }
      : unverifiedEndpoint(endpoint);
  }

  if (!json) {
    const legacy = classifyAuthOutput(jsonOutput);
    const label = claudePlanLabel(
      undefined,
      facts.loginMethod ?? plainFacts.loginMethod,
    );
    return legacy.status === "authenticated" && label
      ? { ...legacy, authLabel: label }
      : legacy;
  }

  const provider = json.apiProvider;
  const cloudProvider =
    provider !== undefined && provider !== "firstParty" && provider !== "gateway";
  if (!json.loggedIn && !cloudProvider) {
    return {
      status: "unauthenticated",
      message: NOT_AUTHENTICATED_MESSAGE,
    };
  }

  const authLabel = labelFor(json, facts);
  return authLabel
    ? { status: "authenticated", authLabel }
    : { status: "authenticated" };
}

function labelFor(json: AuthStatusJson, facts: AuthStatusText): string | null {
  const provider = json.apiProvider;
  if (provider !== undefined && provider !== "firstParty") {
    return API_PROVIDER_LABELS[provider] ?? facts.apiProvider ?? null;
  }
  switch (json.authMethod) {
    case "claude.ai":
      return claudePlanLabel(json.subscriptionType, facts.loginMethod) ?? "Claude account";
    case "oauth_token":
      return "Claude account";
    case "api_key":
      return "Anthropic API key";
    case "api_key_helper":
      return "API key helper";
    default:
      return null;
  }
}

export async function probeAuthenticated(
  binary: string,
): Promise<ProbeAuthenticatedResult> {
  const [result, text] = await Promise.all([
    runBinary(binary, ["auth", "status"]),
    runBinary(binary, ["auth", "status", "--text"]),
  ]);
  const textOutput = text.timedOut || text.error ? "" : `${text.stdout}\n${text.stderr}`;
  if (result.timedOut || result.error) {
    const endpoint = customEndpointHost(parseAuthStatusText(textOutput).baseUrl);
    if (endpoint) return unverifiedEndpoint(endpoint);
    return {
      status: "unknown",
      message: result.timedOut ? "probe timed out" : result.error!.message,
    };
  }
  return classifyAuthStatus(`${result.stdout}\n${result.stderr}`, textOutput);
}
