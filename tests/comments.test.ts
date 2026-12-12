import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMergeVerdict } from "../src/merge-verdict.ts";
import { formatRecommendation, withDecision } from "../action/review-decision.ts";
import { readBaseReview } from "../action/recheck.ts";
import { textSimilarity } from "../src/findings.ts";
import { adviceFilesOf, buildAgentReview, buildReview, earlierComment, textSimilarity as actionSimilarity, recommendation as decide, commentBody, LEGACY_MARKER, MARKER, parseHunks, place, withoutLineComments, type Finding, type Severity } from "../action/comments.ts";

const recommendation = (...args: Parameters<typeof decide>) => formatRecommendation(decide(...args));

const DIFF = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -10,4 +10,6 @@ function a() {
 context
+added
+added
 context
@@ -40 +42 @@
-old
+new
diff --git a/gone.ts b/gone.ts
deleted file mode 100644
--- a/gone.ts
+++ /dev/null
@@ -1,2 +0,0 @@
-one
-two
`;

const finding = (file: string, start: number, end: number, severity: Severity = "high", title = "Title", detail = "Detail text."): Finding =>
  ({ file, start_line: start, end_line: end, severity, title, detail });
const base = { fit: null, hunks: parseHunks(DIFF), existing: [], head: "abcdef0123456789", model: "vendor/model", minSeverity: "medium" as Severity, maxComments: 10 };

test("records the lines at head that each hunk shows", () => {
  const hunks = parseHunks(DIFF);
  assert.deepEqual(hunks.get("src/a.ts"), [[10, 15], [42, 42]]);
  assert.equal(hunks.has("gone.ts"), false);
});

test("places a finding on the lines a hunk shows", () => {
  const hunks = parseHunks(DIFF);
  assert.deepEqual(place(finding("src/a.ts", 11, 12), hunks), { line: 12, startLine: 11 });
  assert.deepEqual(place(finding("src/a.ts", 42, 42), hunks), { line: 42, startLine: null });
  // A range that runs past the hunk is cut to the part the hunk shows.
  assert.deepEqual(place(finding("src/a.ts", 14, 30), hunks), { line: 15, startLine: 14 });
  assert.equal(place(finding("src/a.ts", 20, 30), hunks), null);
  assert.equal(place(finding("src/other.ts", 1, 1), hunks), null);
});

test("leads a comment with the severity and the title, and marks it", () => {
  assert.equal(commentBody(finding("a", 1, 1)), `**High severity. Title.**\n\nDetail text.\n\n${MARKER}`);
  assert.equal(commentBody(finding("a", 1, 1, "medium", "Only a title.", "")), `**Medium severity. Only a title.**\n\n${MARKER}`);
});

test("names the kind of every finding that has one", () => {
  assert.match(commentBody({ ...finding("a", 1, 1, "medium"), kind: "test" }), /^\*\*Medium severity, test coverage\. Title\.\*\*/);
  assert.match(commentBody({ ...finding("a", 1, 1, "medium"), kind: "defect" }), /^\*\*Medium severity, bug\. Title\.\*\*/);
  const parts = buildReview({ ...base, findings: [{ ...finding("src/a.ts", 42, 42, "low"), kind: "documentation" }] });
  assert.match(parts.body, /- Low severity, documentation, `src\/a\.ts:42`\./);
});

test("an earlier comment counts only on overlapping lines, in nearly the same words, in an open thread", () => {
  const raised = finding("src/a.ts", 11, 12, "medium", "The cache is never cleared", "Entries stay after the user logs out.");
  const earlier = [{ id: 7, path: "src/a.ts", line: 12, start_line: 11, body: commentBody(raised), html_url: "https://example.com/c7" }];
  assert.equal(earlierComment(raised, earlier)?.id, 7);
  assert.equal(earlierComment({ ...raised, start_line: 13, end_line: 14 }, earlier), null, "lines that do not overlap");
  assert.equal(earlierComment({ ...raised, file: "src/b.ts" }, earlier), null, "another file");
  assert.equal(earlierComment(finding("src/a.ts", 11, 12, "medium", "A retry loop never ends", "It retries forever on a 404."), earlier), null, "another problem on the same lines");
  assert.equal(earlierComment(raised, earlier, new Set([7])), null, "a resolved or decided thread is left to the verifier");
  // Comments by people, and comments whose code has since changed, do not count.
  assert.equal(earlierComment(raised, [{ path: "src/a.ts", line: 12, start_line: 11, body: "The cache is never cleared. Entries stay after the user logs out." }]), null);
  assert.equal(earlierComment(raised, [{ ...earlier[0]!, line: null }]), null);
});

test("an earlier comment with the legacy marker still counts as a repeat", () => {
  const raised = finding("src/a.ts", 11, 12, "medium", "The cache is never cleared", "Entries stay after the user logs out.");
  const body = commentBody(raised).replace(MARKER, LEGACY_MARKER);
  assert.ok(body.includes(LEGACY_MARKER) && !body.includes(MARKER));
  assert.equal(earlierComment(raised, [{ id: 7, path: "src/a.ts", line: 12, start_line: 11, body, html_url: "https://example.com/c7" }])?.id, 7);
});

test("a new problem on lines an earlier comment covered is posted, and a repeat is listed with a link", () => {
  const old = finding("src/a.ts", 11, 12, "medium", "A failure to load thread comments drops mention emails too", "When the thread comments fail to load, the mention emails for the reply are skipped as well.");
  const fresh = finding("src/a.ts", 11, 12, "medium", "One malformed mention anywhere in a thread drops every later email in that thread", "A single mention that does not parse throws, and every later reply in the thread sends no email.");
  const resolved = { id: 1, path: "src/a.ts", line: 12, start_line: 11, body: commentBody(old), html_url: "https://example.com/c1" };
  let parts = buildReview({ ...base, findings: [fresh], existing: [resolved], settled: new Set([1]) });
  assert.equal(parts.comments.length, 1, "a different problem in a resolved thread is posted");
  parts = buildReview({ ...base, findings: [fresh], existing: [resolved] });
  assert.equal(parts.comments.length, 1, "a different problem is posted even when the thread is open");

  const repeat = { ...old, detail: "If loading the thread comments fails, the reply's mention emails are skipped as well." };
  parts = buildReview({ ...base, findings: [repeat], existing: [resolved] });
  assert.equal(parts.comments.length, 0);
  assert.match(parts.body, /<summary>1 finding was not commented again because an earlier review's open comment on the same lines already raises it<\/summary>/);
  assert.match(parts.body, /A failure to load thread comments drops mention emails too\.\*\*.* Already raised in \[this comment\]\(https:\/\/example\.com\/c1\)\./);
});

test("the two copies of the word similarity agree", () => {
  const pairs = [
    ["The cache is never cleared", "Cache never cleared after logout"],
    ["A failure to load thread comments drops mention emails too", "One malformed mention anywhere in a thread drops every later email in that thread"],
    ["", "anything"],
    ["same_words here", "same_words here"],
  ] as const;
  for (const [a, b] of pairs) assert.equal(actionSimilarity(a, b), textSimilarity(a, b));
});

test("builds one review with line comments, a summary and the fit assessment", () => {
  const parts = buildReview({
    ...base,
    findings: [finding("src/a.ts", 11, 12), finding("src/a.ts", 42, 42), finding("src/a.ts", 100, 101, "medium", "Far away", "Not in the diff.")],
    fit: { verdict: "fits_with_concerns", summary: "It mostly belongs.", reasons: [{ point: "Adds a second cache.", source: "docs/design.md" }] },
    existing: [{ path: "src/a.ts", line: 42, start_line: null, body: commentBody(finding("src/a.ts", 42, 42)) }],
  });
  assert.deepEqual(parts.comments.map((comment) => [comment.path, comment.start_line, comment.line]), [["src/a.ts", 11, 12]]);
  assert.match(parts.body, /Reviewed commit abcdef0 with vendor\/model, by reading the code\. It did not run the code or look at the checks\./);
  assert.match(parts.body, /\*\*It fits, with concerns\.\*\* It mostly belongs\./);
  assert.match(parts.body, /\*\*It fits, with concerns\.\*\* It mostly belongs\.\n\n<details>\n<summary>1 reason with sources<\/summary>\n\n- Adds a second cache\. \(docs\/design\.md\)/);
  assert.match(parts.body, /1 finding of medium or high severity, see the inline comment:\n\n- High severity\. Title\./);
  assert.match(parts.body, /1 finding was not commented again because an earlier review's open comment/);
  assert.match(parts.body, /1 finding about lines the diff does not show:\n\n- Medium severity\. Far away\. `src\/a\.ts:100-101`\n\n<details>\n<summary>Details of this finding<\/summary>/);
  assert.match(parts.body, /- Medium severity, `src\/a\.ts:100-101`\. \*\*Far away\.\*\* Not in the diff\./);
  assert.doesNotMatch(parts.body, /more finding/);
});

test("gives the reviewer's merge verdict as the merge advice when there is one", () => {
  const fits = { verdict: "fits", summary: "", reasons: [] };
  const high = [finding("a", 1, 1, "high"), finding("a", 2, 2, "medium")];
  const fix = { verdict: "fix_first", summary: "The stored format cannot be changed later." };
  assert.equal(recommendation(high, fits, { verdict: "ship_it" }), "**Recommendation: ship it.** Nothing the review found has to be fixed first.");
  assert.equal(recommendation([finding("a", 1, 1, "low")], null, fix), "**Recommendation: fix, then merge.** The stored format cannot be changed later.");
  assert.equal(recommendation(high, null, { verdict: "not_safe", summary: "The migration fails on deploy." }), "**Recommendation: not safe to merge.** The migration fails on deploy.");
  assert.match(recommendation(high, null, { verdict: "hold", summary: "x" }), /Recommendation: fix, then merge\.\*\* 1 high severity finding should be fixed first\./);
  // A question about whether the change belongs still comes first.
  assert.match(recommendation(high, { ...fits, verdict: "does_not_fit" }, fix), /needs a maintainer's decision\.\*\* The change may not belong in the project, and 1 high severity finding should be fixed in any case\.$/);
  assert.match(buildReview({ ...base, findings: [finding("src/a.ts", 11, 12)], mergeVerdict: fix }).body, /^### Automated review\n\n\*\*Recommendation: fix, then merge\.\*\* The stored format cannot be changed later\.\n\nReviewed commit/);
});

test("a contradictory approval keeps the severity-based recommendation", () => {
  const findings = [finding("src/a.ts", 11, 12, "high")];
  const verdict = parseMergeVerdict({ verdict: "ship_it", blocking: ["F1"] }, findings.length, "vendor/model");
  assert.match(recommendation(findings, null, verdict), /Recommendation: fix, then merge/);
});

test("a low-severity blocker is visible and eligible for recheck", () => {
  const blocker = { ...finding("src/a.ts", 11, 12, "low"), title: "Keep the existing stored format" };
  const optional = { ...finding("src/a.ts", 42, 42, "low"), title: "Clarify the documentation" };
  const fit = { verdict: "fits", summary: "", reasons: [] };
  const mergeVerdict = { verdict: "fix_first", summary: "Existing records must remain readable.", blocking: [1] };
  const parts = buildReview({ ...base, fit, findings: [optional, blocker], mergeVerdict });
  assert.equal(parts.comments.length, 0);
  assert.match(parts.body, /#### Merge blockers\n\n- Keep the existing stored format .*src\/a.ts:11-12/);
  const identity = { repo: "owner/repo", pr: 1 };
  const head = "a".repeat(40);
  const body = withDecision(parts.body, { ...identity, head, mode: "human", advice: "fix, then merge", fits: true, base: null, findings: parts.recheckFindings });
  assert.deepEqual(readBaseReview({ id: 1, body, commit_id: head }, identity), {
    ok: true, kind: "fix-then-merge", commit: head, gate: "all", adviceFiles: [],
    findings: [{
      file: blocker.file, start_line: blocker.start_line, end_line: blocker.end_line,
      severity: blocker.severity, title: blocker.title, detail: blocker.detail,
    }],
  });
});

test("gives merge advice from the findings and the fit assessment", () => {
  const fits = { verdict: "fits", summary: "", reasons: [] };
  assert.match(recommendation([], null), /^\*\*Recommendation: merge\.\*\* The review found nothing of medium or high severity\.$/);
  assert.match(recommendation([finding("a", 1, 1, "low")], fits), /Recommendation: merge\.\*\*/);
  assert.match(recommendation([finding("a", 1, 1, "medium"), finding("a", 2, 2, "medium")], fits), /Recommendation: merge and fast-follow\.\*\* 2 medium severity findings can be fixed after the merge\./);
  assert.match(recommendation([finding("a", 1, 1, "high"), finding("a", 2, 2, "medium")], null), /Recommendation: fix, then merge\.\*\* 1 high severity finding should be fixed first\./);
  assert.match(recommendation([finding("a", 1, 1, "high")], { ...fits, verdict: "does_not_fit" }), /needs a maintainer's decision\.\*\* The change may not belong in the project, and 1 high severity finding should be fixed in any case\.$/);
  assert.match(recommendation([], { ...fits, verdict: "unclear" }), /needs a maintainer's decision\.\*\* The project states too little to tell whether the change belongs\.$/);
  assert.match(buildReview({ ...base, findings: [finding("src/a.ts", 11, 12)] }).body, /^### Automated review\n\n\*\*Recommendation: fix, then merge\.\*\*/);
});

test("lists less severe findings in a collapsed section", () => {
  const parts = buildReview({
    ...base,
    findings: [finding("src/a.ts", 11, 12, "medium"), finding("src/a.ts", 42, 42, "low", "Stale comment", "It names\nthe old function.")],
  });
  assert.equal(parts.comments.length, 1);
  assert.match(parts.body, /<details>\n<summary>1 more finding, less severe<\/summary>\n\n- Low severity, `src\/a\.ts:42`\. \*\*Stale comment\.\*\* It names the old function\.\n\n<\/details>/);
});

test("links each listed finding to its comment once the addresses are known", () => {
  const input = { ...base, findings: [finding("src/a.ts", 11, 12), finding("src/a.ts", 42, 42, "medium", "Second one.")] };
  assert.match(buildReview(input).body, /2 findings of medium or high severity, see the inline comments:\n\n- High severity\. Title\.\n- Medium severity\. Second one\./);
  const linked = buildReview(input, ["https://example.com/c1", undefined]);
  assert.match(linked.body, /- High severity\. \[Title\]\(https:\/\/example\.com\/c1\)\.\n- Medium severity\. Second one\./);
  assert.deepEqual(linked.comments, buildReview(input).comments);
});

test("moves findings past the cap on comments into the collapsed section", () => {
  const parts = buildReview({ ...base, maxComments: 1, findings: [finding("src/a.ts", 11, 11), finding("src/a.ts", 12, 12, "medium", "Second")] });
  assert.equal(parts.comments.length, 1);
  assert.match(parts.body, /1 more finding, less severe or past the limit on comments/);
  assert.match(parts.body, /- Medium severity, `src\/a\.ts:12`\. \*\*Second\.\*\*/);
});

test("says so when nothing reaches the level that gets a comment", () => {
  const none = buildReview({ ...base, findings: [] });
  assert.deepEqual(none.comments, []);
  assert.match(none.body, /No findings of medium or high severity\./);
  assert.doesNotMatch(none.body, /belong in the project|<details>/);

  const onlyLow = buildReview({ ...base, minSeverity: "high", findings: [finding("src/a.ts", 11, 11, "low")] });
  assert.deepEqual(onlyLow.comments, []);
  assert.match(onlyLow.body, /No findings of high severity\./);
  assert.match(onlyLow.body, /1 more finding, less severe/);
});

test("can move every line comment into the summary", () => {
  const parts = buildReview({ ...base, findings: [finding("src/a.ts", 11, 12)] });
  const moved = withoutLineComments(parts);
  assert.deepEqual(moved.comments, []);
  assert.match(moved.body, /`src\/a\.ts:11-12` \*\*High severity\. Title\.\*\* Detail text\./);
  assert.equal(moved.body.split(MARKER).length, 2);
});

test("the fit section keeps two sentences of the summary in view and collapses the rest", () => {
  const parts = buildReview({ ...base, findings: [], fit: {
    verdict: "fits", summary: "It extends an existing feature. It reuses the queue. It also adds a helper folder, which is allowed.",
    reasons: [{ point: "Reuses the mention queue.", detail: "The spec lists the same email type.", source: "specs/lander.spec.md" }],
  } });
  assert.match(parts.body, /\*\*It fits the project\.\*\* It extends an existing feature\. It reuses the queue\.\n\n<details>\n<summary>1 reason with sources<\/summary>\n\nIt also adds a helper folder, which is allowed\.\n\n- Reuses the mention queue\. The spec lists the same email type\. \(specs\/lander\.spec\.md\)/);
  const dotted = buildReview({ ...base, findings: [], fit: { verdict: "fits", summary: "It rewrites vibes/AGENTS.md to approve its own layout. It fits.", reasons: [] } });
  assert.match(dotted.body, /\*\* It rewrites vibes\/AGENTS\.md to approve its own layout\. It fits\.\n/);
  const bare = buildReview({ ...base, findings: [], fit: { verdict: "fits", summary: "A bug fix. It fits.", reasons: [] } });
  assert.doesNotMatch(bare.body, /<details>/);
});

test("an agent review lists every finding with its votes and has no line comments", () => {
  const findings = [
    { ...finding("src/a.ts", 11, 12, "high", "Breaks the parser"), confirmed: 3, checks: 3 },
    finding("src/b.ts", 4, 4, "low", "Unused import"),
  ];
  const parts = buildAgentReview({ findings, head: "abcdef0123456789", model: "a swarm of vendor/model agents", decided: ["F1"] });
  assert.deepEqual(parts.comments, []);
  assert.match(parts.body, /Recommendation: fix, then merge/);
  assert.match(parts.body, /2 findings \(1 high, 1 low\)/);
  assert.match(parts.body, /1\. High severity, confirmed by 3 of 3 checks, `src\/a\.ts:11-12`\. \*\*Breaks the parser\.\*\* Detail text\./);
  assert.match(parts.body, /2\. Low severity, `src\/b\.ts:4`\./);
  assert.match(parts.body, /already decided by the maintainer in an earlier round \(F1\)/);
  assert.ok(parts.body.endsWith(MARKER));
});

test("an agent review stays under GitHub's size limit and counts what it left out", () => {
  const findings = Array.from({ length: 80 }, (_, index) => finding("src/a.ts", index + 1, index + 1, "medium", `Finding ${index}`, "x".repeat(1_400)));
  const parts = buildAgentReview({ findings, head: "abcdef0123456789", model: "m" });
  assert.ok(parts.body.length < 65_536);
  assert.match(parts.body, /\d+ more findings? did not fit in one review/);
});


test("names the maintainer's decision in the recommendation when the fit check asks one", () => {
  const fit = { verdict: "fits_with_concerns", summary: "S.", question: "Should a feature in src/vibes/ ship its own migration?", reasons: [] };
  assert.equal(recommendation([], fit), "**Recommendation: needs a maintainer's decision.** Should a feature in src/vibes/ ship its own migration?");
  assert.match(recommendation([finding("a", 1, 1)], fit), /migration\? Separately, 1 high severity finding should be fixed in any case\.$/);
  assert.match(recommendation([], { ...fit, question: undefined }), /part of it needs a maintainer's call\.$/);
});

test("blockers-only comments on just the findings that hold the merge and records only those for a recheck", () => {
  const fit = { verdict: "fits", summary: "", reasons: [] };
  const optional = { ...finding("src/a.ts", 11, 12, "medium"), title: "A rare case misbehaves" };
  const blocker = { ...finding("src/a.ts", 42, 42, "medium"), title: "The main path loses data" };
  const mergeVerdict = { verdict: "fix_first", summary: "Saving drops records.", blocking: [1] };
  const parts = buildReview({ ...base, fit, findings: [optional, blocker], mergeVerdict, blockersOnly: true });
  assert.deepEqual(parts.comments.map((comment) => comment.line), [42]);
  assert.equal(parts.gate, "blockers");
  assert.deepEqual(parts.recheckFindings?.findings.map((item) => item.title), ["The main path loses data"]);
  assert.match(parts.body, /1 finding that holds the merge, see the inline comment/);
  assert.match(parts.body, /<summary>1 more finding that does not hold the merge, advice to take up or leave<\/summary>\n\n- Medium severity, `src\/a.ts:11-12`\. \*\*A rare case misbehaves/);
  assert.match(parts.body, /Recommendation: fix, then merge\./);
});

test("blockers-only posts no line comments when the merge verdict ships it", () => {
  const fit = { verdict: "fits", summary: "", reasons: [] };
  const parts = buildReview({ ...base, fit, findings: [finding("src/a.ts", 11, 12, "medium")], mergeVerdict: { verdict: "ship_it", blocking: [] }, blockersOnly: true });
  assert.equal(parts.comments.length, 0);
  assert.equal(parts.recheckFindings, null);
  assert.equal(parts.advice, "ship it");
  assert.match(parts.body, /No findings hold the merge\./);
});

test("blockers-only without a merge verdict posts every finding as usual", () => {
  const findings = [finding("src/a.ts", 11, 12, "medium")];
  const usual = buildReview({ ...base, findings });
  const parts = buildReview({ ...base, findings, blockersOnly: true });
  assert.deepEqual(parts, usual);
  assert.equal(parts.gate, undefined);
});

test("blockers-only holds the merge for every high severity finding, even when the verdict ships it", () => {
  const fit = { verdict: "fits", summary: "", reasons: [] };
  const high = { ...finding("src/a.ts", 11, 12, "high"), title: "Saving drops records" };
  const medium = { ...finding("src/a.ts", 42, 42, "medium"), title: "A rare case misbehaves" };
  const shipped = buildReview({ ...base, fit, findings: [high, medium], mergeVerdict: { verdict: "ship_it", blocking: [] }, blockersOnly: true });
  assert.equal(shipped.advice, "fix, then merge");
  assert.match(shipped.body, /Recommendation: fix, then merge\.\*\* A high severity finding holds the merge\./);
  assert.deepEqual(shipped.comments.map((comment) => comment.line), [12]);
  assert.deepEqual(shipped.recheckFindings?.findings.map((item) => item.title), ["Saving drops records"]);
  const partial = buildReview({ ...base, fit, findings: [high, medium], mergeVerdict: { verdict: "fix_first", summary: "Fix the rare case.", blocking: [1] }, blockersOnly: true });
  assert.deepEqual(partial.recheckFindings?.findings.map((item) => item.title), ["Saving drops records", "A rare case misbehaves"]);
  assert.match(partial.body, /Recommendation: fix, then merge\.\*\* Fix the rare case\. A high severity finding also holds it\./);
  const usual = buildReview({ ...base, fit, findings: [high, medium], mergeVerdict: { verdict: "ship_it", blocking: [] } });
  assert.equal(usual.advice, "ship it", "without blockers-only the verdict stands as it is");
});

test("blockers-only never cuts a blocker by the cap on comments, and keeps its gate when GitHub refuses the lines", () => {
  const fit = { verdict: "fits", summary: "", reasons: [] };
  const findings = [{ ...finding("src/a.ts", 11, 12, "medium"), title: "First blocker" }, { ...finding("src/a.ts", 42, 42, "medium"), title: "Second blocker" }, { ...finding("docs/b.md", 1, 1, "low"), title: "Advice" }];
  const parts = buildReview({ ...base, fit, findings, mergeVerdict: { verdict: "fix_first", summary: "Fix both.", blocking: [0, 1] }, blockersOnly: true, maxComments: 0 });
  assert.equal(parts.comments.length, 2);
  assert.ok(!parts.body.includes("No findings hold the merge."));
  assert.deepEqual(parts.adviceFiles, ["docs/b.md"]);
  const summary = withoutLineComments(parts);
  assert.equal(summary.comments.length, 0);
  assert.equal(summary.gate, "blockers");
  assert.deepEqual(summary.adviceFiles, ["docs/b.md"]);
  assert.deepEqual(summary.recheckFindings, parts.recheckFindings);
});

test("the advice files a decision record lists are distinct and bounded", () => {
  const at = (file: string) => finding(file, 1, 1, "low");
  assert.deepEqual(adviceFilesOf([at("a.ts"), at("a.ts"), at("b.ts")]), ["a.ts", "b.ts"]);
  assert.deepEqual(adviceFilesOf([at("x".repeat(301)), at("c.ts")]), ["c.ts"]);
  assert.equal(adviceFilesOf(Array.from({ length: 60 }, (_, index) => at(`f${index}.ts`))).length, 50);
});
