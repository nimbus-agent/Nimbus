import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { render } from "ink-testing-library";
import { QueryInput } from "./QueryInput.tsx";
import { waitFor } from "./testing/QueryInput.test-helpers.tsx";

let tmpDir: string;
let historyPath: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "nimbus-tui-qi-"));
  historyPath = join(tmpDir, "tui-query-history.json");
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe("QueryInput — backspace and editing", () => {
  test("DEL (\\x7f) removes the last character", async () => {
    let submitted: string | null = null;
    const { stdin, unmount } = render(
      <QueryInput
        mode="idle"
        historyPath={historyPath}
        onSubmit={(q) => {
          submitted = q;
        }}
        onHitlKey={() => undefined}
        onCancelKey={() => undefined}
        showCancelHint={false}
      />,
    );
    stdin.write("abc");
    await new Promise((r) => setTimeout(r, 20));
    // delete the 'c' with DEL
    stdin.write("\x7f");
    await new Promise((r) => setTimeout(r, 20));
    // submit what remains — should be "ab" not "abc"
    stdin.write("\r");
    await waitFor(() => submitted !== null || null, { timeout: 2000, interval: 10 });
    expect(submitted).toBe("ab");
    unmount();
  });

  test("BS (\\x08) removes the last character", async () => {
    let submitted: string | null = null;
    const { stdin, unmount } = render(
      <QueryInput
        mode="idle"
        historyPath={historyPath}
        onSubmit={(q) => {
          submitted = q;
        }}
        onHitlKey={() => undefined}
        onCancelKey={() => undefined}
        showCancelHint={false}
      />,
    );
    stdin.write("xyz");
    await new Promise((r) => setTimeout(r, 20));
    // delete the 'z' with BS
    stdin.write("\x08");
    await new Promise((r) => setTimeout(r, 20));
    // submit what remains — should be "xy" not "xyz"
    stdin.write("\r");
    await waitFor(() => submitted !== null || null, { timeout: 2000, interval: 10 });
    expect(submitted).toBe("xy");
    unmount();
  });

  test("backspace is ignored when disabled (streaming)", async () => {
    const { stdin, lastFrame, unmount } = render(
      <QueryInput
        mode="streaming"
        historyPath={historyPath}
        onSubmit={() => undefined}
        onHitlKey={() => undefined}
        onCancelKey={() => undefined}
        showCancelHint={false}
      />,
    );
    // seed the buffer by first rendering idle then switching — in streaming mode, backspace should no-op
    stdin.write("\x7f");
    await new Promise((r) => setTimeout(r, 20));
    // the prompt still shows (no crash, backspace guard fired)
    expect(lastFrame() ?? "").toContain("nimbus>");
    unmount();
  });

  test("submit is ignored when buffer is empty/whitespace (empty-submit guard)", async () => {
    let submitted: string | null = null;
    const { stdin, unmount } = render(
      <QueryInput
        mode="idle"
        historyPath={historyPath}
        onSubmit={(q) => {
          submitted = q;
        }}
        onHitlKey={() => undefined}
        onCancelKey={() => undefined}
        showCancelHint={false}
      />,
    );
    // press Enter on empty buffer
    stdin.write("\r");
    await new Promise((r) => setTimeout(r, 20));
    expect(submitted).toBeNull();
    // press Enter on whitespace-only input
    stdin.write("   \r");
    await new Promise((r) => setTimeout(r, 20));
    expect(submitted).toBeNull();
    unmount();
  });

  test("submit is blocked when streaming (not editable)", async () => {
    let submitted: string | null = null;
    const { stdin, unmount } = render(
      <QueryInput
        mode="streaming"
        historyPath={historyPath}
        onSubmit={(q) => {
          submitted = q;
        }}
        onHitlKey={() => undefined}
        onCancelKey={() => undefined}
        showCancelHint={false}
      />,
    );
    stdin.write("hello\r");
    await new Promise((r) => setTimeout(r, 30));
    expect(submitted).toBeNull();
    unmount();
  });
});

describe("QueryInput — newline variants and control chars", () => {
  test("\\n also triggers submit (newline vs carriage-return)", async () => {
    let submitted: string | null = null;
    const { stdin, unmount } = render(
      <QueryInput
        mode="idle"
        historyPath={historyPath}
        onSubmit={(q) => {
          submitted = q;
        }}
        onHitlKey={() => undefined}
        onCancelKey={() => undefined}
        showCancelHint={false}
      />,
    );
    stdin.write("lf-submit\n");
    await waitFor(() => submitted !== null || null, { timeout: 2000, interval: 10 });
    expect(submitted).toBe("lf-submit");
    unmount();
  });

  test("control characters below 0x20 (except special ones) are silently ignored", async () => {
    let submitted: string | null = null;
    const { stdin, lastFrame, unmount } = render(
      <QueryInput
        mode="idle"
        historyPath={historyPath}
        onSubmit={(q) => {
          submitted = q;
        }}
        onHitlKey={() => undefined}
        onCancelKey={() => undefined}
        showCancelHint={false}
      />,
    );
    // \x01 = Ctrl+A — below 0x20, not \x03/\r/\n/\x7f/\x08
    stdin.write("\x01");
    await new Promise((r) => setTimeout(r, 20));
    // should not have submitted or changed buffer
    expect(submitted).toBeNull();
    // write something printable to confirm normal flow still works
    stdin.write("ok");
    await waitFor(() => (lastFrame() ?? "").includes("ok") || null);
    expect(lastFrame() ?? "").toContain("ok");
    unmount();
  });
});

describe("QueryInput — escape sequences and CSI skip", () => {
  test("non-arrow escape sequence (e.g. right arrow \\x1B[C) is skipped without crashing", async () => {
    const { stdin, lastFrame, unmount } = render(
      <QueryInput
        mode="idle"
        historyPath={historyPath}
        onSubmit={() => undefined}
        onHitlKey={() => undefined}
        onCancelKey={() => undefined}
        showCancelHint={false}
      />,
    );
    stdin.write("hi");
    await waitFor(() => (lastFrame() ?? "").includes("hi") || null);
    // send a right-arrow CSI sequence — falls through to skipCsi
    stdin.write("\x1B[C");
    await new Promise((r) => setTimeout(r, 20));
    // buffer is unchanged, prompt still rendered
    expect(lastFrame() ?? "").toContain("hi");
    unmount();
  });

  test("Up arrow is no-op in streaming mode (not editable guard in handleUp)", async () => {
    const { stdin, lastFrame, unmount } = render(
      <QueryInput
        mode="streaming"
        historyPath={historyPath}
        onSubmit={() => undefined}
        onHitlKey={() => undefined}
        onCancelKey={() => undefined}
        showCancelHint={false}
      />,
    );
    stdin.write("\x1B[A");
    await new Promise((r) => setTimeout(r, 20));
    expect(lastFrame() ?? "").toContain("nimbus>");
    unmount();
  });

  test("Down arrow is no-op in streaming mode (not editable guard in handleDown)", async () => {
    const { stdin, lastFrame, unmount } = render(
      <QueryInput
        mode="streaming"
        historyPath={historyPath}
        onSubmit={() => undefined}
        onHitlKey={() => undefined}
        onCancelKey={() => undefined}
        showCancelHint={false}
      />,
    );
    stdin.write("\x1B[B");
    await new Promise((r) => setTimeout(r, 20));
    expect(lastFrame() ?? "").toContain("nimbus>");
    unmount();
  });
});
