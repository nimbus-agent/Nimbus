/** Runs `work` over `items` strictly one after another; the first failure stops the rest. */
export function inOrder<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  return items.reduce<Promise<R[]>>(async (before, item) => {
    const done = await before;
    done.push(await work(item));
    return done;
  }, Promise.resolve([]));
}
