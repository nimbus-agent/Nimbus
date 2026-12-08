import { expect, test } from "bun:test";

import { VaultItemUnreadableError } from "./vault-errors.ts";

test("M1 names the key and carries no value parameter", () => {
  const e = new VaultItemUnreadableError("github.pat");
  expect(e.message).toBe(
    'Vault read failed: the macOS keychain item "github.pat" was saved by a different Nimbus build, and this build is not allowed to read it. Store it again to replace it (nimbus vault set github.pat, or the sign-in command nimbus doctor names).',
  );
  expect(e.key).toBe("github.pat");
  expect(e.name).toBe("VaultItemUnreadableError");
  expect(e).toBeInstanceOf(Error);
  expect(VaultItemUnreadableError).toHaveLength(1);
});
