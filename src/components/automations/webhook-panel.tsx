import { isRemoteClient } from "@/components/remote/is-remote-client";
import { useCallback, useEffect, useState } from "react";

import { Check, Copy, Eye, EyeOff, RefreshCw, ShieldCheck } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Eyebrow } from "@/components/ui/eyebrow";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { StatusSymbol } from "@/components/ui/status-indicator";
import { cn } from "@/lib/utils";
import { useUIStore } from "@/stores/ui-store";
import {
  automationsRotateWebhookToken,
  automationsSetWebhookSignature,
  automationsWebhookCredentials,
  secretsDelete,
  secretsStore,
  webRemoteListEndpoints,
  webRemoteStatus,
  type AutomationView,
  type SecretMeta,
  type WebhookCredentials,
  type WebhookSignature,
} from "@/tauri/commands";
import type { WebRemoteEndpoint } from "@/tauri/types";
import { describeError } from "@/lib/describe-error";

/** Path prefix the desktop's Remote access listener serves webhooks on. */
export const WEBHOOK_PATH_PREFIX = "/hooks/automations";

/** Placeholders a webhook automation's prompt can use, for form hints. */
export const WEBHOOK_PLACEHOLDERS = [
  "{{body.path}}",
  "{{headers.name}}",
  "{{query.name}}",
  "{{body}}",
  "{{request}}",
];

const MASK = "••••••••••••";

/** Signature setups people reach for most. `custom` keeps whatever the
 *  user typed. */
const PRESETS: Record<string, { label: string; signature: WebhookSignature | null }> = {
  github: {
    label: "GitHub",
    signature: { header: "x-hub-signature-256", encoding: "hex", prefix: "sha256=" },
  },
  custom: { label: "Custom HMAC-SHA256", signature: null },
};

/** The secret store's label limit, in UTF-8 bytes (`MAX_LABEL_LEN`). */
const MAX_SECRET_LABEL_BYTES = 200;

/** Label for an automation's signing secret: its name, cut to fit the
 *  store's limit, then the automation id so a cut name stays traceable. */
function webhookSecretLabel(automation: AutomationView): string {
  const suffix = ` webhook (#${automation.id})`;
  const encoder = new TextEncoder();
  let budget = MAX_SECRET_LABEL_BYTES - encoder.encode(suffix).length;
  let name = "";
  for (const char of automation.name.trim()) {
    budget -= encoder.encode(char).length;
    if (budget < 0) break;
    name += char;
  }
  return `${name.trimEnd()}${suffix}`;
}

const ENDPOINT_GROUPS: Record<string, string> = {
  this_device: "This device",
  local_network: "Local network",
  tailscale: "Tailscale",
};

/** Short picker label: where the address works, then the host. */
function endpointLabel(endpoint: WebRemoteEndpoint): string {
  return `${ENDPOINT_GROUPS[endpoint.group] ?? "Other"} · ${endpoint.host}`;
}

/** Endpoints a webhook sender can reach: plain HTTP(S) addresses the
 *  listener actually serves under its bind scope. */
export function webhookEndpoints(
  endpoints: WebRemoteEndpoint[],
  bindScope: string | undefined,
): WebRemoteEndpoint[] {
  return endpoints.filter((endpoint) => {
    if (!/^https?:\/\//.test(endpoint.url)) return false;
    // The listener binds IPv4 (`0.0.0.0` or `127.0.0.1`); only the tailscale
    // scope also binds the tailnet's own addresses, which may be IPv6.
    const ipv6 = endpoint.host.includes(":");
    if (ipv6 && !(bindScope === "tailscale" && endpoint.group === "tailscale")) return false;
    if (bindScope === "loopback") return endpoint.group === "this_device";
    if (bindScope === "tailscale") {
      return endpoint.group === "this_device" || endpoint.group === "tailscale";
    }
    return true;
  });
}

function preferredEndpoint(endpoints: WebRemoteEndpoint[]): WebRemoteEndpoint | null {
  return (
    endpoints.find((e) => e.recommended) ??
    endpoints.find((e) => e.group !== "this_device") ??
    endpoints[0] ??
    null
  );
}

/** URL, token rotation and signature check for a webhook automation. The
 *  URL token and the signing secret are desktop-only: a paired browser is
 *  refused both, and the panel says so instead of failing silently. */
export function WebhookPanel({
  automation,
  onChanged,
}: {
  automation: AutomationView;
  onChanged: (updated: AutomationView) => void;
}) {
  if (isRemoteClient()) {
    return (
      <section data-testid="webhook-panel" aria-label="Webhook" className="space-y-2">
        <Eyebrow asChild><h3>Webhook</h3></Eyebrow>
        <p className="text-body-sm text-muted-foreground">
          Open this automation on the desktop to copy its webhook URL or manage the signing secret.
        </p>
      </section>
    );
  }
  return <DesktopWebhookPanel automation={automation} onChanged={onChanged} />;
}

function DesktopWebhookPanel({ automation, onChanged }: {
  automation: AutomationView;
  onChanged: (updated: AutomationView) => void;
}) {
  const [credentials, setCredentials] = useState<WebhookCredentials | null>(null);
  const [endpoints, setEndpoints] = useState<WebRemoteEndpoint[]>([]);
  const [endpointUrl, setEndpointUrl] = useState<string | null>(null);
  const [listening, setListening] = useState<boolean | null>(null);
  const [revealed, setRevealed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editingSignature, setEditingSignature] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setRevealed(false);
    setEditingSignature(false);
    setError(null);
    automationsWebhookCredentials(automation.id)
      .then((fresh) => !cancelled && setCredentials(fresh))
      .catch((err) => !cancelled && setError(describeError(err)));
    Promise.all([webRemoteStatus(), webRemoteListEndpoints()])
      .then(([status, list]) => {
        if (cancelled) return;
        const usable = webhookEndpoints(list, status.bind_scope);
        setListening(status.enabled && status.running);
        setEndpoints(usable);
        setEndpointUrl(preferredEndpoint(usable)?.url ?? null);
      })
      .catch(() => !cancelled && setListening(false));
    return () => {
      cancelled = true;
    };
  }, [automation.id]);

  const path = credentials
    ? `${WEBHOOK_PATH_PREFIX}/${credentials.webhook_id}/${revealed ? credentials.token : MASK}`
    : null;
  const base = endpointUrl ?? "http://<this-machine>:4377";
  const fullUrl = credentials
    ? `${base}${WEBHOOK_PATH_PREFIX}/${credentials.webhook_id}/${credentials.token}`
    : null;

  const copy = useCallback(async () => {
    if (!fullUrl) return;
    try {
      await navigator.clipboard.writeText(fullUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch (err) {
      setError(describeError(err));
    }
  }, [fullUrl]);

  const rotate = useCallback(async () => {
    if (
      !window.confirm(
        "Issue a new webhook URL? The current one stops working immediately, so update every sender.",
      )
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      setCredentials(await automationsRotateWebhookToken(automation.id));
      setRevealed(false);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  }, [automation.id]);

  const removeSignature = useCallback(async () => {
    setBusy(true);
    setError(null);
    const oldSecret = automation.webhook?.secret_ref ?? null;
    try {
      onChanged(await automationsSetWebhookSignature(automation.id, null));
      if (oldSecret) await secretsDelete(oldSecret).catch(() => undefined);
    } catch (err) {
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  }, [automation.id, automation.webhook?.secret_ref, onChanged]);

  const signature = automation.webhook?.signature ?? null;

  return (
    <section data-testid="webhook-panel" aria-labelledby="webhook-panel-title" className="flex flex-col gap-2.5">
      <div className="flex min-h-5 flex-wrap items-center gap-x-3 gap-y-1">
        <Eyebrow id="webhook-panel-title" asChild>
          <h3>Webhook</h3>
        </Eyebrow>
        <span className="min-w-0 flex-[1_1_200px] text-label text-muted-foreground">
          POST to this URL to start a run
        </span>
        {endpoints.length > 1 && (
          <Select value={endpointUrl ?? undefined} onValueChange={setEndpointUrl}>
            <SelectTrigger
              aria-label="Address senders use"
              size="sm"
              className="w-auto max-w-[45%] gap-1.5 text-label"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {endpoints.map((endpoint) => (
                <SelectItem key={endpoint.url} value={endpoint.url}>
                  {endpointLabel(endpoint)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </div>

      <div className="flex h-9 items-center gap-0.5 rounded-md bg-popover pl-3 pr-1">
        <code
          data-testid="webhook-url"
          className="min-w-0 flex-1 select-text truncate font-mono text-label text-foreground"
        >
          {path ? `${base}${path}` : "Loading…"}
        </code>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="text-muted-foreground"
          disabled={!credentials}
          aria-label={revealed ? "Hide token" : "Show token"}
          onClick={() => setRevealed((v) => !v)}
        >
          {revealed ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="text-muted-foreground"
          disabled={!credentials}
          aria-label="Copy webhook URL"
          onClick={() => void copy()}
        >
          {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="text-muted-foreground"
          disabled={!credentials || busy}
          aria-label="Issue a new URL"
          title="Issue a new URL"
          onClick={() => void rotate()}
        >
          <RefreshCw className="size-3.5" />
        </Button>
      </div>
      {copied && (
        <p role="status" className="text-label text-ok">
          Copied. Treat it like a password.
        </p>
      )}
      {listening === false && (
        <div role="status" data-testid="webhook-listener-off" className="flex items-start gap-2.5">
          <StatusSymbol status="needs-you" labelled={false} className="mt-0.75" />
          <p className="min-w-0 max-w-[620px] flex-1 text-body-sm leading-5 text-muted-foreground">
            <span className="font-semibold text-foreground">
              Remote access is off, so nothing can reach this URL yet.
            </span>{" "}
            <button
              type="button"
              className="font-medium text-foreground underline decoration-line-strong underline-offset-[3px] hover:decoration-current"
              onClick={() => useUIStore.getState().setShowSettings(true, "remote_access")}
            >
              Turn it on in Settings
            </button>{" "}
            and keep this machine awake. Senders outside your network need a tunnel or Tailscale.
          </p>
        </div>
      )}

      {editingSignature ? (
        <SignatureEditor
          automation={automation}
          onCancel={() => setEditingSignature(false)}
          onSaved={(updated) => {
            onChanged(updated);
            setEditingSignature(false);
          }}
        />
      ) : (
        <div className="flex min-h-10 flex-wrap items-center gap-x-2.5 gap-y-1.5">
          <ShieldCheck
            aria-hidden
            className={cn("size-3.5 shrink-0", signature ? "text-ok" : "text-subtle-foreground")}
          />
          <div className="flex min-w-0 flex-[1_1_280px] flex-col">
            <p className="text-body-sm font-medium text-foreground">
              {signature ? "Signature checked" : "No signature check"}
            </p>
            <p
              data-testid="webhook-signature-summary"
              className="truncate text-label text-subtle-foreground"
            >
              {signature
                ? `HMAC-SHA256 in ${signature.header}, ${signature.encoding} digest · secret stored encrypted`
                : "Anyone with the URL can start a run. Add a signing secret if the sender supports one."}
            </p>
          </div>
          {signature && (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={busy}
              onClick={() => void removeSignature()}
            >
              Remove
            </Button>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => setEditingSignature(true)}
          >
            {signature ? "Change" : "Add check"}
          </Button>
        </div>
      )}

      {error && (
        <p role="alert" className="flex items-start gap-2 text-body-sm text-bad">
          <StatusSymbol status="failed" size="sm" labelled={false} className="mt-1" />
          <span className="min-w-0">{error}</span>
        </p>
      )}
    </section>
  );
}

/** Pick a preset (or custom header/encoding/prefix) and enter the signing
 *  secret. The secret is stored encrypted by the backend and never shown
 *  again; replacing it deletes the old one. */
function SignatureEditor({
  automation,
  onCancel,
  onSaved,
}: {
  automation: AutomationView;
  onCancel: () => void;
  onSaved: (updated: AutomationView) => void;
}) {
  const existing = automation.webhook?.signature ?? null;
  const [preset, setPreset] = useState(
    existing && existing.header !== PRESETS.github.signature?.header ? "custom" : "github",
  );
  const [header, setHeader] = useState(existing?.header ?? "x-hub-signature-256");
  const [prefix, setPrefix] = useState(existing?.prefix ?? "sha256=");
  const [encoding, setEncoding] = useState<WebhookSignature["encoding"]>(
    existing?.encoding ?? "hex",
  );
  const [secret, setSecret] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const choosePreset = (value: string) => {
    setPreset(value);
    const signature = PRESETS[value]?.signature;
    if (signature) {
      setHeader(signature.header);
      setPrefix(signature.prefix);
      setEncoding(signature.encoding);
    }
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    const oldSecret = automation.webhook?.secret_ref ?? null;
    let stored: SecretMeta | null = null;
    try {
      stored = await secretsStore(webhookSecretLabel(automation), secret);
      // Drop the plaintext from component state as soon as it is stored.
      setSecret("");
      const updated = await automationsSetWebhookSignature(automation.id, {
        header,
        encoding,
        prefix,
        secret_ref: stored.id,
      });
      if (oldSecret) await secretsDelete(oldSecret).catch(() => undefined);
      onSaved(updated);
    } catch (err) {
      // A secret stored for a check that failed to save is unused; remove it.
      if (stored) await secretsDelete(stored.id).catch(() => undefined);
      setError(describeError(err));
    } finally {
      setBusy(false);
    }
  };

  const canSave = header.trim() !== "" && secret.trim() !== "" && !busy;

  return (
    <div data-testid="webhook-signature-editor" className="flex flex-col gap-3 pt-1">
      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <Label className="text-label font-normal text-muted-foreground">Sender</Label>
          <Select value={preset} onValueChange={choosePreset}>
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {Object.entries(PRESETS).map(([value, entry]) => (
                <SelectItem key={value} value={value}>
                  {entry.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="webhook-secret" className="text-label font-normal text-muted-foreground">
            Signing secret
          </Label>
          <Input
            id="webhook-secret"
            type="password"
            autoComplete="off"
            spellCheck={false}
            value={secret}
            onChange={(e) => setSecret(e.target.value)}
            placeholder={existing ? "Enter a new secret to replace it" : "Paste the sender's secret"}
            className="font-mono md:text-label"
          />
        </div>
      </div>
      {preset === "custom" && (
        <div className="grid grid-cols-3 gap-3">
          <div className="space-y-1.5">
            <Label className="text-label font-normal text-muted-foreground">Header</Label>
            <Input
              value={header}
              onChange={(e) => setHeader(e.target.value)}
              className="font-mono md:text-label"
            />
          </div>
          <div className="space-y-1.5">
            <Label className="text-label font-normal text-muted-foreground">Prefix</Label>
            <Input
              value={prefix}
              onChange={(e) => setPrefix(e.target.value)}
              placeholder="none"
              className="font-mono md:text-label"
            />
          </div>
          <div className="space-y-1.5">
            <Label className="text-label font-normal text-muted-foreground">Digest</Label>
            <Select
              value={encoding}
              onValueChange={(v) => setEncoding(v as WebhookSignature["encoding"])}
            >
              <SelectTrigger className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="hex">Hex</SelectItem>
                <SelectItem value="base64">Base64</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
      )}
      <p className="text-label leading-relaxed text-subtle-foreground">
        Stored encrypted on this machine and never shown again. It is not added to prompts or logs.
      </p>
      {error && <p role="alert" className="text-body-sm text-bad">{error}</p>}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={!canSave}
          onClick={() => void save()}
        >
          {busy && <Spinner className="size-3.5" aria-hidden />}
          Save check
        </Button>
      </div>
    </div>
  );
}
