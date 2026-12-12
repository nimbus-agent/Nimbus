import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../src/ipc/client");

import { profileListMock } from "../../src/ipc/__mocks__/client";
import { refreshProfileList } from "../../src/lib/profile-list";
import { useNimbusStore } from "../../src/store";

function deferred<T>() {
  let resolve: (v: T) => void = () => {};
  let reject: (e: unknown) => void = () => {};
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

type List = { profiles: { name: string; active: boolean }[]; active: string | null };

beforeEach(() => {
  profileListMock.mockReset();
  useNimbusStore.setState({ active: null, profiles: [], lastFetchAt: null });
});

// CodeRabbit on #2412: two overlapping reads (a connect and a `profile://switched`) are answered
// by request id, not in order; the earlier reply landing last put back the old profile name.
describe("refreshProfileList", () => {
  it("commits only the latest read when replies arrive out of order", async () => {
    const first = deferred<List>();
    const second = deferred<List>();
    profileListMock.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    const a = refreshProfileList();
    const b = refreshProfileList();
    second.resolve({ profiles: [{ name: "personal", active: true }], active: "personal" });
    await b;
    first.resolve({ profiles: [{ name: "work", active: true }], active: "work" });
    await a;
    expect(useNimbusStore.getState().active).toBe("personal");
  });

  it("rejects for the latest read only; an earlier read's failure is dropped", async () => {
    const first = deferred<List>();
    profileListMock
      .mockReturnValueOnce(first.promise)
      .mockResolvedValueOnce({ profiles: [], active: null });
    const a = refreshProfileList();
    await refreshProfileList();
    first.reject(new Error("ERR_GATEWAY_OFFLINE"));
    await expect(a).resolves.toBeUndefined();
    expect(useNimbusStore.getState().lastFetchAt).not.toBeNull();

    profileListMock.mockRejectedValueOnce(new Error("ERR_TIMEOUT"));
    await expect(refreshProfileList()).rejects.toThrow("ERR_TIMEOUT");
  });
});
