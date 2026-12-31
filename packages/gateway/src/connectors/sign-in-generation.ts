/**
 * How often each connector's credential was replaced or removed since the gateway started. The executor reads it when
 * it begins to ask about an action and again after the answer: what a person approved for one account must not go to
 * another. No imports: both sides depend on this and on nothing.
 */
const generations = new Map<string, number>();

export function signInGeneration(service: string): number {
  return generations.get(service) ?? 0;
}

/** Called for every new and every removed credential, with all the connectors that use it. */
export function noteSignInChanged(services: readonly string[]): void {
  for (const service of services) generations.set(service, signInGeneration(service) + 1);
}
