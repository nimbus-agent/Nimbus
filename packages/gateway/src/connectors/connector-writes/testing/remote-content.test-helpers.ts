import { expect } from "bun:test";
import { type RemoteContentFormat, remoteContentIn } from "../remote-content.ts";

// Characters that must never appear literally in source: built from code points.
export const TAB = String.fromCodePoint(0x09);
export const LF = String.fromCodePoint(0x0a);
const VT = String.fromCodePoint(0x0b);
export const ZWSP = String.fromCodePoint(0x200b);
export const FULLWIDTH_COLON = String.fromCodePoint(0xff1a);
const FULLWIDTH_QUOTE = String.fromCodePoint(0xff02);
export const FULLWIDTH_BANG = String.fromCodePoint(0xff01);

/** Refused with the tripwire on; with `structural`, also refused with the tripwire off. */
export function expectRefused(
  format: RemoteContentFormat,
  text: string,
  structural: boolean,
): void {
  expect(remoteContentIn(format, text)).toBe(true);
  if (structural) expect(remoteContentIn(format, text, { tripwire: false })).toBe(true);
}

export function expectAllowed(format: RemoteContentFormat, text: string): void {
  expect(remoteContentIn(format, text)).toBe(false);
}

// ---------------------------------------------------------------------------------------------
// Shared HTML cases: Outlook HTML and Confluence storage (Review Focus 1, 2 and 3)
// ---------------------------------------------------------------------------------------------

/**
 * Tokenizer differentials (Review Focus 1). Each refused case uses a construct the R6 tripwire
 * cannot see (`<link href>`, `<base href>`, `<image href>`), so it is refused structurally, and
 * each has an allowed twin that differs only in the dangerous part.
 */
export const DIFFERENTIALS: readonly (readonly [string, string, string])[] = [
  ["a `>` in a double-quoted value", `<a title="x>"><link href=//h>`, `<a title="x>"><a href=//h>`],
  ['a `"` in a single-quoted value', `<a b='"'><base href=//h>`, `<a b='"'><a href=//h>`],
  ["VT is not whitespace", `<a b=${VT}"x><link href=//h>">`, `<a b=${VT}"x><a href=//h>">`],
  [
    "a fullwidth quote is not a quote",
    `<a b=${FULLWIDTH_QUOTE}c><link href=//h>${FULLWIDTH_QUOTE}>`,
    `<a b=${FULLWIDTH_QUOTE}c><a href=//h>${FULLWIDTH_QUOTE}>`,
  ],
  ["a split tag", "<im<link href=//h>g>", "<im<a href=x>g>"],
  ["a tag inside a tag", "<a <base href=//h>>", "<a <a href=//h>>"],
  ["a tag inside a quoted value", `<a title="<base href=//h>">`, `<a title="<b>">`],
  ["`/` as a separator", "<link/href=//h>", "<a/href=//h>"],
  ["upper case", "<LINK HREF=//h>", "<A HREF=//h>"],
  ["mixed case, no attributes", "<LiNk>", "<LiNe>"],
  [
    "whitespace and newlines inside the tag",
    `<link${LF}${TAB}href${LF}=${LF}"//h">`,
    `<a${LF}${TAB}href${LF}=${LF}"//h">`,
  ],
  ["an SVG image", "<svg><image href=//h/></svg>", "<svg><a href=//h/></svg>"],
  [
    "an SVG use (xlink:href)",
    `<svg><use xlink:href="//h#x"/></svg>`,
    `<svg><use xlink:href="#x"/></svg>`,
  ],
  ["a prefixed element", "<x:iframe></x:iframe>", "<x:div></x:div>"],
  ["an invisible character in the name", `<li${ZWSP}nk href=x>`, `<li${ZWSP}ne href=x>`],
];

// ---------------------------------------------------------------------------------------------
// Confluence storage (Review Focus 1, 2 and 4)
// ---------------------------------------------------------------------------------------------

export function macro(name: string, inner: string): string {
  return `<ac:structured-macro ac:name="${name}">${inner}</ac:structured-macro>`;
}

export function param(name: string, value: string): string {
  return `<ac:parameter ac:name="${name}">${value}</ac:parameter>`;
}
