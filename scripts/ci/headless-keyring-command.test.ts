import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..", "..");
const read = (p: string): string => readFileSync(join(root, p), "utf8");
const cliPages = readdirSync(join(root, "docs/cli")).map((f) => `docs/cli/${f}`);

/** Read as text: importing the gateway module would pull the whole gateway into the scripts type check. */
function commandIn(p: string): string {
  const command = /HEADLESS_KEYRING_COMMAND = String\.raw`([^`]+)`/.exec(read(p))?.[1];
  if (command === undefined) throw new Error(`no HEADLESS_KEYRING_COMMAND in ${p}`);
  return command;
}
const cliCommand = commandIn("packages/cli/src/lib/headless-keyring.ts");
const gatewayCommand = commandIn("packages/gateway/src/platform/linux.ts");

describe("the headless keyring command", () => {
  test("is the same in the gateway and the CLI", () => {
    expect(cliCommand).toBe(gatewayCommand);
  });

  test.each(["packages/docs/src/content/docs/user-guide/install.mdx", "docs/cli/gateway.md"])(
    "is the one %s gives",
    (doc) => {
      expect(read(doc)).toContain(gatewayCommand);
    },
  );

  // `dbus-run-session -- ... nimbus start` ends its bus when `nimbus start` returns, so the gateway
  // it leaves running cannot reach the keyring.
  test("never wraps nimbus start in a session that ends with it", () => {
    for (const p of [
      "packages/docs/src/content/docs/user-guide/install.mdx",
      ...cliPages,
      "docs/cli-reference.md",
      "docs/README.md",
      "docs/install.md",
      "docs/everyday-use.md",
      "docs/build-from-source.md",
      "packages/cli/src/commands/doctor-core/vault-report.ts",
      "packages/cli/src/commands/doctor-fix-keyring.ts",
    ]) {
      expect(read(p)).not.toMatch(/dbus-run-session --[^`]{0,160}nimbus start/s);
    }
  });

  test("install-smoke runs the headless script on Linux, and a change to it triggers the run", () => {
    const wf = read(".github/workflows/install-smoke.yml");
    expect(wf).toContain('- "scripts/ci/headless-linux-smoke.sh"');
    expect(wf).toContain("bash /smoke.sh /stage");
  });
});
