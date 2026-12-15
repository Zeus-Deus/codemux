import { useEffect } from "react";
import type { ScrollbackPayload } from "@/tauri/commands";
import {
  saveTerminalScrollback,
  flushScrollbackCache,
} from "@/tauri/commands";
import {
  onSerializeTerminalBuffers,
  emitScrollbackSerializationComplete,
} from "@/tauri/events";
import { isRemoteClient } from "@/components/remote/is-remote-client";

type SerializeCallback = () => ScrollbackPayload | null;

const serializeRegistry = new Map<string, SerializeCallback>();

export function registerTerminalForSerialize(
  sessionId: string,
  callback: SerializeCallback,
): () => void {
  serializeRegistry.set(sessionId, callback);
  return () => {
    if (serializeRegistry.get(sessionId) === callback) {
      serializeRegistry.delete(sessionId);
    }
  };
}

export function useScrollbackSerializer() {
  useEffect(() => {
    if (isRemoteClient()) return;

    let unlisten: (() => void) | null = null;
    let cancelled = false;

    onSerializeTerminalBuffers(async () => {
      if (cancelled) return;
      const promises: Promise<void | unknown>[] = [];

      for (const [, callback] of serializeRegistry) {
        const payload = callback();
        if (payload && payload.data) {
          promises.push(
            saveTerminalScrollback(payload).catch((err) => {
              console.error("[scrollback] Failed to save live pane:", err);
            }),
          );
        }
      }

      await Promise.allSettled(promises);

      try {
        await flushScrollbackCache();
      } catch (err) {
        console.error("[scrollback] Failed to flush cache:", err);
      }

      await emitScrollbackSerializationComplete();
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch((err) => {
        console.error("[scrollback] Failed to register close listener:", err);
      });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, []);
}
