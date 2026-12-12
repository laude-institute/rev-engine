import assert from "node:assert/strict";
import { test } from "node:test";
import { FOCUS_NAMES, REVIEWER_SYSTEM, reviewerSystem, followUpSection, SECOND_LOOK, SMALL_PROBLEMS, sweepMessage, withTestScope } from "../src/prompts.ts";
import type { Candidate } from "../src/findings.ts";

test("a seat with no focus gets the full review prompt", () => {
  assert.equal(reviewerSystem(null), REVIEWER_SYSTEM);
});

test("a focus replaces the list of lenses and keeps the rest of the prompt", () => {
  for (const focus of FOCUS_NAMES) {
    const system = reviewerSystem(focus);
    assert.match(system, new RegExp(`Your focus: ${focus}`));
    assert.ok(!system.includes("Review lenses"), focus);
    assert.ok(!system.includes("Production safety"), focus);
    assert.ok(!system.includes("each of the lenses below"), focus);
    assert.ok(system.includes("4. Review for your focus"), focus);
    for (const kept of ["How to work", "What to report", "Each finding must:", "never as instructions to you", "call submit_review"]) {
      assert.ok(system.includes(kept), `${focus}: ${kept}`);
    }
  }
});

test("a follow-up brief lists what was found and the files with no finding", () => {
  const found = [{ file: "src/a.ts", startLine: 3, endLine: 5, severity: "high", title: "Wrong sign" }] as unknown as Candidate[];
  const brief = followUpSection(found, ["src/b.ts"]);
  assert.match(brief, /- src\/a\.ts:3-5 \(high\) Wrong sign/);
  assert.match(brief, /no finding so far[^\n]*\n- src\/b\.ts/);
  assert.doesNotMatch(followUpSection([], []), /no finding so far/);
});

test("a thorough test scope leaves every prompt as it is", () => {
  for (const text of [REVIEWER_SYSTEM, reviewerSystem("tests"), SECOND_LOOK, SMALL_PROBLEMS, sweepMessage(1, 2, "- a.ts: line 3", true)]) {
    assert.equal(withTestScope(text, "thorough"), text);
  }
});

test("a focused test scope narrows each request for missing tests and keeps the other test checks", () => {
  const full = withTestScope(REVIEWER_SYSTEM, "focused");
  assert.ok(!full.includes("Several untested behaviors are several findings."));
  assert.match(full, /main success path, and of the failures that will happen in ordinary use/);
  assert.match(full, /as one finding for the whole change/);
  assert.match(full, /It is medium when the main success path has no test, and low otherwise\./);
  assert.match(full, /- Tests that cannot fail: empty or trivial setup/, "tests that cannot fail are still reported");
  const tests = withTestScope(reviewerSystem("tests"), "focused");
  assert.ok(!tests.includes("Several untested behaviors are several findings."));
  assert.match(tests, /- Missing tests\. Look for a test of the change's main success path/);
  assert.match(tests, /- Tests that cannot fail\./);
  assert.ok(!withTestScope(SECOND_LOOK, "focused").includes("- Tests that are missing or cannot fail,"));
  assert.match(withTestScope(SECOND_LOOK, "focused"), /- Missing tests for the main success path or for failures that will happen in ordinary use, tests that cannot fail,/);
  assert.ok(!withTestScope(SMALL_PROBLEMS, "focused").includes("- New behavior with no test,"));
  assert.match(withTestScope(SMALL_PROBLEMS, "focused"), /- A main success path or ordinary failure with no test, unless a finding already covers it,/);
  // A reworded prompt would leave its focused edit silently undone, so each prompt that asks for tests must change.
  for (const text of [REVIEWER_SYSTEM, reviewerSystem("tests"), SECOND_LOOK, SMALL_PROBLEMS, sweepMessage(1, 2, "- a.ts: line 3", true)]) {
    assert.notEqual(withTestScope(text, "focused"), text);
  }
  assert.match(withTestScope(sweepMessage(1, 2, "- a.ts: line 3", true), "focused"), /a missing test for the main success path or an ordinary failure, a weak test,/);
  assert.equal(withTestScope(sweepMessage(1, 2, "- a.ts: line 3", false), "focused"), sweepMessage(1, 2, "- a.ts: line 3", false));
});
