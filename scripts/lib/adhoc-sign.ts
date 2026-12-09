/**
 * The macOS ad hoc re-sign every build of the gateway and CLI gets right after its compile: the
 * release workflow (`.github/workflows/release.yml`), the desktop dev stage
 * (`scripts/desktop/stage-desktop-dev.ts`) and the local builds (`packages/gateway/compile-gateway.ts`,
 * `scripts/compile-cli.ts`). `bun build --compile` keeps bun's own signature, which is invalid once
 * the payload is embedded, and a binary so signed is refused its own keychain items in a later
 * process (macOS Vault recovery, Intel). Only the argv is built here; callers run it on darwin only.
 */

/** `codesign --force -s - --identifier <identifier> <path>`: the path last. */
export function adhocSignCommand(path: string, identifier: string): string[] {
  return ["codesign", "--force", "-s", "-", "--identifier", identifier, path];
}
