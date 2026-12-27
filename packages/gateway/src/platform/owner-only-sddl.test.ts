import { describe, expect, test } from "bun:test";

import { isOwnerOnlySddl, ownerInSddl, ownerOnlySddl } from "./owner-only-sddl.ts";

const SID = "S-1-5-21-1111111111-2222222222-3333333333-1001";

describe("isOwnerOnlySddl (every platform)", () => {
  test("accepts the owner-only forms", () => {
    expect(isOwnerOnlySddl(ownerOnlySddl(SID), SID)).toBe(true);
    expect(isOwnerOnlySddl(`O:${SID}D:PAI(A;;FA;;;${SID})`, SID)).toBe(true);
    expect(isOwnerOnlySddl(`O:${SID}D:P(A;;0x1f01ff;;;${SID})`, SID)).toBe(true);
  });

  test("refuses everything else", () => {
    const other = "S-1-5-21-1111111111-2222222222-3333333333-1002";
    for (const bad of [
      `O:${SID}D:(A;;FA;;;${SID})`, // not protected: inherits
      `O:${SID}D:P(A;;FA;;;${SID})(A;;FR;;;${other})`, // a second ACE
      `O:${SID}D:P(D;;FA;;;${other})(A;;FA;;;${SID})`, // a deny ACE
      `O:${SID}D:P(A;ID;FA;;;${SID})`, // an inherited ACE
      `O:${other}D:P(A;;FA;;;${SID})`, // another owner
      `O:${SID}D:P(A;;FA;;;${other})`, // grants someone else
      `O:${SID}D:P(A;;FR;;;${SID})`, // a different mask
      `O:BAD:P(A;;FA;;;${SID})`,
      "",
    ]) {
      expect(isOwnerOnlySddl(bad, SID)).toBe(false);
    }
  });
});

describe("isOwnerOnlySddl — well-known accounts print as SDDL aliases", () => {
  test("LocalSystem (S-1-5-18) is accepted as SY", () => {
    expect(isOwnerOnlySddl("O:SYD:P(A;;FA;;;SY)", "S-1-5-18")).toBe(true);
  });
  test("LocalService and NetworkService are accepted as LS and NS", () => {
    expect(isOwnerOnlySddl("O:LSD:P(A;;FA;;;LS)", "S-1-5-19")).toBe(true);
    expect(isOwnerOnlySddl("O:NSD:P(A;;FA;;;NS)", "S-1-5-20")).toBe(true);
  });
  test("the built-in Administrator (RID 500) is accepted as LA, and the full SID still works", () => {
    const admin = "S-1-5-21-1111111111-2222222222-3333333333-500";
    expect(isOwnerOnlySddl("O:LAD:P(A;;FA;;;LA)", admin)).toBe(true);
    expect(isOwnerOnlySddl(ownerOnlySddl(admin), admin)).toBe(true);
  });
  test("an alias that is not the current account is refused", () => {
    expect(isOwnerOnlySddl("O:SYD:P(A;;FA;;;SY)", SID)).toBe(false);
    expect(isOwnerOnlySddl("O:LAD:P(A;;FA;;;LA)", SID)).toBe(false);
    expect(isOwnerOnlySddl(`O:SYD:P(A;;FA;;;${SID})`, SID)).toBe(false);
  });
});

describe("ownerInSddl (every platform)", () => {
  test("takes the owner as Windows prints it", () => {
    expect(ownerInSddl(`O:${SID}D:(A;;FA;;;SY)`)).toBe(SID);
    expect(ownerInSddl(`O:${SID}G:${SID}D:(A;;FA;;;SY)`)).toBe(SID);
    expect(ownerInSddl("O:BAD:(A;;FA;;;BA)(A;;FR;;;WD)")).toBe("BA");
    expect(ownerInSddl("O:SYG:SYD:P(A;;FA;;;SY)")).toBe("SY");
    expect(ownerInSddl("O:LAS:(ML;;NW;;;LW)")).toBe("LA");
  });

  test("finds none where the text has no owner", () => {
    for (const bad of ["", "D:P(A;;FA;;;SY)", "O:D:(A;;FA;;;SY)", "O:nobodyD:", `O:${SID}`]) {
      expect(ownerInSddl(bad)).toBeUndefined();
    }
  });
});
