// Lets a sync run notice that the owner erased its service's rows while it was waiting on the network, so what it
// read before is not written back. The erasure bumps a counter; a run compares it with the one it started with.

const erasures = new Map<string, number>();

/** The rows this run would add to were erased after it began. It ends the run and is no failure. */
export class ErasedDuringRunError extends Error {
  constructor(serviceId: string) {
    super(`the data of ${serviceId} was erased while it was being read`);
    this.name = "ErasedDuringRunError";
  }
}

export function noteErasure(serviceId: string): void {
  erasures.set(serviceId, (erasures.get(serviceId) ?? 0) + 1);
}

/** Call it when a run begins; what it returns throws once the service's rows were erased since. */
export function watchErasure(serviceId: string): () => void {
  const atStart = erasures.get(serviceId);
  return () => {
    if (erasures.get(serviceId) !== atStart) throw new ErasedDuringRunError(serviceId);
  };
}
