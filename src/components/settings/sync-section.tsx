// Settings → Sync — inline section that drives skills sync.
//
// Skills sync is stored server-side (the same model Codemux's
// settings sync already uses): a signed-in user is sync-ready
// immediately, with no password to set up and no device-local key
// to repair. Single-sign-on users (GitHub) sync without ever
// creating a password.
//
// Two render states:
//   1. syncAvailable=true  → "Sync ready" status + export/import
//   2. syncAvailable=false → a hint to sign in (only reachable when
//      the session is still settling or signed out)

import { useState } from "react";
import { FileDown, FileUp } from "lucide-react";
import { useAuthStore } from "@/stores/auth-store";
import {
  exportSkillsToFile,
  getExportRecommendedFilename,
  importSkillsFromFile,
  pickOpenFileDialog,
  pickSaveFileDialog,
} from "@/tauri/commands";
import { SyncStatusDisplay } from "./sync-status-display";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";

export function SyncSection() {
  const syncAvailable = useAuthStore((s) => s.syncAvailable);
  const sessionStatus = useAuthStore((s) => s.sessionStatus);

  if (syncAvailable) {
    return (
      <div className="space-y-3">
        {sessionStatus === "degraded" && (
          <p
            role="status"
            className="text-label text-muted-foreground"
          >
            Signed in, but settings refresh failed. Your cached settings are
            still active.
          </p>
        )}
        <SyncReadyRow />
      </div>
    );
  }

  return (
    <p className="text-body-sm text-muted-foreground">
      Sign in to sync your skills across devices.
    </p>
  );
}

function SyncReadyRow() {
  const [busy, setBusy] = useState<"export" | "import" | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const handleExport = async () => {
    setFeedback(null);
    setBusy("export");
    try {
      const defaultFilename = await getExportRecommendedFilename();
      const path = await pickSaveFileDialog({
        title: "Export skills",
        defaultFilename,
        filterName: "JSON",
        filterExtensions: ["json"],
      });
      if (!path) return;
      const summary = await exportSkillsToFile(path);
      setFeedback(
        `Exported ${summary.skillCount} skill${summary.skillCount === 1 ? "" : "s"} to ${summary.path}`,
      );
    } catch (err) {
      setFeedback(`Export failed: ${err}`);
    } finally {
      setBusy(null);
    }
  };

  const handleImport = async () => {
    setFeedback(null);
    setBusy("import");
    try {
      const path = await pickOpenFileDialog({
        title: "Import skills from backup",
        filterName: "JSON",
        filterExtensions: ["json"],
      });
      if (!path) return;
      const summary = await importSkillsFromFile(path);
      const warn = summary.mismatchedEmail
        ? " (note: backup belongs to a different account)"
        : "";
      setFeedback(
        `Re-pushed ${summary.queuedCount} skill${summary.queuedCount === 1 ? "" : "s"}${
          summary.failedCount > 0 ? `, ${summary.failedCount} failed` : ""
        }${warn}`,
      );
    } catch (err) {
      setFeedback(`Import failed: ${err}`);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="space-y-3">
      <div>
        <SyncStatusDisplay />
        <p className="mt-2 max-w-prose text-label leading-relaxed text-subtle-foreground">
          Your skills sync to your Codemux account so they follow you
          across devices. They're stored on Codemux servers, encrypted
          at rest.
        </p>
      </div>

      <div className="-ml-2 flex flex-wrap gap-x-2">
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="text-muted-foreground"
          onClick={handleExport}
          disabled={busy !== null}
        >
          {busy === "export" ? (
            <Spinner className="size-3.5" aria-hidden />
          ) : (
            <FileDown />
          )}
          Export skills locally
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="text-muted-foreground"
          onClick={handleImport}
          disabled={busy !== null}
        >
          {busy === "import" ? (
            <Spinner className="size-3.5" aria-hidden />
          ) : (
            <FileUp />
          )}
          Import skills from backup
        </Button>
      </div>

      {feedback && (
        <p className="text-label text-muted-foreground" role="status">
          {feedback}
        </p>
      )}
    </div>
  );
}
