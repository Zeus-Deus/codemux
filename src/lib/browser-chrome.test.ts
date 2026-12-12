import { afterEach, expect, it } from "vitest";
import { syncBrowserChrome } from "./browser-chrome";

afterEach(() => {
  delete document.documentElement.dataset.browserClient;
  document.documentElement.style.backgroundColor = "";
  document.body.style.backgroundColor = "";
  document.head.querySelectorAll('meta[name="theme-color"]').forEach((m) => m.remove());
});

it("paints the status bar and overscroll in the palette background", () => {
  document.documentElement.dataset.browserClient = "true";
  document.head.innerHTML = '<meta name="theme-color" content="#0c0a09">';
  syncBrowserChrome("#fafaf9");
  expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content).toBe("#fafaf9");
  expect(document.documentElement.style.backgroundColor).toBe("rgb(250, 250, 249)");
  expect(document.body.style.backgroundColor).toBe("rgb(250, 250, 249)");
});

it("leaves the desktop WebView alone", () => {
  document.head.innerHTML = '<meta name="theme-color" content="#0c0a09">';
  syncBrowserChrome("#fafaf9");
  expect(document.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!.content).toBe("#0c0a09");
  expect(document.body.style.backgroundColor).toBe("");
});
