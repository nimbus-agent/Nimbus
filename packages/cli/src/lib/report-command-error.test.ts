import { describe, expect, it } from "bun:test";
import { reportCommandError } from "./report-command-error.ts";

function sink(): { out: (s: string) => void; err: (s: string) => void; o: string[]; e: string[] } {
  const o: string[] = [];
  const e: string[] = [];
  return { out: (s) => o.push(s), err: (s) => e.push(s), o, e };
}

const upper = (s: string): string => s.toUpperCase();

describe("reportCommandError", () => {
  it("writes the message as a JSON document on stdout, untouched", () => {
    const s = sink();
    expect(reportCommandError(new Error("boom"), true, s, upper)).toBe(1);
    expect(s.o).toEqual(['{"error":"boom"}\n']);
    expect(s.e).toEqual([]);
  });

  it("writes the cleaned message on stderr otherwise, for a thrown value of any type", () => {
    const s = sink();
    expect(reportCommandError("socket closed", false, s, upper)).toBe(1);
    expect(s.e).toEqual(["SOCKET CLOSED\n"]);
    expect(s.o).toEqual([]);
  });
});
