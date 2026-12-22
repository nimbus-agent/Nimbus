import { requestUrlString } from "../../testing/bun-test-support.ts";

/** Route a fake fetch: participants requests first, then the records list. */
export function meetFetch(handlers: {
  records: (url: string) => Response;
  participants?: (url: string) => Response;
}): typeof fetch {
  return (async (input: string | URL | Request) => {
    const url = requestUrlString(input);
    if (url.includes("/participants")) {
      if (handlers.participants === undefined) {
        throw new Error(`unexpected participants fetch: ${url}`);
      }
      return handlers.participants(url);
    }
    if (url.includes("conferenceRecords")) {
      return handlers.records(url);
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;
}
