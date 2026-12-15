import { isRecord } from "@/lib/is-record";

export const LAZY_TOOL_RESULT_KEY = "__codemux_lazy_tool_result";

export interface LazyToolResultStub {
  row_id: number;
  bytes: number;
  preview: string;
  line_count: number;
  has_images: boolean;
  images?: { pointer: string; src?: string }[];
}

export interface LazyToolResultEnvelope {
  [LAZY_TOOL_RESULT_KEY]: LazyToolResultStub;
}

export function isLazyToolResultStub(
  content: unknown,
): content is LazyToolResultEnvelope {
  if (!isRecord(content)) return false;
  const stub = content[LAZY_TOOL_RESULT_KEY];
  if (!isRecord(stub)) return false;
  const imagesValid = stub.images === undefined || (
    Array.isArray(stub.images) && stub.images.every((image) =>
      isRecord(image) && typeof image.pointer === "string" && (
        image.src === undefined || (
          typeof image.src === "string" && /^(data:image\/|https?:\/\/)/i.test(image.src)
        )
      ),
    )
  );
  return (
    imagesValid &&
    typeof stub.has_images === "boolean" &&
    typeof stub.row_id === "number" &&
    typeof stub.bytes === "number" &&
    typeof stub.preview === "string" &&
    typeof stub.line_count === "number"
  );
}

export function lazyToolResultStub(
  content: unknown,
): LazyToolResultStub | null {
  return isLazyToolResultStub(content)
    ? content[LAZY_TOOL_RESULT_KEY]
    : null;
}

export function toolResultContentFromPayload(payload: string): unknown {
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.type !== "item_completed") return null;
  const item = value.item;
  if (!isRecord(item) || item.kind !== "tool_result") return null;
  return item.content ?? null;
}

export function formatLazyBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
