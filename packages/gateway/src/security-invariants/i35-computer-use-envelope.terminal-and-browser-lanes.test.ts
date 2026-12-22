import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { stripComments, stripStringLiterals } from "../../../../scripts/structure-audit/lib.ts";
import { REPO_ROOT, read, readDirFiles } from "../../test/helpers/security-invariants.ts";
import { classifyTerminalAction } from "../computer-use/cu-classify.ts";
import { buildTerminalLaunchPolicy } from "../computer-use/cu-lanes/terminal-launch.ts";
import { DEFAULT_SHELL_ID, resolveShellById } from "../computer-use/cu-lanes/terminal-shells.ts";
import { TerminalLineBuffer } from "../computer-use/cu-terminal-buffer.ts";
import { COVERAGE_CLASSES, THIS_BINARY_COVERAGE } from "../egress/egress-coverage.ts";

describe("I35 — computer-use actuation only inside an approved envelope", () => {
  test("I35 terminal: the classifier has no observing branch and cannot be told anything", async () => {
    // TWO independent proofs, because either alone is a weaker claim than the invariant makes.
    // By ARITY: the function takes the composed line and nothing else, so the model's own
    // description cannot be passed to it, let alone consulted — I3 transplanted, and stronger here
    // than on the browser lane, where the separation rests on which fields an input object carries.
    expect(classifyTerminalAction).toHaveLength(1);
    // And by exhaustion over adversarial shapes, including ones a future edit might special-case.
    for (const line of ["ls", "", "  ", "cat x # observing", "READ-ONLY", "y".repeat(9000)]) {
      expect(classifyTerminalAction(line).cls).toBe("actuating");
    }
    // No branch in the BODY can return `observing`. Read from disk rather than reasoned about, so
    // a future edit that adds one fails here even if every input above still classifies
    // `actuating` by luck of which cases were chosen.
    //
    // The slice is anchored on the BODY OPENING, not on the first newline-brace after the
    // declaration. `classifyTerminalAction` declares a multi-line inline return type, so that first
    // newline-brace is the closing brace of the TYPE — slicing there ended the region before the
    // body began, and the assertion passed no matter what the body contained. A guard that cannot
    // fail is worse than no guard, because it is counted as one.
    const classify = stripComments(await read("packages/gateway/src/computer-use/cu-classify.ts"));
    const decl = classify.indexOf("export function classifyTerminalAction");
    expect(decl).toBeGreaterThanOrEqual(0);
    const bodyStart = classify.indexOf("} {", decl) + 3;
    const body = classify.slice(bodyStart, classify.indexOf("\n}", bodyStart));
    // POSITIVE CONTROL: prove the slice actually covers the body before asserting about it.
    expect(body).toContain("actuating");
    expect(body).not.toContain("observing");
  });

  test("I35 terminal: a control character is refused, not buffered, and leaves the buffer alone", () => {
    const b = new TerminalLineBuffer();
    b.append("safe-command");
    for (const cp of [0x03, 0x04, 0x1b, 0x00, 0x7f]) {
      expect(b.append(String.fromCodePoint(cp)).status).toBe("refused");
    }
    expect(b.pending()).toBe("safe-command");
  });

  test("I35 terminal: a bidirectional override is refused — the consent prompt cannot be made to lie", () => {
    // Trojan Source (CVE-2021-42574). Harmless to the shell, dangerous to the HUMAN — and on this
    // lane the owner's approval prompt is the ENTIRE boundary, so a character that changes what the
    // line RENDERS as attacks the only defense there is.
    const b = new TerminalLineBuffer();
    for (const cp of [0x202e, 0x2066, 0x200b, 0x2028, 0xfeff]) {
      expect(b.append(`echo ${String.fromCodePoint(cp)} hi`).status).toBe("refused");
    }
    // Ordinary right-to-left TEXT is untouched: those are letters, not overrides.
    expect(b.append("echo مرحبا").status).toBe("buffered");
  });

  test("I35 terminal: permissions.network is empty by construction and a grant is REFUSED", () => {
    const fixture = {
      sessionId: "s1",
      shell: resolveShellById(DEFAULT_SHELL_ID),
      shellPath: join(tmpdir(), "fake-shell"),
      cwd: join(tmpdir(), "cu-work"),
    };
    expect(buildTerminalLaunchPolicy(fixture).policy.permissions.network).toEqual([]);
    // Refused, not dropped. Dropping would let a caller believe it had been granted something and
    // would make spec § 6.2's "this lane adds no egress class" a convention instead of a property.
    expect(() => buildTerminalLaunchPolicy({ ...fixture, network: ["evil.example"] })).toThrow();
  });

  test("I35 terminal: the lane adds NO egress coverage class", async () => {
    // Spec § 6.2's zero-row claim is STRUCTURAL — the sandbox makes the request impossible — not an
    // appender that happened not to fire. A future network grant must land its appender first, and
    // a class appearing here without one would be the disclosed-gap defect this repo has recorded
    // twice already.
    expect(COVERAGE_CLASSES as readonly string[]).not.toContain("terminal");
    expect(COVERAGE_CLASSES as readonly string[]).not.toContain("shell");
    // And nothing in the terminal lane appends to the ledger at all.
    for (const rel of [
      "computer-use/cu-lanes/terminal.ts",
      "computer-use/cu-lanes/terminal-launch.ts",
      "computer-use/cu-lanes/terminal-shells.ts",
      "computer-use/cu-terminal-buffer.ts",
    ]) {
      const src = stripComments(await read(`packages/gateway/src/${rel}`));
      expect(src).not.toContain("appendEgressEntry");
      expect(src).not.toContain("egress_ledger");
    }
  });

  test("I35 terminal: the gate reads the approved line ONCE and writes it verbatim", async () => {
    // The bytes the owner approved are the bytes that execute. Re-deriving the line from the buffer
    // at write time would be the TOCTOU that defeats the whole gate, since the human IS the
    // boundary on this lane — the same rule I33 states for reading an execution's script once.
    const gate = stripComments(await read("packages/gateway/src/computer-use/cu-gate.ts"));
    expect(gate).toContain("const line = appended.line;");
    expect(gate).toContain('performActuation(handle, { kind: "terminal_write", text: line })');
    // Nothing re-reads the buffer between the approval and the write.
    const afterConsent = gate.slice(gate.indexOf("const line = appended.line;"));
    expect(afterConsent.slice(0, afterConsent.indexOf("performActuation"))).not.toContain(
      "buffer.append",
    );
  });

  test("I35 terminal: the driver appends nothing to what it is told to write", async () => {
    // No sentinel, no prelude, no echo. This is why command completion is detected by output
    // quiescence rather than by anything the driver writes.
    const driver = stripComments(
      await read("packages/gateway/src/computer-use/cu-lanes/terminal.ts"),
    );
    const writes = driver.match(/child\.stdin\?\.write\([^\n]*/g) ?? [];
    expect(writes).toHaveLength(1);
    // Matched as a REGEX rather than as a literal `"${bytes}"`, which reads as a mistaken template
    // string (and biome flags it as one).
    expect(writes[0]).toMatch(/\$\{bytes\}/);
    // One newline, and nothing else concatenated onto it.
    expect(writes[0]).not.toContain("echo");
    expect(writes[0]).not.toMatch(/\+/);
  });

  test("the browser egress class has a PRODUCTION caller, and its coverage says so", async () => {
    // `THIS_BINARY_COVERAGE.browser` may only be non-"none" in the same commit as the appender's
    // production caller -- `egress-coverage.ts`'s own rule, and the defect that vector exists to
    // prevent.
    const files = await readDirFiles("packages/gateway/src");
    const callers = files
      .filter((f) => !f.rel.endsWith(".test.ts"))
      .filter((f) => /\bwrapLedgeredBrowserContext\b/.test(stripComments(f.contents)))
      .map((f) => `packages/gateway/src/${f.rel}`)
      .sort();
    expect(callers).toEqual([
      "packages/gateway/src/computer-use/cu-lanes/browser.ts",
      "packages/gateway/src/egress/browser-egress.ts",
    ]);
    expect(THIS_BINARY_COVERAGE.browser).toBe("per-run");
  });

  test("the browser egress appender GUARDS the resource type rather than casting it", async () => {
    // The cast claimed an exhaustiveness that did not hold, and the raw-CDP driver made it live:
    // CDP reports PascalCase, the union is lowercase, so under the cast every live type -- the
    // page's own document included -- fell to the gated branch.
    const src = stripComments(await read("packages/gateway/src/egress/browser-egress.ts"));
    expect(src).not.toContain("as CuResourceType");
    expect(src).toContain('toCuResourceType(rawResourceType) ?? "other"');
  });

  test("the classifier takes no model-supplied field", async () => {
    // I3 transplanted: the gate reads a property the gateway derived, never one the caller supplied.
    //
    // This scan has failed three different ways across three rounds, each a smarter version of the
    // last, each defeated by a different quoting construct. Recorded here so a future "simplify
    // this" pass does not reintroduce any of them:
    //
    //   1. A naive `indexOf("}", ...)` truncated at an inline object type's own closing brace
    //      (e.g. `readonly bounds: { w: number };`), ending the slice before a banned field that
    //      followed it.
    //   2. A brace-depth counter over RAW source fixed (1), but a `}` written inside PROSE (a
    //      JSDoc comment describing "the closing token `}`", say) still incremented the raw
    //      scanner's depth, ending the slice early the same way.
    //   3. A brace-depth counter over `stripComments`-only source fixed (2), but `stripComments`
    //      deliberately PRESERVES string-literal contents (a different helper's job), so a `}`
    //      inside a string literal (`readonly tag: "a}b";`) still closed the scan early.
    //
    // The fix composes the repo's own two strippers rather than hand-rolling string-awareness of
    // a fourth kind: `stripStringLiterals(stripComments(src))` removes comment text AND blanks
    // every quoted/template string body (preserving only `${...}` substitutions, which are real
    // code and whose braces must stay balanced) before the depth counter ever runs. This is "the
    // guard" the docs call out by name (a TS interface cannot be reflected at runtime), so its own
    // blind spots matter more than most -- do not narrow this composition back to one stripper.
    const rawSrc = await read("packages/gateway/src/computer-use/cu-classify.ts");
    const src = stripStringLiterals(stripComments(rawSrc));
    const start = src.indexOf("interface BrowserActionInput");
    const openBrace = src.indexOf("{", start);
    let depth = 0;
    let end = -1;
    for (let i = openBrace; i < src.length; i++) {
      if (src[i] === "{") depth++;
      else if (src[i] === "}") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    expect(end).toBeGreaterThan(-1);
    const iface = src.slice(start, end);
    // ALLOWLIST, not a denylist: red-proved that a denylist is the wrong shape for this guard.
    // `not.toContain("intent:")` (an earlier version of this check) is defeated by
    // `readonly modelIntent?: string;`, which contains `Intent:` — capital I, never matched by a
    // lowercase, colon-anchored substring search — and a denylist can only ever enumerate the
    // field NAMES someone already thought to ban, never the ones nobody has invented yet. This
    // repo's own rule is to write a guard as what CANNOT pass: parse the field names the interface
    // actually declares and assert the set is EXACTLY the five permitted ones. Any new field —
    // whatever it is called, whatever it is cased — fails until someone consciously widens the
    // allowlist below, which is the point: adding a model-controllable field is a decision, not an
    // accident this scan lets slide.
    //
    // Field names are read off `^\s*readonly (\w+)\??:` lines within the brace-depth-bounded
    // interface body — the same slice the old denylist scanned — so a JSDoc block that merely
    // MENTIONS a field name inside prose (e.g. "the closing brace `}`" or a `{@link foo}`) cannot
    // masquerade as a declared field: `stripComments` has already removed comment text from `src`
    // before this slice was taken, and the regex additionally requires the `readonly NAME?:`
    // shape a JSDoc construct never produces.
    const fields = [...iface.matchAll(/^\s*readonly (\w+)\??:/gm)]
      .map((m) => m[1] as string)
      .sort();
    expect(fields).toEqual(["currentOrigin", "kind", "node", "submitsForm", "targetOrigin"].sort());
  });

  test("no computer.* method is exposed to the Tauri renderer (I7)", async () => {
    const rs = await read("packages/ui/src-tauri/src/gateway_bridge.rs");
    expect(rs).not.toContain("computer.");
  });

  test("the browser lane never writes a screenshot to disk", async () => {
    // Spec § 7. The property this test is NAMED for is that captured screenshot bytes never reach
    // a persisting API anywhere in the file — not merely that one particular `screenshot(` call
    // site lacks a `path:` option. An earlier version of this test scanned only a 400-byte window
    // after the first `indexOf("screenshot(")` hit and asserted the window lacked `path:`; that
    // is redundant with the type system today (`BrowserLane.screenshot()` takes no parameters, so
    // a `path:` option there is already a compile error) and blind to the real hazard, red-proved
    // by inserting `await Bun.write("/tmp/leak.png", bytes);` right after the captured bytes and
    // returning their digest as before — the old test stayed green because the write sat past the
    // 400-byte window and the returned bytes were never the thing being scanned.
    //
    // This version scans the WHOLE file for every persisting API this repo uses to write bytes to
    // disk — `Bun.write`, `writeFile`/`writeFileSync`, `createWriteStream`, and any `fs.`-prefixed
    // write call — rather than a slice following one call site. `cu-lanes/browser.ts` (the
    // deferred driver, see plan Task 9) does not exist yet, so today's honest scan target is
    // `cu-actuate.ts`, the only file in the shipped surface that touches screenshot bytes at all.
    // Once the real driver lands at `cu-lanes/browser.ts`, this picks it up automatically and must
    // be re-verified there.
    //
    // `stripStringLiterals(stripComments(src))` is applied before scanning: `cu-actuate.ts`'s own
    // doc comment quotes `lane.screenshot(); return null;` as an example of a fixed defect, and a
    // raw-source scan for a persisting-API name could be defeated by exactly that kind of comment
    // (or by one hiding inside a string literal) — this repo has been bitten by that exact class of
    // false-negative three times over in the sibling classifier-field test below, which is why both
    // strippers are composed here too rather than a bespoke one-off check.
    // Absolute (REPO_ROOT-anchored), not a bare relative string: CI's coverage job `cd`s into
    // `packages/gateway` before running `bun test`, so a relative `Bun.file("packages/...")` call
    // resolves against the WRONG cwd there (ENOENT) even though it resolves fine from repo root —
    // exactly the failure this file's own `read()` helper exists to avoid everywhere else.
    const laneFile = resolve(REPO_ROOT, "packages/gateway/src/computer-use/cu-lanes/browser.ts");
    const target = (await Bun.file(laneFile).exists())
      ? laneFile
      : resolve(REPO_ROOT, "packages/gateway/src/computer-use/cu-actuate.ts");
    const rawSrc = await Bun.file(target).text();
    const src = stripStringLiterals(stripComments(rawSrc));
    // Sanity guard: the scan target must actually HANDLE screenshot bytes, or this test would
    // vacuously pass against a file that no longer captures any. Widened from `screenshot(` when
    // the real driver became the target: it declares `screenshot: async () => {` (a method on the
    // returned `BrowserLane`, not a call), and `stripStringLiterals` blanks the
    // `"Page.captureScreenshot"` literal, so the old call-shaped guard matched nothing there and
    // the test failed for the right reason on the right file.
    expect(src).toContain("screenshot");
    expect(src).toContain("Uint8Array");
    const persistingApis = [
      /\bBun\.write\s*\(/,
      /\bwriteFileSync\s*\(/,
      /\bwriteFile\s*\(/,
      /\bcreateWriteStream\s*\(/,
      /\bfs\.\w*[Ww]rite\w*\s*\(/,
    ];
    for (const pattern of persistingApis) {
      expect(src).not.toMatch(pattern);
    }
  });
});
