import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { Options } from "@anthropic-ai/claude-agent-sdk";

type Env = Record<string, string | undefined>;

export const ROUTING_ENV_KEYS: readonly string[] = [
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_CUSTOM_HEADERS",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "API_TIMEOUT_MS",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "NODE_EXTRA_CA_CERTS",
  "CLAUDE_CODE_CLIENT_CERT",
  "CLAUDE_CODE_CLIENT_KEY",
  "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE",
  "CLAUDE_CODE_USE_BEDROCK",
  "ANTHROPIC_BEDROCK_BASE_URL",
  "AWS_BEARER_TOKEN_BEDROCK",
  "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
  "CLAUDE_CODE_USE_MANTLE",
  "ANTHROPIC_BEDROCK_MANTLE_BASE_URL",
  "CLAUDE_CODE_SKIP_MANTLE_AUTH",
  "AWS_REGION",
  "AWS_DEFAULT_REGION",
  "AWS_PROFILE",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_CONFIG_FILE",
  "AWS_SHARED_CREDENTIALS_FILE",
  "CLAUDE_CODE_USE_VERTEX",
  "ANTHROPIC_VERTEX_BASE_URL",
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "CLAUDE_CODE_SKIP_VERTEX_AUTH",
  "CLOUD_ML_REGION",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "CLAUDE_CODE_USE_FOUNDRY",
  "ANTHROPIC_FOUNDRY_RESOURCE",
  "ANTHROPIC_FOUNDRY_BASE_URL",
  "ANTHROPIC_FOUNDRY_API_KEY",
  "ANTHROPIC_FOUNDRY_AUTH_TOKEN",
  "CLAUDE_CODE_SKIP_FOUNDRY_AUTH",
];

/** settings.json keys naming commands that fetch credentials. Forwarded
 *  so an isolated helper authenticates as the user's main session does.
 *  Keep in step with `CLAUDE_ROUTING_SETTING_KEYS` in
 *  src-tauri/src/agent_provider/claude/auth.rs. */
export const ROUTING_SETTING_KEYS = [
  "apiKeyHelper",
  "awsCredentialExport",
  "awsAuthRefresh",
  "gcpAuthRefresh",
] as const;

type RoutingSettings = Partial<Record<(typeof ROUTING_SETTING_KEYS)[number], string>>;

export interface UserRouting {
  env: Env;
  settings: RoutingSettings;
}

export function settingsPath(env: Env): string {
  const home = env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  return join(home, "settings.json");
}

export function userRouting(baseEnv: Env, read = readSettings): UserRouting {
  const settings = read(settingsPath(baseEnv));
  const env: Env = { ...baseEnv };
  const block = settings?.["env"];
  if (isRecord(block)) {
    for (const key of ROUTING_ENV_KEYS) {
      const value = block[key];
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        env[key] = String(value);
      }
    }
  }
  const routingSettings: RoutingSettings = {};
  for (const key of ROUTING_SETTING_KEYS) {
    const value = settings?.[key];
    if (typeof value === "string" && value.trim()) routingSettings[key] = value;
  }
  return { env, settings: routingSettings };
}

export function routedOptions(
  baseEnv: Env = process.env as Env,
): Pick<Options, "env" | "settingSources" | "settings"> {
  const routing = userRouting(baseEnv);
  return {
    env: routing.env,
    settingSources: [],
    ...(Object.keys(routing.settings).length > 0 ? { settings: routing.settings } : {}),
  };
}

function readSettings(path: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
