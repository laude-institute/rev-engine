import assert from "node:assert/strict";
import { test } from "node:test";
import type { Candidate } from "../src/findings.ts";
import { assessMerge, MERGE_VERDICT_SYSTEM, mergeVerdictPrompt, parseMergeVerdict } from "../src/merge-verdict.ts";
import type { PriorDecisions } from "../src/prior.ts";
import type { Workspace } from "../src/tools.ts";

const finding = (title: string, severity = "medium", detail = "Detail."): Candidate =>
  ({ id: title, seat: "s1", file: "src/a.ts", startLine: 3, endLine: 5, severity, kind: "defect", title, detail, confidence: 0.8 }) as Candidate;

test("accepts a well-formed merge verdict and gives the blocking findings as positions", () => {
  assert.deepEqual(parseMergeVerdict({ verdict: "fix_first", summary: " The check is inverted. ", blocking: ["F3", "F1", "F3", "F9", "c1", 2] }, 3, "vendor/model"), {
    verdict: "fix_first", summary: "The check is inverted.", blocking: [0, 2], model: "vendor/model",
  });
  assert.deepEqual(parseMergeVerdict({ verdict: "not_safe", summary: "The migration fails on deploy.", blocking: ["F1"] }, 1, "m"), { verdict: "not_safe", summary: "The migration fails on deploy.", blocking: [0], model: "m" });
});

test("a ship_it holds the merge for nothing and gives no summary", () => {
  assert.deepEqual(parseMergeVerdict({ verdict: "ship_it", blocking: [] }, 2, "m"), { verdict: "ship_it", blocking: [], model: "m" });
  assert.deepEqual(parseMergeVerdict({ verdict: "ship_it", summary: "All optional.", blocking: ["F1"] }, 2, "m"), null);
  assert.equal(parseMergeVerdict({ verdict: "ship_it" }, 2, "m"), null);
});

test("rejects a verdict that is unknown, or holds the merge without a summary or a finding of the list", () => {
  assert.equal(parseMergeVerdict({ verdict: "hold", summary: "x", blocking: [] }, 1, "m"), null);
  assert.equal(parseMergeVerdict({ verdict: "fix_first", summary: "  ", blocking: ["F1"] }, 1, "m"), null);
  assert.equal(parseMergeVerdict({ verdict: "fix_first", summary: "Something is wrong.", blocking: [] }, 2, "m"), null);
  assert.equal(parseMergeVerdict({ verdict: "not_safe", summary: "Something is wrong.", blocking: ["F3"] }, 2, "m"), null);
  assert.equal(parseMergeVerdict({ verdict: "fix_first", summary: "Something is wrong." }, 2, "m"), null);
});

test("gives the merge verdict prompt the findings by id, the rules from base and the budget", () => {
  const prompt = mergeVerdictPrompt(
    { nwo: "owner/repo", number: 7, title: "Add a thing", body: "" }, new Map([["src/a.ts", [[1, 2]]]]), "diff --git a/src/a.ts b/src/a.ts",
    [{ path: "AGENTS.md", text: "Every change needs a test." }], [finding("Wrong sign", "high", "It subtracts."), finding("No test", "low", "x".repeat(2_000))], 9, 15,
  );
  assert.match(prompt, /owner\/repo#7/);
  assert.match(prompt, /15 turns and about 9 minutes/);
  assert.match(prompt, /<project_file path="AGENTS\.md">\nEvery change needs a test\./);
  assert.match(prompt, /<finding id="F1" file="src\/a\.ts" lines="3-5" severity="high" kind="defect">\nWrong sign\nIt subtracts\.\n<\/finding>/);
  assert.match(prompt, /<finding id="F2" [^>]*severity="low"[^>]*>\nNo test\nx{1500}\n\[detail cut here\]\n<\/finding>/);
  assert.match(prompt, /<diff>\ndiff --git a\/src\/a\.ts/);
});

test("the merge verdict prompt carries the earlier decisions, and is unchanged without them", () => {
  const prompt = (prior?: PriorDecisions | null) => mergeVerdictPrompt({ nwo: "o/r", number: 1, title: "T", body: "" }, new Map(), "", [], [finding("A")], 1, 1, prior);
  const plain = prompt();
  assert.equal(prompt(null), plain);
  assert.equal(prompt({ entries: [], omitted: 0, fit: [{ round: 1, verdict: "fits", text: "Agreed.", source: "x" }] }), plain);
  const decided = prompt({ entries: [{ id: "P1", file: "src/a.ts", title: "No unsubscribe link.", decision: "deferred", reason: "Next release.", round: 1, source: "x" }], omitted: 0 });
  assert.match(decided, /A finding decided as won't fix, deferred or wrong is settled\. Do not hold the merge for it/);
  assert.match(decided, /<earlier_decisions>\n- P1, src\/a\.ts, round 1: No unsubscribe link\. Decision: deferred\. Reason: Next release\.\n<\/earlier_decisions>/);
});

test("a review with no findings is given no verdict, and no model is asked", async () => {
  let calls = 0;
  const verdict = await assessMerge({
    chat: async () => { calls += 1; return { role: "assistant", content: "" }; }, model: "m", pr: { nwo: "o/r", number: 1, title: "", body: "" },
    changed: new Map(), diff: "", rules: [], findings: [], workspace: {} as Workspace, deadline: Date.now() + 600_000, maxTurns: 5, log: () => {},
  });
  assert.equal(verdict, null);
  assert.equal(calls, 0);
});

test("a change that widens access holds the merge, and access the party already has does not count", () => {
  const holds = MERGE_VERDICT_SYSTEM.slice(MERGE_VERDICT_SYSTEM.indexOf("has to be fixed before the merge when"), MERGE_VERDICT_SYSTEM.indexOf("Every other finding is optional"));
  assert.match(holds, /- The change widens who can read or change something: a new permission, grant, role or token scope; a relaxed access or row-level security check;/);
  assert.match(holds, /Access that the receiving party already has is not a widening\./);
});
