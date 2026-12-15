import { useEffect, useState } from "react";
import QRCode from "qrcode";

export function useQrSvg(text: string | null): string | null {
  const [svg, setSvg] = useState<string | null>(null);

  useEffect(() => {
    if (!text) {
      setSvg(null);
      return;
    }
    let cancelled = false;
    QRCode.toString(text, {
      type: "svg",
      margin: 1,
      errorCorrectionLevel: "M",
      color: { dark: "#0a0a0a", light: "#ffffff" },
    })
      .then((out) => {
        if (!cancelled) setSvg(out);
      })
      .catch((err) => {
        console.error("[remote-access] QR render failed:", err);
        if (!cancelled) setSvg(null);
      });
    return () => {
      cancelled = true;
    };
  }, [text]);

  return svg;
}
