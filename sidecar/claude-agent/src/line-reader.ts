// Newline-delimited framing for the host's stdin stream.
//
// Each chunk is searched once for line ends, so a long line arriving in many
// chunks costs linear time. Prompts carry inline base64 images, so the cap is
// a generous backstop against a runaway host rather than a payload limit.

export const MAX_STDIN_LINE_BYTES = 256 * 1024 * 1024;

export class LineTooLongError extends Error {
  constructor(readonly bytes: number) {
    super(`stdin line exceeds ${MAX_STDIN_LINE_BYTES} bytes`);
  }
}

export class LineSplitter {
  private readonly decoder = new TextDecoder();
  private parts: Uint8Array[] = [];
  private pendingBytes = 0;

  constructor(private readonly maxLineBytes = MAX_STDIN_LINE_BYTES) {}

  /** Return the lines completed by `chunk`, without their `\n`. */
  push(chunk: Uint8Array): string[] {
    const lines: string[] = [];
    let start = 0;
    let nl = chunk.indexOf(0x0a);
    while (nl !== -1) {
      this.append(chunk.subarray(start, nl));
      lines.push(this.take());
      start = nl + 1;
      nl = chunk.indexOf(0x0a, start);
    }
    this.append(chunk.subarray(start));
    return lines;
  }

  /** Return the final unterminated line, if any. */
  finish(): string {
    return this.take();
  }

  private append(bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    this.pendingBytes += bytes.length;
    if (this.pendingBytes > this.maxLineBytes) {
      throw new LineTooLongError(this.pendingBytes);
    }
    // Copy: the stream may reuse the chunk's backing buffer.
    this.parts.push(bytes.slice());
  }

  private take(): string {
    const parts = this.parts;
    if (parts.length === 0) return "";
    const bytes =
      parts.length === 1 ? parts[0]! : Buffer.concat(parts, this.pendingBytes);
    this.parts = [];
    this.pendingBytes = 0;
    return this.decoder.decode(bytes);
  }
}
