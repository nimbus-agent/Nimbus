/**
 * Bun's `db.query()` caches at most `Database.MAX_QUERY_CACHE_SIZE` (20) distinct statements per
 * connection. Past that it returns an UNCACHED statement: in effect a bare `db.prepare()`, which
 * `db.close()` does not finalize. While one is alive, `close()` silently leaves the file open
 * (`close(true)` throws "database is locked"), so on Windows deleting or moving the database
 * fails `EBUSY` until a garbage collection happens to free it. The schema migrations alone run
 * far more than 20 distinct queries, so every index connection crossed the limit.
 *
 * The limit is raised, once per realm, to a size above every distinct query the gateway runs, so
 * each `db.query()` statement stays cached and `close()` finalizes it. It stays bounded: SQL text
 * built at run time (an interpolated identifier or `IN (...)` length) cannot grow one connection's
 * cache without limit; past the bound Bun's old behaviour returns.
 */

/** Per connection. The gateway has about 750 `db.query()` call sites (2026-11-30). */
export const QUERY_CACHE_SIZE = 4096;

export type QueryCacheLimit = { MAX_QUERY_CACHE_SIZE: number };

/**
 * Raises `target`'s `db.query()` cache limit (the realm's `Database` class, passed by
 * `ensureFullSqlite`); never lowers one already set higher.
 */
export function raiseQueryCacheLimit(target: QueryCacheLimit): void {
  if (target.MAX_QUERY_CACHE_SIZE < QUERY_CACHE_SIZE)
    target.MAX_QUERY_CACHE_SIZE = QUERY_CACHE_SIZE;
}
