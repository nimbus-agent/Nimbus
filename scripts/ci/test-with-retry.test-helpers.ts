// Nested describes, a failing beforeAll (Bun reports it as an "(unnamed)" case with no line) and
// a name that needs entity decoding.
export const JUNIT_HOOKS = `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="3" assertions="1" failures="2" skipped="0" time="0.4956479">
  <testsuite name="f-beforeall.test.ts" file="f-beforeall.test.ts" tests="1" assertions="0" failures="1" skipped="0" time="0.0012612" hostname="">
    <testsuite name="suite with failing beforeAll" file="f-beforeall.test.ts" line="2" tests="1" assertions="0" failures="1" skipped="0" time="0" hostname="">
      <testcase name="(unnamed)" classname="suite with failing beforeAll" time="0.000179" file="f-beforeall.test.ts" assertions="0">
        <failure type="Error" message="beforeAll exploded">Error: beforeAll exploded&#10;</failure>
      </testcase>
    </testsuite>
  </testsuite>
  <testsuite name="i-nested.test.ts" file="i-nested.test.ts" tests="2" assertions="1" failures="1" skipped="0" time="0.000901" hostname="">
    <testsuite name="outer" file="i-nested.test.ts" line="2" tests="2" assertions="1" failures="1" skipped="0" time="0" hostname="">
      <testsuite name="inner &amp; &lt;x&gt;" file="i-nested.test.ts" line="2" tests="1" assertions="1" failures="1" skipped="0" time="0" hostname="">
        <testcase name="deep &quot;quoted&quot; fails" classname="inner &amp; &lt;x&gt; &gt; outer" time="0.000194" file="i-nested.test.ts" line="2" assertions="1">
          <failure type="AssertionError" message="expect(received).toBe(expected)">AssertionError</failure>
        </testcase>
      </testsuite>
      <testcase name="sibling passes" classname="outer" time="0.0001" file="i-nested.test.ts" line="3" assertions="0" />
    </testsuite>
  </testsuite>
</testsuites>
`;

export const LOG_CLEAN_FAILURES = `(fail) suite with failing beforeAll > (unnamed) [0.18ms]
(fail) outer > inner & <x> > deep "quoted" fails [0.19ms]

 1 pass
 2 fail
 1 expect() calls
Ran 3 tests across 2 files. [495.00ms]
`;
