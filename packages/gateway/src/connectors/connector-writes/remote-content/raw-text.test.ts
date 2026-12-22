import { describe, expect, test } from "bun:test";

import { remoteContentIn } from "../remote-content.ts";

const refused = (html: string): boolean =>
  remoteContentIn("outlook-html", html, { tripwire: false });

describe("raw-text elements", () => {
  test("two in a row, each closed, are read one after the other", () => {
    expect(refused("<title>a</title><textarea>b</textarea><style>p{x:1}</style>")).toBe(false);
  });

  test("one inside another is refused", () => {
    expect(refused("<title><textarea>b</textarea></title>")).toBe(true);
    expect(refused("<textarea><script></script></textarea>")).toBe(true);
  });

  test("a closing tag that only HTML sees, inside a comment, does not close the element", () => {
    expect(refused("<title><!-- </title> -->")).toBe(true);
  });

  test("CSS behind a commented closing tag is still read", () => {
    expect(refused("<style><!-- </style> -->p{background:url(//a.example/x)}</style>")).toBe(true);
  });

  test("the style rule reads a style element's text through CDATA as well", () => {
    expect(refused("<style><![CDATA[@import 'x.css';]]></style>")).toBe(true);
  });
});
