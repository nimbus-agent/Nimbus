// I70: a compiled gateway must be able to verify a signature. Some Bun versions could not
// (oven-sh/bun#40559), and there every good attestation would read as a bad one. This compiles the
// gateway's own check of itself, with its recorded bundle and baked Sigstore roots, and runs it from
// another directory, on every PR leg, so all three systems answer.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { rmDirWithRetry } from "../../helpers/rm-dir-with-retry.ts";

const CAN_VERIFY = join(import.meta.dir, "..", "..", "..", "src", "sigstore", "can-verify.ts");
const tmp = mkdtempSync(join(tmpdir(), "nimbus-sigstore-"));
afterAll(() => {
  rmDirWithRetry(tmp); // Windows holds the program that just ran a moment longer
});

async function run(argv: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(argv, { cwd: tmp, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
}

test("a compiled binary verifies a real attestation", async () => {
  const main = join(tmp, "main.ts");
  const host = join(tmp, process.platform === "win32" ? "host.exe" : "host");
  writeFileSync(
    main,
    `import { canVerifySignatures } from ${JSON.stringify(CAN_VERIFY)};
console.log(canVerifySignatures() ? "verified" : "cannot verify");
`,
  );
  const build = await run(["bun", "build", "--compile", main, "--outfile", host]);
  expect({ code: build.code, stderr: build.code === 0 ? "" : build.stderr }).toEqual({
    code: 0,
    stderr: "",
  });
  expect(await run([host])).toEqual({ code: 0, stdout: "verified\n", stderr: "" });
}, 180_000);
