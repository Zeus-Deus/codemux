import { describe, expect, test } from "bun:test";
import { LineSplitter, LineTooLongError } from "../src/line-reader.ts";

const bytes = (text: string) => new TextEncoder().encode(text);

function split(chunks: Uint8Array[], max?: number): string[] {
  const splitter = new LineSplitter(max);
  const lines = chunks.flatMap((chunk) => splitter.push(chunk));
  const rest = splitter.finish();
  return rest === "" ? lines : [...lines, rest];
}

describe("LineSplitter", () => {
  test("splits lines across arbitrary chunk boundaries", () => {
    const stream = bytes('{"a":"é"}\n\n{"b":2}\n{"c":3}');
    const expected = ['{"a":"é"}', "", '{"b":2}', '{"c":3}'];
    for (let at = 0; at <= stream.length; at++) {
      expect(split([stream.subarray(0, at), stream.subarray(at)])).toEqual(expected);
    }
    expect(split([...stream].map((b) => Uint8Array.of(b)))).toEqual(expected);
  });

  test("assembles a large line from many small chunks", () => {
    const line = "x".repeat(4 * 1024 * 1024);
    const stream = bytes(`${line}\n`);
    const chunks: Uint8Array[] = [];
    for (let at = 0; at < stream.length; at += 64) {
      chunks.push(stream.subarray(at, at + 64));
    }
    expect(split(chunks)).toEqual([line]);
  });

  test("rejects a line over the cap", () => {
    const splitter = new LineSplitter(8);
    expect(splitter.push(bytes("12345678\n"))).toEqual(["12345678"]);
    splitter.push(bytes("1234"));
    expect(() => splitter.push(bytes("56789"))).toThrow(LineTooLongError);
  });
});
