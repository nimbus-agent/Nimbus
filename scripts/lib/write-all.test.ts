import { describe, expect, test } from "bun:test";
import { type WriteSome, writeAll } from "./write-all.ts";

/** A pipe that takes at most `room` bytes a call and is full (`EAGAIN`) every other call. */
function narrowPipe(room: number): { write: WriteSome; received: () => string; waits: number[] } {
  const got: number[] = [];
  let full = false;
  return {
    write: (_fd, bytes, offset, length) => {
      full = !full;
      if (full)
        throw Object.assign(new Error("resource temporarily unavailable"), { code: "EAGAIN" });
      const taken = Math.min(room, length);
      got.push(...bytes.subarray(offset, offset + taken));
      return taken;
    },
    received: () => new TextDecoder().decode(new Uint8Array(got)),
    waits: [],
  };
}

describe("writeAll", () => {
  test("delivers every byte through short writes and a full pipe", () => {
    const pipe = narrowPipe(3);
    writeAll("Ran 5 tests — done\n", 1, pipe.write, (ms) => pipe.waits.push(ms));
    expect(pipe.received()).toBe("Ran 5 tests — done\n");
    expect(pipe.waits.length).toBeGreaterThan(1);
  });

  test("writes bytes as given, to the descriptor asked for", () => {
    const seen: number[] = [];
    writeAll(new Uint8Array([1, 2, 3]), 2, (fd, _bytes, _offset, length) => {
      seen.push(fd, length);
      return length;
    });
    expect(seen).toEqual([2, 3]);
  });

  test("writes nothing for an empty string", () => {
    writeAll("", 1, () => {
      throw new Error("must not be called");
    });
  });

  test("passes on any error that is not a full pipe", () => {
    const broken: WriteSome = () => {
      throw Object.assign(new Error("broken pipe"), { code: "EPIPE" });
    };
    expect(() => writeAll("x", 1, broken)).toThrow("broken pipe");
  });
});
