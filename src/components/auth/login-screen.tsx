import { useEffect, useState, type ComponentProps, type ReactNode } from "react";
import { Eye, EyeOff, Github, Mail } from "lucide-react";
import "@fontsource/instrument-serif/latin-400.css";
import "@fontsource/instrument-serif/latin-400-italic.css";
import { ChatGptConnectButton, ChatGptConnectionCard, ChatGptConnectionNotes } from "./chatgpt-connection";
import { useChatGptStore } from "@/stores/chatgpt-store";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { WindowChrome } from "@/components/layout/window-chrome";
import { BootSplash } from "@/components/layout/boot-splash";
import { cn } from "@/lib/utils";
import { useAuthStore } from "@/stores/auth-store";
import { forgotPassword, resendVerificationEmail } from "@/tauri/commands";
import { Spinner } from "@/components/ui/spinner";
import wordmark from "@/assets/codemux-wordmark.svg";
import deskUrl from "@/assets/backdrops/desk.webp";
import { EngravedPlate } from "@/components/layout/engraved-plate";

/** The desk plate thins out toward the left, where the sign-in column sits. */
const DESK_FADE = "linear-gradient(to right, transparent 22%, #000 52%)";

type View = "signin" | "signup" | "forgot-password" | "verify-email";

export const RESEND_COOLDOWN_SECONDS = 30;
// The rate-limit error tells the user to wait a minute, so hold Resend that long.
export const RESEND_RATE_LIMIT_COOLDOWN_SECONDS = 60;
// Prefix of `resend_verification_error` for HTTP 429 in commands/auth.rs.
const RATE_LIMIT_ERROR_PREFIX = "Too many requests";
export const MIN_PASSWORD_LENGTH = 8;

/** A quiet text link in the column ("Forgot password?", "Sign up"). */
const textLinkClass =
  "text-label text-muted-foreground transition-colors duration-100 hover:text-foreground";

export function LoginScreen() {
  const isLoading = useAuthStore((s) => s.isLoading);
  const localMode = useChatGptStore((s) => s.localMode);
  const enterLocal = useChatGptStore((s) => s.enterLocal);
  const connecting = useChatGptStore((s) => s.busy || s.loading || s.status?.phase === "pending");
  const chatGptPhase = useChatGptStore((s) => s.status?.phase);
  const isSigningIn = useAuthStore((s) => s.isSigningIn);
  const oauthPending = useAuthStore((s) => s.oauthPending);
  const error = useAuthStore((s) => s.error);
  const startOAuthFlow = useAuthStore((s) => s.startOAuthFlow);
  const cancelOAuthFlow = useAuthStore((s) => s.cancelOAuthFlow);
  const signInEmail = useAuthStore((s) => s.signInEmail);
  const signUpEmail = useAuthStore((s) => s.signUpEmail);
  const clearError = useAuthStore((s) => s.clearError);

  const [view, setView] = useState<View>("signin");
  const [emailExpanded, setEmailExpanded] = useState(false);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [name, setName] = useState("");
  const [resetSent, setResetSent] = useState(false);
  const [resetLoading, setResetLoading] = useState(false);
  const resend = useResendVerification(email);

  // Startup: the same splash AppShell shows while it loads, so the
  // auth-check → shell hand-off does not change what is on screen.
  if (isLoading) return <BootSplash />;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (view === "signup") {
      await signUpEmail(email, password, name);
      if (!useAuthStore.getState().error) {
        // Sign-up just sent the first email; hold Resend for the same window.
        resend.startCooldown();
        setView("verify-email");
      }
    } else {
      await signInEmail(email, password);
    }
  };

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setResetLoading(true);
    try {
      await forgotPassword(email);
    } catch {
      // Always show success — don't leak user existence
    }
    setResetLoading(false);
    setResetSent(true);
  };

  const switchView = (v: View) => {
    setView(v);
    clearError();
    setResetSent(false);
    resend.reset();
  };

  const isEmailNotVerified =
    error?.toLowerCase().includes("email not verified");

  let body: ReactNode;
  if (oauthPending) {
    body = (
      <div className="flex w-full flex-col items-center gap-6 text-center">
        {/* Only the message is live; the actions below stay out of it. */}
        <div role="status" className="flex flex-col items-center gap-2">
          <h2 className="flex items-center gap-2.25 text-body font-semibold text-foreground">
            <Spinner className="size-3.5 text-muted-foreground" aria-hidden />
            Waiting for GitHub
          </h2>
          <p className="text-label text-balance text-muted-foreground">
            Finish signing in in your browser. Codemux continues as soon as
            GitHub sends you back.
          </p>
        </div>
        <div className="flex w-full flex-col items-center gap-2">
          <Button
            variant="outline"
            className="w-full"
            onClick={() => void startOAuthFlow()}
          >
            <Github />
            Reopen browser
          </Button>
          <Button variant="secondary" onClick={cancelOAuthFlow}>
            Cancel
          </Button>
        </div>
      </div>
    );
  } else if (view === "verify-email") {
    body = (
      <>
        <Mail className="mb-4 size-6 text-subtle-foreground" />
        <h2 className="mb-2 text-body font-semibold text-foreground">
          Check your email
        </h2>
        <p className="mb-6 text-center text-label text-balance text-muted-foreground">
          We sent a verification link to{" "}
          <span className="text-foreground">{email}</span>. Click the link
          to verify your account.
        </p>
        <Button className="w-full" onClick={() => switchView("signin")}>
          I've verified my email
        </Button>
        <ResendVerification resend={resend} className="mt-3" />
      </>
    );
  } else if (view === "forgot-password") {
    body = (
      <>
        <h2 className="mb-6 text-center text-body font-semibold text-foreground">
          Reset your password
        </h2>
        {resetSent ? (
          <>
            <p className="mb-6 text-center text-body text-muted-foreground">
              If that email exists, we sent a reset link.
            </p>
            <Button className="w-full" onClick={() => switchView("signin")}>
              Back to sign in
            </Button>
          </>
        ) : (
          <form onSubmit={handleForgotPassword} className="w-full space-y-3">
            <Input
              type="email"
              placeholder="Email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              disabled={resetLoading}
              autoComplete="email"
              required
            />
            <Button type="submit" className="w-full" disabled={resetLoading}>
              {resetLoading && <Spinner aria-hidden />}
              Send reset link
            </Button>
          </form>
        )}
        {!resetSent && (
          <Button
            variant="secondary"
            className="mt-3"
            onClick={() => switchView("signin")}
          >
            Back to sign in
          </Button>
        )}
      </>
    );
  } else {
    const isSignup = view === "signup";
    // Sign-up, and an error only the email form can explain, open the form
    // without a click; otherwise it waits behind "Continue with email".
    const emailOpen = emailExpanded || isSignup || Boolean(isEmailNotVerified);
    const chatGptPending = chatGptPhase === "pending";
    const chatGptConnected = chatGptPhase === "connected";
    const emailForm = (
      <form onSubmit={handleSubmit} className="w-full space-y-3 pt-2">
        {isSignup && (
          <Input
            type="text"
            placeholder="Name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            disabled={isSigningIn}
            autoComplete="name"
            autoFocus
            required
          />
        )}
        <Input
          type="email"
          placeholder="Email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          disabled={isSigningIn}
          autoComplete="email"
          // Focus follows the click that opened the form.
          autoFocus={emailExpanded && !isSignup}
          required
        />
        <div className="space-y-1.5">
          <PasswordInput
            placeholder="Password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            disabled={isSigningIn}
            autoComplete={isSignup ? "new-password" : "current-password"}
            // Only new passwords are held to the rule; existing accounts
            // may predate it and must still be able to sign in.
            minLength={isSignup ? MIN_PASSWORD_LENGTH : undefined}
            aria-describedby={isSignup ? "login-password-hint" : undefined}
            required
          />
          {isSignup && (
            <p id="login-password-hint" className="text-label text-muted-foreground">
              At least {MIN_PASSWORD_LENGTH} characters
            </p>
          )}
        </div>

        {!isSignup && (
          <div className="flex justify-end">
            <button
              type="button"
              className={textLinkClass}
              onClick={() => switchView("forgot-password")}
            >
              Forgot password?
            </button>
          </div>
        )}

        {error &&
          (isEmailNotVerified ? (
            <div className="flex flex-col items-center text-center space-y-1">
              <p className="text-body-sm text-muted-foreground">
                Your email hasn't been verified yet.
              </p>
              <p className="text-body-sm text-muted-foreground">
                Check your inbox for the verification link.
              </p>
              <ResendVerification resend={resend} />
            </div>
          ) : (
            <p className="text-center text-body-sm text-bad">{error}</p>
          ))}

        <Button type="submit" className="w-full" disabled={isSigningIn}>
          {isSigningIn && <Spinner aria-hidden />}
          {isSignup ? "Create account" : "Sign in"}
        </Button>
      </form>
    );

    body = (
      <>
        {/* Pending takes the column until the browser hands back or the
            user cancels. Connected stays above the account buttons: this
            screen is also how a local user reaches cloud sign-in. */}
        {chatGptPending ? (
          <ChatGptConnectionCard onboarding />
        ) : (
          <div className="flex w-full flex-col gap-2">
            {chatGptConnected && (
              <div className="mb-2 w-full">
                <ChatGptConnectionCard onboarding />
              </div>
            )}
            <Button
              // One filled button at a time: GitHub leads until the email
              // form or the ChatGPT card brings its own primary action.
              variant={emailOpen || chatGptConnected ? "outline" : "default"}
              className="w-full"
              onClick={() => void startOAuthFlow()}
              disabled={isSigningIn}
            >
              <Github />
              Continue with GitHub
            </Button>
            {!chatGptConnected && <ChatGptConnectButton variant="outline" />}
            {emailOpen ? (
              emailForm
            ) : (
              <Button
                variant="outline"
                className="w-full"
                onClick={() => setEmailExpanded(true)}
              >
                <Mail />
                Continue with email
              </Button>
            )}
          </div>
        )}

        {/* The email form shows its own errors; GitHub's land here. */}
        {error && !emailOpen && (
          <p role="alert" className="mt-3 text-center text-body-sm text-bad">
            {error}
          </p>
        )}

        <div className="mt-3.5 w-full empty:hidden">
          <ChatGptConnectionNotes />
        </div>

        {emailOpen && (
          <button
            type="button"
            className={cn(textLinkClass, "mt-4")}
            onClick={() => switchView(isSignup ? "signin" : "signup")}
          >
            {isSignup
              ? "Already have an account? Sign in"
              : "Don't have an account? Sign up"}
          </button>
        )}

        {/* Connected already offers "Continue to Codemux". */}
        {!chatGptConnected && (
          <Button
            variant="secondary"
            className="mt-8"
            disabled={connecting || isSigningIn}
            onClick={() => void enterLocal()}
          >
            {localMode ? "Back to workbench" : "Continue without an account"}
          </Button>
        )}
      </>
    );
  }

  return (
    // The website's hero: the sign-in column on the left, the hundred-handed
    // titan at his desk on the right, inked in the theme's colours.
    <div className="relative isolate flex h-screen w-screen flex-col bg-background">
      <EngravedPlate
        src={deskUrl}
        fade={DESK_FADE}
        washAt="74% 62%"
        caption="Fig. 00 — Many hands, one desk"
        className="cm-hero-plate absolute inset-0 -z-10 max-[900px]:opacity-35"
      />
      <WindowChrome />
      {/* Top spacer reserves room for the WindowChrome strip overlay so the
          content doesn't visually collide with the controls. */}
      <div className="h-8 w-full shrink-0" />

      <div className="flex flex-1 items-center overflow-y-auto py-6">
        <div className="mx-auto flex w-full max-w-md flex-col items-center px-6 min-[900px]:mx-0 min-[900px]:ml-[clamp(2rem,9vw,9rem)] min-[900px]:items-start">
          <Wordmark className="mb-10" />
          {/* Keyed so each view change replays the entrance instead of
              hard-cutting the layout. */}
          <div
            key={oauthPending ? "oauth" : view}
            data-testid="login-view"
            className="flex w-full flex-col items-center min-[900px]:items-start motion-safe:animate-in fade-in-0 slide-in-from-bottom-1 duration-150"
          >
            {!oauthPending && (view === "signin" || view === "signup") && (
              <Headline
                subline={
                  view === "signup"
                    ? "Create an account to sync threads and settings across your devices."
                    : "Sign in to sync threads and settings across your devices."
                }
              />
            )}
            {/* The headline may run wider; the controls keep a narrow column. */}
            <div className="flex w-full max-w-[340px] flex-col items-center">
              {body}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function Headline({ subline }: { subline: string }) {
  return (
    <div className="mb-9 flex flex-col items-center gap-3 text-center min-[900px]:items-start min-[900px]:text-left">
      <h1
        // The sidebar's serif voice at display size, in rem so it still
        // follows the interface size; the turn into italic is the website's.
        style={{ fontFamily: "'Instrument Serif', Georgia, serif" }}
        className="text-[3.25rem] font-normal leading-[0.98] tracking-[-0.015em] text-foreground"
      >
        Many agents, <i>one desk.</i>
      </h1>
      <p className="max-w-[44ch] text-body text-balance text-muted-foreground">{subline}</p>
    </div>
  );
}

/** The wordmark asset has a fixed light fill. Using it as a mask lets the
 *  theme's foreground paint it, so it stays legible on light themes. */
function Wordmark({ className }: { className?: string }) {
  // Left-anchored so it lines up with the headline in the left-hand column.
  const mask = `url("${wordmark}") left center / contain no-repeat`;
  return (
    <div
      role="img"
      aria-label="Codemux"
      className={cn("h-8 aspect-[21/4] shrink-0 bg-foreground", className)}
      style={{ mask, WebkitMask: mask }}
    />
  );
}

function PasswordInput(props: Omit<ComponentProps<typeof Input>, "type">) {
  const [visible, setVisible] = useState(false);
  return (
    <div className="relative">
      {/* block: an inline input leaves a baseline gap that makes the wrapper
          taller than the field and pushes the toggle off-center. */}
      <Input {...props} type={visible ? "text" : "password"} className="block pr-9" />
      <button
        type="button"
        aria-label={visible ? "Hide password" : "Show password"}
        aria-pressed={visible}
        disabled={props.disabled}
        onClick={() => setVisible((v) => !v)}
        // Centered rather than inset-y-0 so the 44px mobile touch target
        // stays on the field's midline.
        className="absolute top-1/2 right-0 flex size-8 -translate-y-1/2 items-center justify-center rounded-md text-subtle-foreground transition-colors duration-100 hover:text-foreground disabled:pointer-events-none disabled:text-subtle-foreground"
      >
        {visible ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
      </button>
    </div>
  );
}

type ResendStatus = "idle" | "sending" | "sent" | "error";

function useResendVerification(email: string) {
  const [status, setStatus] = useState<ResendStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setTimeout(() => setCooldown((c) => c - 1), 1000);
    return () => clearTimeout(timer);
  }, [cooldown]);

  const send = async () => {
    setStatus("sending");
    setError(null);
    try {
      await resendVerificationEmail(email);
      setStatus("sent");
      setCooldown(RESEND_COOLDOWN_SECONDS);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setStatus("error");
      setError(message);
      if (message.startsWith(RATE_LIMIT_ERROR_PREFIX)) {
        setCooldown(RESEND_RATE_LIMIT_COOLDOWN_SECONDS);
      }
    }
  };

  return {
    status,
    error,
    cooldown,
    send,
    startCooldown: () => setCooldown(RESEND_COOLDOWN_SECONDS),
    reset: () => {
      setStatus("idle");
      setError(null);
    },
  };
}

function ResendVerification({
  resend,
  className,
}: {
  resend: ReturnType<typeof useResendVerification>;
  className?: string;
}) {
  const { status, error, cooldown } = resend;
  return (
    <div className={cn("flex flex-col items-center gap-1", className)}>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={status === "sending" || cooldown > 0}
        onClick={() => void resend.send()}
      >
        {status === "sending" && (
          <Spinner className="size-3.5" aria-hidden />
        )}
        {cooldown > 0 ? (
          <span>
            Resend email in <span className="tabular-nums">{cooldown}s</span>
          </span>
        ) : (
          "Resend email"
        )}
      </Button>
      {status === "sent" && (
        <p role="status" className="text-label text-subtle-foreground">
          Sent. Check your inbox and spam folder.
        </p>
      )}
      {status === "error" && (
        <p role="alert" className="text-label text-bad">
          {error}
        </p>
      )}
    </div>
  );
}
