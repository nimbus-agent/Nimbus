/** Ends a response whose body nobody reads, so that its connection is free again. */
export async function dropBody(res: Response): Promise<void> {
  await res.body?.cancel().catch(() => undefined);
}
