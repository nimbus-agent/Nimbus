import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readStdinLine } from "./read-stdin-line.ts";

const originalTty = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");

function setTty(value: boolean): void {
  Object.defineProperty(process.stdin, "isTTY", { value, configurable: true, writable: true });
}

afterEach(() => {
  if (originalTty === undefined) Reflect.deleteProperty(process.stdin, "isTTY");
  else Object.defineProperty(process.stdin, "isTTY", originalTty);
});

describe("readStdinLine", () => {
  test("answers empty without reading when stdin is not a terminal", async () => {
    setTty(false);
    const read = spyOn(process.stdin, "read");
    try {
      expect(await readStdinLine()).toBe("");
      expect(read).not.toHaveBeenCalled();
    } finally {
      read.mockRestore();
    }
  });

  test("returns what is already buffered", async () => {
    setTty(true);
    const read = spyOn(process.stdin, "read").mockReturnValue(Buffer.from("y\n"));
    try {
      expect(await readStdinLine()).toBe("y\n");
    } finally {
      read.mockRestore();
    }
  });

  test("waits for the next chunk when nothing is buffered", async () => {
    setTty(true);
    const read = spyOn(process.stdin, "read").mockReturnValue(null);
    const events: unknown[] = [];
    const once = spyOn(process.stdin, "once").mockImplementation(
      (event: string | symbol, listener: (data: Buffer) => void) => {
        events.push(event);
        queueMicrotask(() => listener(Buffer.from("no\n")));
        return process.stdin;
      },
    );
    try {
      expect(await readStdinLine()).toBe("no\n");
      expect(events).toEqual(["data"]);
    } finally {
      once.mockRestore();
      read.mockRestore();
    }
  });
});
