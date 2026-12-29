// Replacing a whole sign-in: addresses and the secrets that belong to them. The Vault has no transaction
// over several keys, and a sync may read it at any moment, so the order is what keeps an old secret from
// ever standing beside a new address.

import type { NimbusVault } from "../vault/nimbus-vault.ts";
import type { ConnectorServiceId } from "./connector-catalog.ts";
import {
  type ConnectorSecretKeyOf,
  deleteConnectorSecret,
  readConnectorSecret,
  writeConnectorSecret,
} from "./connector-vault.ts";

type Values<S extends ConnectorServiceId> = Partial<Record<ConnectorSecretKeyOf<S>, string | null>>;

/** Every key of the sign-in; `null` means that nothing is stored under it. */
export type SignInValues<S extends ConnectorServiceId> = {
  readonly addresses: Values<S>;
  readonly secrets: Values<S>;
};

function entries<S extends ConnectorServiceId>(
  values: Values<S>,
): [ConnectorSecretKeyOf<S>, string | null][] {
  return Object.entries(values) as [ConnectorSecretKeyOf<S>, string | null][];
}

/**
 * Other secrets go first, then the addresses change, then the new secrets come. One change at a time: on
 * macOS each one rewrites a shared key index.
 */
async function change<S extends ConnectorServiceId>(
  vault: NimbusVault,
  service: S,
  to: SignInValues<S>,
): Promise<void> {
  const isOther = async (key: ConnectorSecretKeyOf<S>, value: string | null): Promise<boolean> =>
    (await readConnectorSecret(vault, service, key)) !== value;
  for (const [key, value] of entries(to.secrets)) {
    const stored = await readConnectorSecret(vault, service, key);
    if (stored !== null && stored !== value) await deleteConnectorSecret(vault, service, key);
  }
  for (const [key, value] of [...entries(to.addresses), ...entries(to.secrets)]) {
    if (!(await isOther(key, value))) continue;
    if (value === null) await deleteConnectorSecret(vault, service, key);
    else await writeConnectorSecret(vault, service, key, value);
  }
}

async function readAll<S extends ConnectorServiceId>(
  vault: NimbusVault,
  service: S,
  values: Values<S>,
): Promise<Values<S>> {
  const out: Values<S> = {};
  for (const [key] of entries(values)) out[key] = await readConnectorSecret(vault, service, key);
  return out;
}

const lastChange = new WeakMap<NimbusVault, Promise<void>>();

/**
 * All or nothing: when a change fails, what was stored before is put back, and the error is thrown on. Two
 * sign-ins at once are stored one after the other, so neither mixes with the other.
 */
export function replaceConnectorSecrets<S extends ConnectorServiceId>(
  vault: NimbusVault,
  service: S,
  next: SignInValues<S>,
): Promise<void> {
  const mine = (lastChange.get(vault) ?? Promise.resolve()).then(() =>
    replaceNow(vault, service, next),
  );
  lastChange.set(
    vault,
    mine.catch(() => undefined),
  );
  return mine;
}

async function replaceNow<S extends ConnectorServiceId>(
  vault: NimbusVault,
  service: S,
  next: SignInValues<S>,
): Promise<void> {
  const before: SignInValues<S> = {
    addresses: await readAll(vault, service, next.addresses),
    secrets: await readAll(vault, service, next.secrets),
  };
  try {
    await change(vault, service, next);
  } catch (err) {
    try {
      await change(vault, service, before);
    } catch {
      // It stops at the first step that fails, so an address that cannot be put back gets no old secret.
      // The first error is the one the owner must see.
    }
    throw err;
  }
}
