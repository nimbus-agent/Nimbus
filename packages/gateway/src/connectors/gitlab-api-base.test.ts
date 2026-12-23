import { expect, test } from "bun:test";

import { GITLAB_DEFAULT_API_BASE, resolveGitlabApiBase } from "./gitlab-api-base.ts";

test.each([[null], [""], ["   "]])("no stored base (%p) means gitlab.com", (raw) => {
  expect(resolveGitlabApiBase(raw)).toBe(GITLAB_DEFAULT_API_BASE);
});

test.each([
  ["https://gitlab.example.com/api/v4", "https://gitlab.example.com/api/v4"],
  [" https://gitlab.example.com/api/v4/ ", "https://gitlab.example.com/api/v4"],
  ["http://localhost:8080/api/v4", "http://localhost:8080/api/v4"],
  ["http://127.0.0.1/api/v4", "http://127.0.0.1/api/v4"],
  ["http://[::1]:8080/api/v4", "http://[::1]:8080/api/v4"],
])("%s is usable", (raw, expected) => {
  expect(resolveGitlabApiBase(raw)).toBe(expected);
});

test.each([
  ["http://gitlab.example.com/api/v4"],
  ["HTTP://gitlab.example.com/api/v4"],
  ["http://192.168.1.20/api/v4"],
  ["http://localhost.example.com/api/v4"],
  ["http://localhost@gitlab.example.com/api/v4"],
  ["ftp://gitlab.example.com/api/v4"],
  ["gitlab.example.com/api/v4"],
])("%s is refused, never replaced by gitlab.com", (raw) => {
  expect(resolveGitlabApiBase(raw)).toBeNull();
});
