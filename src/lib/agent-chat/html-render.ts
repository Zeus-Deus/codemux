import { contrastRatio, normalizeColor, type ThemeDefinition } from "@/lib/themes";

import type { ToolCallItem } from "./types";
import { isRecord } from "@/lib/is-record";

export const HTML_RENDER_MIN_HEIGHT = 80;
export const HTML_RENDER_MAX_HEIGHT = 2000;
export const HTML_RENDER_INITIAL_HEIGHT = 320;

export interface HtmlRender {
  title: string;
  html: string;
  maxHeight: number | null;
}

const TOOL_NAME = /(?:^|__)codemux__html_render$/;

function toolCall(item: ToolCallItem): { name: string; args: unknown } {
  const input = item.input;
  if (
    (item.tool_name === "dynamicToolCall" || item.tool_name === "mcpToolCall") &&
    isRecord(input) &&
    typeof input.tool === "string"
  ) {
    let args = input.arguments;
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        args = null;
      }
    }
    return { name: input.tool, args };
  }
  return { name: item.tool_name, args: input };
}

export function isHtmlRenderTool(item: ToolCallItem): boolean {
  return TOOL_NAME.test(toolCall(item).name);
}

export function readHtmlRender(item: ToolCallItem): HtmlRender | null {
  const { name, args } = toolCall(item);
  if (!TOOL_NAME.test(name) || !isRecord(args)) return null;
  const { title, html, height } = args;
  if (typeof html !== "string" || html.trim() === "") return null;
  return {
    title: typeof title === "string" && title.trim() ? title.trim() : "Visualization",
    html,
    maxHeight:
      typeof height === "number" && Number.isFinite(height)
        ? clampHtmlRenderHeight(height)
        : null,
  };
}

export function isInlineHtmlRender(item: ToolCallItem): boolean {
  if (item.status === "running") return item.approval_request_id == null && isHtmlRenderTool(item);
  return item.status === "done" && readHtmlRender(item) !== null;
}

export function clampHtmlRenderHeight(height: number): number {
  return Math.min(HTML_RENDER_MAX_HEIGHT, Math.max(HTML_RENDER_MIN_HEIGHT, Math.round(height)));
}

export interface HtmlRenderFonts {
  sans: string;
  mono: string;
}

export interface HtmlRenderTheme {
  scheme: "light" | "dark";
  variables: Record<string, string>;
}

const CHART_SLOTS = ["blue", "magenta", "green", "yellow", "cyan", "red"] as const;
const CHART_SERIES = 6;
const MIN_SERIES_DISTANCE = 48;

function rgb(value: string): [number, number, number] | null {
  const hex = normalizeColor(value);
  if (!hex) return null;
  return [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)) as [number, number, number];
}

function chartSeries(theme: ThemeDefinition): string[] {
  const series = [theme.roles.brandAccent];
  const taken = [rgb(theme.roles.brandAccent)];
  for (const slot of CHART_SLOTS) {
    if (series.length === CHART_SERIES) break;
    const color = theme.ansi[slot];
    const value = rgb(color);
    const distinct = taken.every(
      (other) =>
        value === null ||
        other === null ||
        Math.hypot(value[0] - other[0], value[1] - other[1], value[2] - other[2]) >=
          MIN_SERIES_DISTANCE,
    );
    if (!distinct) continue;
    series.push(color);
    taken.push(value);
  }
  while (series.length < CHART_SERIES) series.push(series[series.length - 1]!);
  return series;
}

export function htmlRenderTheme(theme: ThemeDefinition, fonts: HtmlRenderFonts): HtmlRenderTheme {
  const { roles, ansi } = theme;
  const accentForeground =
    contrastRatio(roles.brandAccent, roles.background) >=
    contrastRatio(roles.brandAccent, roles.foreground)
      ? roles.background
      : roles.foreground;
  const variables: Record<string, string> = {
    "--background": roles.background,
    "--foreground": roles.foreground,
    "--muted": roles.muted,
    "--muted-foreground": roles.mutedForeground,
    "--card": roles.card,
    "--card-foreground": roles.cardForeground,
    "--popover": roles.popover,
    "--popover-foreground": roles.popoverForeground,
    "--secondary": roles.secondary,
    "--secondary-foreground": roles.secondaryForeground,
    "--border": roles.border,
    "--input": roles.input,
    "--ring": roles.ring,
    "--primary": roles.primary,
    "--primary-foreground": roles.primaryForeground,
    "--accent": roles.brandAccent,
    "--accent-foreground": accentForeground,
    "--destructive": ansi.red,
    "--success": ansi.green,
    "--warning": ansi.yellow,
    "--info": ansi.blue,
    "--radius": theme.radius ?? "0.625rem",
    "--font-sans": fonts.sans,
    "--font-mono": fonts.mono,
  };
  chartSeries(theme).forEach((color, index) => {
    variables[`--chart-${index + 1}`] = color;
  });
  return { scheme: theme.scheme, variables };
}

const HOST_CONTEXT_CHANGED = "ui/notifications/host-context-changed";
const SIZE_CHANGED = "ui/notifications/size-changed";
const OPEN_LINK = "ui/open-link";

export function htmlRenderThemeMessage(theme: HtmlRenderTheme) {
  return {
    jsonrpc: "2.0",
    method: HOST_CONTEXT_CHANGED,
    params: { theme: theme.scheme, styles: { variables: theme.variables } },
  } as const;
}

export function readHtmlRenderContentHeight(data: unknown): number | undefined {
  if (!isRecord(data) || data.jsonrpc !== "2.0" || data.method !== SIZE_CHANGED) return undefined;
  const height = isRecord(data.params) ? data.params.height : undefined;
  return typeof height === "number" && Number.isFinite(height) && height > 0 ? height : undefined;
}

export function readHtmlRenderLinkRequest(data: unknown): string | undefined {
  if (!isRecord(data) || data.jsonrpc !== "2.0" || data.method !== OPEN_LINK) return undefined;
  const url = isRecord(data.params) ? data.params.url : undefined;
  return typeof url === "string" && /^https?:\/\//i.test(url) ? url : undefined;
}

const BASE_CSS =
  "html{background:var(--background);color:var(--foreground);font-family:var(--font-sans);font-size:14px;line-height:1.5;-webkit-font-smoothing:antialiased;scrollbar-width:none}" +
  "html::-webkit-scrollbar{display:none}body{margin:0}code,kbd,pre,samp{font-family:var(--font-mono)}";

function themeCss(theme: HtmlRenderTheme): string {
  const declarations = Object.entries(theme.variables)
    .map(([name, value]) => `${name}:${value.replace(/[;{}<>]/g, "")};`)
    .join("");
  return `:root{color-scheme:${theme.scheme};${declarations}}${BASE_CSS}`;
}

const BOOTSTRAP_SCRIPT = `(function(){var s=document.getElementById("codemux-theme"),b=${JSON.stringify(BASE_CSS)};window.addEventListener("message",function(e){var d=e.data,p=d&&d.params;if(e.source!==window.parent||!d||d.jsonrpc!=="2.0"||d.method!==${JSON.stringify(HOST_CONTEXT_CHANGED)}||!p||!p.styles||!s)return;var v=p.styles.variables,c=":root{color-scheme:"+(p.theme==="light"?"light":"dark")+";";for(var k in v){if(/^--[a-z0-9-]+$/.test(k))c+=k+":"+String(v[k]).replace(/[;{}<>]/g,"")+";";}s.textContent=c+"}"+b;});document.addEventListener("click",function(e){var l=e.composedPath().find(function(t){return t&&t.matches&&t.matches("a[href]");}),u;if(!l)return;e.preventDefault();var r=l.getAttribute("href");if(r.charAt(0)==="#"){var i=r.slice(1),t;try{i=decodeURIComponent(i);}catch(x){}t=i?document.getElementById(i)||document.getElementsByName(i)[0]:document.documentElement;if(t)t.scrollIntoView();return;}try{u=new URL(r,document.baseURI);}catch(x){return;}if(/^https?:$/.test(u.protocol))window.parent.postMessage({jsonrpc:"2.0",method:${JSON.stringify(OPEN_LINK)},params:{url:u.href}},"*");},true);var h,z=function(){var r=document.documentElement,v=Math.ceil(r.scrollHeight>r.clientHeight?r.scrollHeight:r.getBoundingClientRect().height);if(v===h)return;h=v;window.parent.postMessage({jsonrpc:"2.0",method:${JSON.stringify(SIZE_CHANGED)},params:{height:v}},"*");};if(window.ResizeObserver){var o=new ResizeObserver(z);o.observe(document.documentElement);document.addEventListener("DOMContentLoaded",function(){if(document.body)o.observe(document.body);});}document.addEventListener("DOMContentLoaded",z);window.addEventListener("load",z);})();`;

function blankNonMarkup(html: string): string {
  return html.replace(
    /<!--[\s\S]*?(?:-->|$)|<(script|style|textarea|title|template|noscript)\b[\s\S]*?(?:<\/\1\s*>|$)/gi,
    (match) => " ".repeat(match.length),
  );
}

export function buildHtmlRenderDocument(html: string, theme: HtmlRenderTheme): string {
  const markup =
    (/<meta\s[^>]*charset/i.test(html.slice(0, 4096)) ? "" : '<meta charset="utf-8">') +
    '<meta name="referrer" content="no-referrer">' +
    `<style id="codemux-theme">${themeCss(theme)}</style><script>${BOOTSTRAP_SCRIPT}</script>`;
  const scan = blankNonMarkup(html);
  const head = /^\s*(?:<!doctype[^>]*>\s*)?(?:<html(?:\s[^>]*)?>\s*)?<head(?:\s[^>]*)?>/i.exec(scan);
  if (head) {
    const at = head[0].length;
    return html.slice(0, at) + markup + html.slice(at);
  }
  const root = /^\s*(?:<!doctype[^>]*>\s*)?<html(?:\s[^>]*)?>/i.exec(scan);
  if (root) {
    const at = root[0].length;
    return `${html.slice(0, at)}<head>${markup}</head>${html.slice(at)}`;
  }
  const doctype = /^\s*<!doctype[^>]*>/i.exec(html);
  if (doctype) {
    const at = doctype[0].length;
    return `${html.slice(0, at)}<head>${markup}</head>${html.slice(at)}`;
  }
  return `<!doctype html><head>${markup}</head>${html}`;
}
