import { useEffect, useRef, useState } from "react";
import { PLATES, readLastPlate, type Host, type LandingBackdropProps } from "@codemux/sdk";
import {
  ALPHA_STEPS,
  CELL_H,
  CELL_W,
  GLYPHS,
  LIGHT_STEPS,
  MAX_ALPHA,
  PULSE_S,
  buildField,
  computeFrame,
  decodeCell,
  isMoving,
  plateBox,
  setCalmZone,
  type Field,
  type Pulse,
} from "./field";

const ARTWORKS = [...new Set(PLATES.map((p) => p.src))];

export function pickBackdropArt(avoid: string | null, rand: number): string {
  const pool = ARTWORKS.filter((src) => src !== avoid);
  const from = pool.length > 0 ? pool : ARTWORKS;
  return from[Math.min(from.length - 1, Math.floor(rand * from.length))];
}

const REDUCE_QUERY = "(prefers-reduced-motion: reduce)";

export function reducedMotion(host: Host): boolean {
  const os = window.matchMedia?.(REDUCE_QUERY).matches ?? false;
  return host.reducedMotion() || os;
}

export function watchReducedMotion(host: Host, fn: (reduced: boolean) => void): () => void {
  let last = reducedMotion(host);
  const check = () => {
    const next = reducedMotion(host);
    if (next !== last) {
      last = next;
      fn(next);
    }
  };
  const offSetting = host.settings.subscribe("appearance.reduce_motion", check);
  const query = window.matchMedia?.(REDUCE_QUERY);
  query?.addEventListener?.("change", check);
  return () => {
    offSetting();
    query?.removeEventListener?.("change", check);
  };
}

const FRAME_MS = 1000 / 30;
const MAX_BACKING_PIXELS = 3_000_000;
const FONT = '500 10.5px "JetBrains Mono Variable", "JetBrains Mono", ui-monospace, monospace';

type Rgb = [number, number, number];

function toRgb(colour: string): Rgb {
  const probe = document.createElement("canvas");
  probe.width = 1;
  probe.height = 1;
  const g = probe.getContext("2d", { willReadFrequently: true });
  if (!g) return [128, 128, 128];
  g.fillStyle = "#000";
  g.fillStyle = colour;
  g.fillRect(0, 0, 1, 1);
  const [r, gr, b] = g.getImageData(0, 0, 1, 1).data;
  return [r, gr, b];
}

interface Atlas {
  canvas: HTMLCanvasElement;
  tileW: number;
  tileH: number;
}

function buildAtlas(scale: number, ink: Rgb, hi: Rgb): Atlas | null {
  const tileW = Math.ceil(CELL_W * scale);
  const tileH = Math.ceil(CELL_H * scale);
  const canvas = document.createElement("canvas");
  canvas.width = tileW * GLYPHS.length;
  canvas.height = tileH * (LIGHT_STEPS + 1);
  const g = canvas.getContext("2d", { willReadFrequently: true });
  if (!g) return null;
  g.scale(scale, scale);
  g.font = FONT;
  g.textAlign = "center";
  g.textBaseline = "middle";
  for (let s = 0; s <= LIGHT_STEPS; s++) {
    const k = s / LIGHT_STEPS;
    const mix = ink.map((v, j) => Math.round(v + (hi[j] - v) * k));
    g.fillStyle = `rgb(${mix[0]}, ${mix[1]}, ${mix[2]})`;
    for (let i = 0; i < GLYPHS.length; i++) {
      g.fillText(GLYPHS[i], (i * tileW) / scale + CELL_W / 2, (s * tileH) / scale + CELL_H / 2);
    }
  }
  return { canvas, tileW, tileH };
}

export function Backdrop({ onPulse, calmRect, onCalmChange, host }: LandingBackdropProps & { host: Host }) {
  const [src] = useState(() => pickBackdropArt(PLATES[readLastPlate()]?.src ?? null, Math.random()));
  const rootRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stillRef = useRef<HTMLImageElement>(null);
  const inkRef = useRef<HTMLSpanElement>(null);
  const hiRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const root = rootRef.current!;
    const canvas = canvasRef.current!;
    const still = stillRef.current!;
    // CPU-backed on purpose. The work per frame is a few hundred small image
    // copies, which a CPU canvas does cheaply, while a GPU canvas makes
    // WebKit spin up an accelerated drawing context and its resource cache
    // for one faint texture.
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return;
    let reduced = reducedMotion(host);
    const start = performance.now();
    let field: Field | null = null;
    let atlas: Atlas | null = null;
    let shown = new Uint16Array(0);
    let next = new Uint16Array(0);
    let pulses: { x: number; y: number; at: number }[] = [];
    let scale = 1;
    let raf = 0;
    let lastFrame = -Infinity;
    let disposed = false;
    let img: HTMLImageElement | null = null;
    let backingW = 0;
    let backingH = 0;
    let parked = false;
    let settleToken = 0;
    let stillUrl: string | null = null;
    let xs = new Int32Array(0);
    let ys = new Int32Array(0);

    const elapsed = (now: number) => (reduced ? Infinity : (now - start) / 1000);
    const livePulses = (now: number): Pulse[] =>
      pulses.map((p) => ({ x: p.x, y: p.y, age: (now - p.at) / 1000 }));

    const paint = (now: number, full: boolean) => {
      if (!field || !atlas) return;
      computeFrame(field, elapsed(now), livePulses(now), next);
      const { cols, active } = field;
      const { canvas: sheet, tileW, tileH } = atlas;
      if (full) ctx.clearRect(0, 0, canvas.width, canvas.height);
      for (let k = 0; k < active.length; k++) {
        const i = active[k];
        const code = next[i];
        if (!full && code === shown[i]) continue;
        const c = i % cols;
        const r = (i - c) / cols;
        const x = xs[c];
        const y = ys[r];
        const w = Math.min(xs[c + 1] - x, tileW);
        const h = Math.min(ys[r + 1] - y, tileH);
        if (!full) ctx.clearRect(x, y, xs[c + 1] - x, ys[r + 1] - y);
        if (code !== 0) {
          const { glyph, light, alpha } = decodeCell(code);
          ctx.globalAlpha = (alpha / ALPHA_STEPS) * MAX_ALPHA;
          ctx.drawImage(sheet, glyph * tileW, light * tileH, w, h, x, y, w, h);
        }
      }
      ctx.globalAlpha = 1;
      const swap = shown;
      shown = next;
      next = swap;
    };

    const present = (now: number) => {
      settleToken++;
      if (canvas.width !== backingW || canvas.height !== backingH) {
        canvas.width = backingW;
        canvas.height = backingH;
      }
      paint(now, true);
      if (parked) {
        canvas.hidden = false;
        still.hidden = true;
        parked = false;
      }
    };

    const settle = () => {
      const token = ++settleToken;
      canvas.toBlob((blob) => {
        if (!blob || disposed || token !== settleToken) return;
        const url = URL.createObjectURL(blob);
        still.src = url;
        still
          .decode()
          .catch(() => undefined)
          .then(() => {
            if (disposed || token !== settleToken) {
              URL.revokeObjectURL(url);
              return;
            }
            still.hidden = false;
            canvas.hidden = true;
            canvas.width = 0;
            canvas.height = 0;
            if (stillUrl) URL.revokeObjectURL(stillUrl);
            stillUrl = url;
            parked = true;
            atlas = null;
          });
      });
    };

    let colours: { ink: Rgb; hi: Rgb } | null = null;
    const ensureAtlas = () => {
      if (!atlas && colours) atlas = buildAtlas(scale, colours.ink, colours.hi);
      return atlas;
    };

    const tick = (now: number) => {
      raf = 0;
      if (disposed || !field || !ensureAtlas()) return;
      pulses = pulses.filter((p) => now - p.at < PULSE_S * 1000);
      const moving = isMoving(elapsed(now), livePulses(now));
      if (parked) {
        lastFrame = now;
        present(now);
      } else if (!moving || now - lastFrame >= FRAME_MS - 1) {
        lastFrame = now;
        paint(now, false);
      }
      if (moving) raf = requestAnimationFrame(tick);
      else settle();
    };
    const kick = () => {
      if (!raf && !disposed) {
        settleToken++;
        raf = requestAnimationFrame(tick);
      }
    };

    const localCalm = () => {
      const a = calmRect();
      if (!a) return null;
      const b = root.getBoundingClientRect();
      return { left: a.left - b.left, top: a.top - b.top, right: a.right - b.left, bottom: a.bottom - b.top };
    };

    const recolour = () => {
      if (!field || disposed) return;
      colours = {
        ink: toRgb(getComputedStyle(inkRef.current!).color),
        hi: toRgb(getComputedStyle(hiRef.current!).color),
      };
      atlas = buildAtlas(scale, colours.ink, colours.hi);
      present(performance.now());
      kick();
    };

    const layout = () => {
      if (disposed || !img) return;
      const rect = root.getBoundingClientRect();
      if (rect.width < 2 || rect.height < 2) return;
      const dpr = window.devicePixelRatio || 1;
      scale = Math.min(dpr, Math.sqrt(MAX_BACKING_PIXELS / (rect.width * rect.height)));
      backingW = Math.round(rect.width * scale);
      backingH = Math.round(rect.height * scale);
      const cols = Math.ceil(rect.width / CELL_W);
      const rows = Math.ceil(rect.height / CELL_H);
      const probe = document.createElement("canvas");
      probe.width = cols;
      probe.height = rows;
      const p = probe.getContext("2d", { willReadFrequently: true });
      if (!p) return;
      const box = plateBox(rect.width, rect.height);
      p.drawImage(img, box.x / CELL_W, box.y / CELL_H, box.size / CELL_W, box.size / CELL_H);
      const data = p.getImageData(0, 0, cols, rows).data;
      const alpha = new Uint8Array(cols * rows);
      for (let i = 0; i < alpha.length; i++) alpha[i] = data[i * 4 + 3];
      field = buildField(alpha, rect.width, rect.height);
      setCalmZone(field, localCalm());
      shown = new Uint16Array(field.cols * field.rows);
      next = new Uint16Array(field.cols * field.rows);
      xs = Int32Array.from({ length: field.cols + 1 }, (_, c) => Math.round(c * CELL_W * scale));
      ys = Int32Array.from({ length: field.rows + 1 }, (_, r) => Math.round(r * CELL_H * scale));
      recolour();
    };

    let lastCalm = "";
    const recalm = () => {
      if (!field) return;
      const calm = localCalm();
      const key = calm ? `${calm.left},${calm.top},${calm.right},${calm.bottom}` : "";
      if (key === lastCalm) return;
      lastCalm = key;
      setCalmZone(field, calm);
      kick();
    };

    const offPulse = onPulse((clientX, clientY) => {
      if (reduced) return;
      const rect = root.getBoundingClientRect();
      pulses.push({ x: clientX - rect.left, y: clientY - rect.top, at: performance.now() });
      kick();
    });
    const offCalm = onCalmChange(recalm);
    const offMotion = watchReducedMotion(host, (next) => {
      reduced = next;
      if (!reduced) return;
      pulses = [];
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      if (!parked) kick();
    });
    const ro = new ResizeObserver(layout);
    let themeRaf = 0;
    const offTheme = host.theme.subscribe(() => {
      cancelAnimationFrame(themeRaf);
      themeRaf = requestAnimationFrame(recolour);
    });

    const image = new Image();
    image.src = src;
    image
      .decode()
      .catch(() => undefined)
      .then(() => {
        if (disposed || !image.naturalWidth) return;
        img = image;
        ro.observe(root);
      });

    return () => {
      disposed = true;
      offPulse();
      offCalm();
      offMotion();
      offTheme();
      ro.disconnect();
      cancelAnimationFrame(themeRaf);
      if (raf) cancelAnimationFrame(raf);
      canvas.width = 0;
      canvas.height = 0;
      still.removeAttribute("src");
      if (stillUrl) URL.revokeObjectURL(stillUrl);
      atlas = null;
      field = null;
    };
  }, [src, onPulse, calmRect, onCalmChange, host]);

  return (
    <div ref={rootRef} data-thread-backdrop style={{ position: "absolute", inset: 0 }}>
      <canvas ref={canvasRef} style={{ position: "absolute", inset: 0, width: "100%", height: "100%" }} />
      <img
        ref={stillRef}
        hidden
        alt=""
        style={{ position: "absolute", inset: 0, width: "100%", height: "100%" }}
      />
      <span ref={inkRef} hidden style={{ color: `var(${host.theme.cssVar("mutedForeground")})` }} />
      <span ref={hiRef} hidden style={{ color: `var(${host.theme.cssVar("foreground")})` }} />
    </div>
  );
}
