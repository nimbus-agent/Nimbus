import { expect, test } from "bun:test";
import { classifyAddress } from "./ip-address.ts";

// One list per class of spec § Address classification. Unparseable strings sit in LOCAL: the
// classifier fails closed.
const LOCAL = [
  "0.0.0.1",
  "127.0.0.1",
  "169.254.169.254",
  "224.0.0.1",
  "::",
  "::1",
  "fe80::1",
  "febf::1",
  "ff02::1",
  "fe80::1%eth0",
  "::1%lo",
  "2001:db8::1%eth0",
  "::7f00:1",
  "::127.0.0.1",
  "0:0:0:0:0:0:0:1",
  "0:0:0:0:0:ffff:7f00:1",
  "::ffff:127.0.0.1",
  "::ffff:7f00:1",
  "64:ff9b::7f00:1",
  "2002:7f00:1::",
  "not-an-address",
  "",
  "1.2.3",
  "::ffff:1.2.3",
];
const PRIVATE = [
  "10.0.0.1",
  "100.64.0.1",
  "100.127.255.255",
  "172.16.0.1",
  "172.31.255.255",
  "192.0.0.1",
  "192.0.2.1",
  "192.168.1.1",
  "198.18.0.1",
  "198.19.255.255",
  "198.51.100.1",
  "203.0.113.1",
  "240.0.0.1",
  "255.255.255.255",
  "fc00::1",
  "fd12::1",
  "fec0::1",
  "64:ff9b:1::1",
  "100::1",
  "2001:db8::1",
  "2001::1",
  "::ffff:10.0.0.1",
  "2002:0a00:0001::",
];
const PUBLIC = [
  "8.8.8.8",
  "100.63.255.255",
  "100.128.0.0",
  "172.15.255.255",
  "172.32.0.0",
  "198.17.255.255",
  "198.20.0.0",
  "223.255.255.255",
  "2606:4700::1111",
  "::ffff:8.8.8.8",
  "64:ff9b::808:808",
  "2002:0808:0808::",
  "2001:4860::8888",
];
test.each(LOCAL)("%s is local", (a) => expect(classifyAddress(a)).toBe("local"));
test.each(PRIVATE)("%s is private", (a) => expect(classifyAddress(a)).toBe("private"));
test.each(PUBLIC)("%s is public", (a) => expect(classifyAddress(a)).toBe("public"));
