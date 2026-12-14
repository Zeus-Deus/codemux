import type { ChatMode } from "@/stores/agent-chat-store";

export const MESSAGE_DELIVERY_OPTIONS = [
  {
    value: "auto",
    label: "Auto",
    description: "Steer when possible, otherwise queue",
  },
  {
    value: "queue",
    label: "Queue",
    description: "Send after the current turn finishes",
  },
  {
    value: "steer",
    label: "Steer",
    description: "Guide this task without stopping its tools",
  },
  {
    value: "interrupt",
    label: "Interrupt and send",
    description: "Stop current work, then send this message",
  },
] as const;

export type MessageDelivery = (typeof MESSAGE_DELIVERY_OPTIONS)[number]["value"];

export const STEERING_UNAVAILABLE =
  "Safe steering is unavailable for this provider. Choose Queue or Interrupt and send.";

/** Only a leading, complete command is control syntax. Paths, quoted
 * examples and commands in the body remain literal user content. */
export function parseMessageDelivery(draft: string): {
  delivery: MessageDelivery;
  text: string;
  explicit: boolean;
} {
  const match = /^\s*\/(auto|queue|steer|interrupt)(?:\s+|$)/i.exec(draft);
  return match
    ? {
        delivery: match[1].toLowerCase() as MessageDelivery,
        text: draft.slice(match[0].length).trim(),
        explicit: true,
      }
    : { delivery: "auto", text: draft.trim(), explicit: false };
}

export function withMessageDelivery(draft: string, delivery: MessageDelivery): string {
  const { text } = parseMessageDelivery(draft);
  // Keep the prefix if removing it would turn literal text into a control.
  if (delivery === "auto" && !parseMessageDelivery(text).explicit) return text;
  return `/${delivery} ${text}`;
}

/** Mode changes and native commands need their own turn. The backend
 * decides whether an ordinary follow-up can steer at dispatch time. */
export function deliveryForTurn(
  { delivery, text }: ReturnType<typeof parseMessageDelivery>,
  mode: ChatMode,
): MessageDelivery {
  if (delivery === "auto" && (mode !== "default" || /^\/[\w.:-]+(?:\s|$)/.test(text))) {
    return "queue";
  }
  return delivery;
}
