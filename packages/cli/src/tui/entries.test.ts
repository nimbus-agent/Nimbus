import { expect, test } from "bun:test";

import { placeOf } from "./entries.ts";

test.each([
  [true, "on this computer"],
  [false, "remote"],
  [undefined, undefined],
])("a model whose isLocal is %p runs %p: an unknown place is not guessed", (isLocal, place) => {
  expect(placeOf({ name: "m", isLocal })).toBe(place);
});
