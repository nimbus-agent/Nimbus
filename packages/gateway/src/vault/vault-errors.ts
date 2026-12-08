import { unreadableItemMessage } from "./vault-recovery-messages.ts";

/** A keychain item exists but a different Nimbus build owns it (M1). Carries the key name only. */
export class VaultItemUnreadableError extends Error {
  readonly key: string;

  constructor(key: string) {
    super(unreadableItemMessage(key));
    this.name = "VaultItemUnreadableError";
    this.key = key;
  }
}
