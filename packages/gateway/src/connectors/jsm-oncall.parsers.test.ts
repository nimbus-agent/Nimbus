import { expect, test } from "bun:test";
import { describeWithFetchRestore } from "./connector-sync-test-helpers.ts";
import { parseParticipants, parseSchedules, resolvePinnedNextUrl } from "./jsm-oncall.ts";
import { CID, OPS } from "./testing/jsm-oncall.test-helpers.ts";

describeWithFetchRestore("jsm oncall parsers", () => {
  test("parseSchedules accepts values, schedules, a bare list, counts unreadable entries, rejects junk", () => {
    expect(parseSchedules('{"values":[{"id":"a","name":"A"},{"x":1},5]}')).toEqual({
      schedules: [{ id: "a", name: "A" }],
      skipped: 2,
      next: null,
    });
    expect(parseSchedules('{"data":{"schedules":[{"id":"b"}]}}')).toEqual({
      schedules: [{ id: "b", name: "b" }],
      skipped: 0,
      next: null,
    });
    expect(parseSchedules('[{"id":"c","name":"C"}]')?.schedules).toEqual([{ id: "c", name: "C" }]);
    expect(parseSchedules('{"values":[{"name":"Primary"}]}')).toEqual({
      schedules: [],
      skipped: 1,
      next: null,
    });
    expect(parseSchedules("{}")).toBeNull();
    expect(parseSchedules("nope")).toBeNull();
  });

  test("parseSchedules reads links.next and rejects a malformed links block", () => {
    expect(parseSchedules('{"values":[],"links":{"next":"https://x/y"}}')?.next).toBe(
      "https://x/y",
    );
    expect(parseSchedules('{"values":[],"links":{"next":null}}')?.next).toBeNull();
    expect(parseSchedules('{"values":[],"links":{"next":5}}')).toBeNull();
    expect(parseSchedules('{"values":[],"links":"x"}')).toBeNull();
  });

  test("resolvePinnedNextUrl resolves Atlassian's relative /v1/ link against this cloud id's base", () => {
    expect(resolvePinnedNextUrl("/v1/schedules?offset=50&size=25", CID)).toBe(
      `${OPS}/schedules?offset=50&size=25`,
    );
    for (const bad of [
      "/v1/schedules/sch1/on-calls",
      "/v1/../../other/v1/schedules",
      "//evil.example/v1/schedules",
      "/v1/schedules#frag",
    ]) {
      expect(resolvePinnedNextUrl(bad, CID)).toBeNull();
    }
  });

  test("resolvePinnedNextUrl accepts only the fixed host, https, this cloud id and the schedules path", () => {
    const ok = `${OPS}/schedules?offset=50`;
    expect(resolvePinnedNextUrl(ok, CID)).toBe(ok);
    for (const bad of [
      `https://evil.example/jsm/ops/api/${CID}/v1/schedules`,
      `http://api.atlassian.com/jsm/ops/api/${CID}/v1/schedules`,
      `https://api.atlassian.com:8443/jsm/ops/api/${CID}/v1/schedules`,
      `https://u:p@api.atlassian.com/jsm/ops/api/${CID}/v1/schedules`,
      `https://api.atlassian.com.evil.example/jsm/ops/api/${CID}/v1/schedules`,
      `https://api.atlassian.com/jsm/ops/api/other-cloud/v1/schedules`,
      `https://api.atlassian.com/jsm/ops/api/${CID}/v1/schedules/sch1/on-calls`,
      "/jsm/ops/api/x",
      "not a url",
    ]) {
      expect(resolvePinnedNextUrl(bad, CID)).toBeNull();
    }
  });

  test("parseParticipants counts non-users and bad ids, and takes the first present key", () => {
    expect(parseParticipants("{}", ["onCallParticipants"])).toBeNull();
    expect(
      parseParticipants(
        JSON.stringify({
          result: {
            onCallParticipants: [
              { id: "u", name: "U", type: "USER" },
              { id: "bad id", type: "user" },
              { type: "user" },
              "x",
            ],
          },
        }),
        ["onCallParticipants"],
      ),
    ).toEqual({ users: [{ id: "u", name: "U" }], skipped: 3, unreadableUsers: 2 });
    expect(
      parseParticipants('{"nextOnCallParticipants":[{"id":"n","type":"user"}]}', [
        "nextOnCallParticipants",
        "onCallParticipants",
      ]),
    ).toEqual({ users: [{ id: "n", name: "n" }], skipped: 0, unreadableUsers: 0 });
  });

  test("a non-array participant field is a parse failure, at the top level and nested", () => {
    expect(
      parseParticipants('{"onCallParticipants":"invalid"}', ["onCallParticipants"]),
    ).toBeNull();
    expect(
      parseParticipants(
        '{"onCallParticipants":[{"id":"e","type":"escalation","onCallParticipants":"x"}]}',
        ["onCallParticipants"],
      ),
    ).toBeNull();
  });

  test("users nested in an escalation are indexed once each (on-call and next-on-call forms)", () => {
    const current = JSON.stringify({
      onCallParticipants: [
        {
          id: "esc1",
          type: "escalation",
          onCallParticipants: [
            { id: "u1", name: "One", type: "user" },
            { id: "t1", type: "team" },
          ],
        },
        { id: "u1", name: "One again", type: "user" },
        { id: "u2", name: "Two", type: "user" },
      ],
    });
    expect(parseParticipants(current, ["onCallParticipants"])).toEqual({
      users: [
        { id: "u1", name: "One" },
        { id: "u2", name: "Two" },
      ],
      skipped: 1,
      unreadableUsers: 0,
    });
    const next = JSON.stringify({
      nextOnCallParticipants: [
        {
          id: "esc1",
          type: "escalation",
          nextOnCallParticipants: [{ id: "u3", name: "Three", type: "user" }],
        },
      ],
    });
    expect(parseParticipants(next, ["nextOnCallParticipants", "onCallParticipants"])).toEqual({
      users: [{ id: "u3", name: "Three" }],
      skipped: 0,
      unreadableUsers: 0,
    });
  });

  test("nesting deeper than the bound is a parse failure", () => {
    let node: Record<string, unknown> = { id: "u", type: "user" };
    for (let i = 0; i < 8; i += 1) {
      node = { id: `e${String(i)}`, type: "escalation", onCallParticipants: [node] };
    }
    expect(
      parseParticipants(JSON.stringify({ onCallParticipants: [node] }), ["onCallParticipants"]),
    ).toBeNull();
  });
});
