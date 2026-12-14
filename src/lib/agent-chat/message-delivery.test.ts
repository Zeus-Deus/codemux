import { describe, expect, it } from "vitest";
import { deliveryForTurn, parseMessageDelivery, withMessageDelivery } from "./message-delivery";

describe("message delivery commands", () => {
  it.each(["auto", "queue", "steer", "interrupt"])("strips only the leading /%s control", (delivery) => {
    expect(parseMessageDelivery(` /${delivery.toUpperCase()}\nkeep /queue literal`)).toEqual({ delivery, text: "keep /queue literal", explicit: true });
    expect(parseMessageDelivery(`/${delivery}`)).toEqual({ delivery, text: "", explicit: true });
  });
  it.each(["/steering text", "/queue/file", "explain /steer", "`/interrupt` example"])("preserves literal content %s", (text) => {
    expect(parseMessageDelivery(text)).toEqual({ delivery: "auto", text, explicit: false });
  });
  it("returns to Auto without activating a nested control", () => {
    expect(withMessageDelivery("/queue next idea", "auto")).toBe("next idea");
    expect(parseMessageDelivery(withMessageDelivery("/queue /interrupt example", "auto")))
      .toMatchObject({ delivery: "auto", text: "/interrupt example" });
  });
  it("keeps turn-specific modes and commands out of automatic steering", () => {
    for (const mode of ["ask", "plan", "debug"] as const) {
      expect(deliveryForTurn(parseMessageDelivery("Follow up"), mode)).toBe("queue");
    }
    expect(deliveryForTurn(parseMessageDelivery("/review changes"), "default")).toBe("queue");
    expect(deliveryForTurn(parseMessageDelivery("/src/main.ts changed"), "default")).toBe("auto");
    expect(deliveryForTurn(parseMessageDelivery("/interrupt /review changes"), "default")).toBe("interrupt");
  });
  it("switches delivery without nesting commands or changing the body", () => {
    expect(withMessageDelivery("/queue keep /steer literal", "steer")).toBe("/steer keep /steer literal");
  });
});
