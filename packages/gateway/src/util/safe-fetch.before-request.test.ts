import { describe, expect, test } from "bun:test";
import { type SafeFetchDeps, safeFetch, safeFetchFollowing } from "./safe-fetch.ts";

type Step = string;

/** A resolver, a `fetch` and a hook that write down the order they run in. */
function recording(over: {
  answers?: Record<string, Response>;
  address?: (host: string) => string;
  onLookup?: () => void;
  onFetch?: () => void;
  hook?: (url: URL) => void;
}): { steps: Step[]; deps: SafeFetchDeps } {
  const steps: Step[] = [];
  const deps: SafeFetchDeps = {
    lookupFn: (async (host: string) => {
      steps.push(`lookup ${host}`);
      over.onLookup?.();
      return [{ address: over.address?.(host) ?? "93.184.216.34", family: 4 }];
    }) as never,
    fetchFn: (async (url: URL) => {
      steps.push(`fetch ${url.toString()}`);
      over.onFetch?.();
      return over.answers?.[url.toString()] ?? new Response("ok");
    }) as never,
    beforeRequest: (url) => {
      steps.push(`before ${url.toString()}`);
      over.hook?.(url);
    },
  };
  return { steps, deps };
}

const redirectTo = (location: string): Response =>
  new Response(null, { status: 302, headers: { location } });

describe("safeFetch — beforeRequest", () => {
  test("runs after the address checks and directly before the request", async () => {
    const { steps, deps } = recording({});
    await safeFetch("https://shares.example/a", undefined, deps);
    expect(steps).toEqual([
      "lookup shares.example",
      "before https://shares.example/a",
      "fetch https://shares.example/a",
    ]);
  });

  test("does not run for an address that is refused", async () => {
    const privateHost = recording({ address: () => "10.0.0.5" });
    await expect(
      safeFetch("https://sneaky.example/a", undefined, privateHost.deps),
    ).rejects.toThrow(/resolves to private/);
    expect(privateHost.steps).toEqual(["lookup sneaky.example"]);

    const badScheme = recording({});
    await expect(safeFetch("file:///etc/passwd", undefined, badScheme.deps)).rejects.toThrow(
      /scheme/,
    );
    expect(badScheme.steps).toEqual([]);
  });

  test("a throw from it stops the request and reaches the caller unchanged", async () => {
    const refusal = new Error("no line, no request");
    const { steps, deps } = recording({
      hook: () => {
        throw refusal;
      },
    });
    await expect(safeFetch("https://shares.example/a", undefined, deps)).rejects.toBe(refusal);
    expect(steps).toEqual(["lookup shares.example", "before https://shares.example/a"]);
  });

  test("a signal aborted during the name lookup stops it before the hook", async () => {
    const abort = new AbortController();
    const late = new Error("too late");
    const { steps, deps } = recording({ onLookup: () => abort.abort(late) });
    await expect(
      safeFetch("https://shares.example/a", { signal: abort.signal }, deps),
    ).rejects.toBe(late);
    expect(steps).toEqual(["lookup shares.example"]);
  });
});

describe("safeFetchFollowing — beforeRequest", () => {
  test("runs once for each hop, with the address of that hop", async () => {
    const { steps, deps } = recording({
      answers: { "https://a.example/1": redirectTo("https://b.example/2") },
    });
    await safeFetchFollowing("https://a.example/1", {}, deps);
    expect(steps.filter((s) => !s.startsWith("lookup"))).toEqual([
      "before https://a.example/1",
      "fetch https://a.example/1",
      "before https://b.example/2",
      "fetch https://b.example/2",
    ]);
  });

  test("a redirect to a private address is refused before the hook", async () => {
    const { steps, deps } = recording({
      answers: { "https://a.example/1": redirectTo("http://127.0.0.1:7475/v1/items") },
    });
    await expect(safeFetchFollowing("https://a.example/1", {}, deps)).rejects.toThrow(
      /loopback\/private/,
    );
    expect(steps.filter((s) => s.startsWith("before"))).toEqual(["before https://a.example/1"]);
  });

  test("a signal aborted between two hops stops the second one before the hook", async () => {
    const abort = new AbortController();
    const late = new Error("too late");
    const { steps, deps } = recording({
      answers: { "https://a.example/1": redirectTo("https://b.example/2") },
      onFetch: () => abort.abort(late),
    });
    await expect(
      safeFetchFollowing("https://a.example/1", { signal: abort.signal }, deps),
    ).rejects.toBe(late);
    expect(steps.filter((s) => s.startsWith("before"))).toEqual(["before https://a.example/1"]);
  });
});
