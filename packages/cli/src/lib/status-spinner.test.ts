import { describe, expect, test } from "bun:test";
import { type StatusSpinner, statusSpinner } from "./status-spinner.ts";

const fakeSpinner = (): StatusSpinner => ({ start() {}, message() {}, stop() {} });

describe("statusSpinner", () => {
  test("a terminal gets clack's spinner", () => {
    const made = fakeSpinner();
    expect(
      statusSpinner(
        { stdin: true, stdout: true },
        () => {},
        () => made,
      ),
    ).toBe(made);
  });

  test("off a terminal it prints start and stop, drops progress, and never builds the spinner", () => {
    for (const tty of [
      { stdin: false, stdout: true },
      { stdin: true, stdout: false },
      { stdin: false, stdout: false },
    ]) {
      const lines: string[] = [];
      const s = statusSpinner(
        tty,
        (l) => lines.push(l),
        () => {
          throw new Error("the spinner reads stdin");
        },
      );
      s.start("Stopping Gateway");
      s.message("Waiting (3s)");
      s.stop("Gateway stopped");
      expect(lines).toEqual(["Stopping Gateway", "Gateway stopped"]);
    }
  });
});
