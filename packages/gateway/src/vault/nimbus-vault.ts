// Type-only module: NO executable runtime logic. It is exact-path-excluded from the coverage floor
// in scripts/coverage-floor/exclusions.ts (a type-only file emits no SF: lcov record). Adding runtime
// logic here would silently bypass the floor — put runtime logic in a separate, covered module.
export interface VaultReader {
  get(key: string): Promise<string | null>;
}

export interface VaultWriter {
  set(key: string, value: string): Promise<void>;
}

export interface VaultDeleter {
  delete(key: string): Promise<void>;
}

export interface VaultLister {
  listKeys(prefix?: string): Promise<string[]>;
}

/**
 * What a read of a key WOULD give, without returning its value: `unreadable` means the item exists
 * but a different build owns it; `locked` means the keychain would not answer.
 */
export type VaultProbe = "readable" | "absent" | "unreadable" | "locked";

export interface NimbusVault extends VaultReader, VaultWriter, VaultDeleter, VaultLister {
  /** macOS keychain only: classify `key` without its secret entering the JS heap. */
  probeReadable?(key: string): Promise<VaultProbe>;
  /**
   * Linux only: true when the keyring answered that it has no such item. `get` gives `null` for a
   * failed lookup too, and this tells the two apart.
   */
  holdsNothing?(key: string): Promise<boolean>;
}
