import assert from "node:assert/strict";
import { test } from "node:test";
import { buildReview, decodeFindings, encodeFindings, MARKER, parseHunks, type Finding, type Severity } from "../action/comments.ts";
import {
  buildRecheckReview, checkIncrement, isTestFile, judge, latestFullReview, LINE_CAPS, parseNumstat, readBaseReview, recheckBase, recheckMarker,
  skippedComment, type FixCheck, type PriorFinding, type ReviewRecord,
} from "../action/recheck.ts";
import { parseFixChecks } from "../src/recheck.ts";

const finding = (file: string, severity: Severity, title = "A problem", detail = "Why it is one."): Finding =>
  ({ file, start_line: 10, end_line: 12, severity, title, detail });
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const fullInput = (findings: Finding[], fit: { verdict: string } | null = { verdict: "fits" }) => ({
  findings, fit: fit ? { verdict: fit.verdict, summary: "It belongs.", reasons: [] } : null, hunks: parseHunks(""), existing: [], head: BASE, model: "m",
  minSeverity: "medium" as Severity, maxComments: 10,
});
const fullReview = (findings: Finding[], fit: { verdict: string } | null = { verdict: "fits" }): ReviewRecord =>
  ({ id: 1, commit_id: BASE, body: buildReview(fullInput(findings, fit)).body });

test("a full review carries its medium and high findings in a block a recheck can read", () => {
  const body = fullReview([finding("a.ts", "high", "Crash"), finding("b.ts", "low"), finding("c.ts", "medium")]).body;
  const decoded = decodeFindings(body);
  assert.deepEqual(decoded?.findings.map((entry) => `${entry.file} ${entry.severity}`), ["a.ts high", "c.ts medium"]);
  assert.equal(decoded?.truncated, false);
  assert.equal(encodeFindings([finding("b.ts", "low")]), "");
  assert.equal(decodeFindings("no block here"), null);
});

test("a block cut to fit says so, and a damaged one reads as none", () => {
  const many = Array.from({ length: 200 }, (_, index) => finding(`f${index}.ts`, "medium", `T${index}`, "x".repeat(500)));
  const decoded = decodeFindings(`${encodeFindings(many)}\n`);
  assert.equal(decoded?.truncated, true);
  assert.ok(decoded!.findings.length > 0 && decoded!.findings.length < many.length);
  assert.equal(decodeFindings("<!-- rev-engine-findings:not-json!! -->"), null);
  assert.equal(decodeFindings(`<!-- rev-engine-findings:${Buffer.from('{"v":2,"findings":[]}').toString("base64")} -->`), null);
});

test("the recheck line is read only on a line of its own", () => {
  assert.equal(recheckBase(`text\n${recheckMarker(BASE)}\n${MARKER}`), BASE);
  assert.equal(recheckBase(`quoted ${recheckMarker(BASE)} inline`), null);
  assert.equal(recheckBase(`<!-- rev-engine-recheck base=${BASE.slice(0, 7)} -->`), null);
});

test("the latest full review skips rechecks and other people's comments", () => {
  const full = fullReview([finding("a.ts", "medium")]);
  const recheck = { id: 2, commit_id: HEAD, body: `### Automated review\n\n${recheckMarker(BASE)}\n${MARKER}` };
  assert.equal(latestFullReview([full, recheck]), full);
  assert.equal(latestFullReview([recheck]), null);
  assert.equal(latestFullReview([{ id: 3, commit_id: BASE, body: "no marker" }]), null);
});

test("only a fast-follow or fix-then-merge review with a passing fit and findings can be rechecked", () => {
  const fast = readBaseReview(fullReview([finding("a.ts", "medium")]));
  assert.equal(fast.ok && fast.kind, "fast-follow");
  assert.equal(fast.ok && fast.commit, BASE);
  const fix = readBaseReview(fullReview([finding("a.ts", "high")]));
  assert.equal(fix.ok && fix.kind, "fix-then-merge");
  assert.equal(readBaseReview(null).ok, false);
  assert.match((readBaseReview(fullReview([finding("a.ts", "low")])) as { reason: string }).reason, /did not recommend/);
  assert.match((readBaseReview(fullReview([finding("a.ts", "high")], { verdict: "does_not_fit" }))as { reason: string }).reason, /did not recommend|fit/);
  assert.match((readBaseReview(fullReview([finding("a.ts", "medium")], { verdict: "fits_with_concerns" })) as { reason: string }).reason, /did not recommend|fit/);
  const old = { id: 1, commit_id: BASE, body: fullReview([finding("a.ts", "medium")]).body.replace(/<!-- rev-engine-findings:.*-->\n\n/, "") };
  assert.match((readBaseReview(old) as { reason: string }).reason, /does not list its findings/);
  const cut = { id: 1, commit_id: BASE, body: `${fullReview([finding("a.ts", "medium")]).body}`.replace(/<!-- rev-engine-findings:.*-->/, encodeFindings(Array.from({ length: 200 }, (_, index) => finding(`f${index}.ts`, "medium", "T", "x".repeat(500))))) };
  assert.match((readBaseReview(cut) as { reason: string }).reason, /too many findings/);
});

test("reads git's numstat, with binary files as zero lines", () => {
  assert.deepEqual(parseNumstat("3\t1\tsrc/a.ts\n-\t-\timg.png\n\n"), [
    { path: "src/a.ts", added: 3, deleted: 1 }, { path: "img.png", added: 0, deleted: 0 },
  ]);
});

test("recognises test files", () => {
  for (const path of ["tests/a.ts", "src/__tests__/a.ts", "src/a.test.ts", "src/a.spec.tsx", "x/b.test.sql", "pkg/test_a.py", "pkg/a_test.go", "e2e/login.ts"]) assert.equal(isTestFile(path), true, path);
  for (const path of ["src/a.ts", "src/latest.ts", "docs/testing.md", "src/contest/a.ts"]) assert.equal(isTestFile(path), false, path);
});

test("the size limit counts lines outside tests and depends on what the full review recommended", () => {
  const code = (lines: number) => [{ path: "a.ts", added: lines, deleted: 0 }];
  const withTests = (lines: number) => [...code(lines), { path: "a.test.ts", added: 900, deleted: 0 }];
  assert.deepEqual(checkIncrement(code(LINE_CAPS["fast-follow"]), "fast-follow", ["a.ts"]), { ok: true, lines: 150 });
  assert.equal(checkIncrement(code(151), "fast-follow", ["a.ts"]).ok, false);
  assert.deepEqual(checkIncrement(withTests(100), "fast-follow", ["a.ts"]), { ok: true, lines: 100 });
  assert.deepEqual(checkIncrement(code(400), "fix-then-merge", ["a.ts"]), { ok: true, lines: 400 });
  const over = checkIncrement(code(401), "fix-then-merge", ["a.ts"]);
  assert.equal(over.ok, false);
  assert.match(!over.ok ? over.reason : "", /401 lines outside tests, more than the 400/);
  assert.equal(checkIncrement([{ path: "a.ts", added: 1, deleted: 1 }], "fast-follow", ["a.ts"]).ok && true, true);
});

test("a fix may touch the findings' files and any tests, nothing else", () => {
  const other = checkIncrement([{ path: "a.ts", added: 1, deleted: 0 }, { path: "other.ts", added: 1, deleted: 0 }], "fast-follow", ["a.ts"]);
  assert.equal(other.ok, false);
  assert.match(!other.ok ? other.reason : "", /`other.ts`/);
  assert.equal(checkIncrement([{ path: "a.ts", added: 1, deleted: 0 }, { path: "tests/new.test.ts", added: 50, deleted: 0 }], "fast-follow", ["a.ts"]).ok, true);
  assert.equal(checkIncrement([], "fast-follow", ["a.ts"]).ok, false);
});

const prior: PriorFinding[] = [{ ...finding("a.ts", "high", "Crash"), id: "F1" }, { ...finding("b.ts", "medium", "Leak"), id: "F2" }];
const fixed = (id: string): FixCheck => ({ id, state: "fixed", reason: "The code now checks." });

test("the model's answers are read per finding, and a missing or odd answer is open", () => {
  const checks = parseFixChecks({ checks: [{ id: "F1", state: "fixed", reason: " ok " }, { id: "F2", state: "maybe", reason: "?" }] }, prior);
  assert.deepEqual(checks, [{ id: "F1", state: "fixed", reason: "ok" }, { id: "F2", state: "open", reason: "The checker gave no answer for this finding." }]);
  assert.deepEqual(parseFixChecks(null, prior).map((check) => check.state), ["open", "open"]);
});

test("clears when everything is fixed and the commits add nothing above low severity, at most two", () => {
  assert.equal(judge(prior, [fixed("F1"), fixed("F2")], []).clear, true);
  assert.equal(judge(prior, [fixed("F1"), fixed("F2")], [finding("a.ts", "low"), finding("a.ts", "low")]).clear, true);
  const result = judge(prior, [fixed("F1"), fixed("F2")], [finding("a.ts", "low")]);
  assert.match(result.recommendation, /^\*\*Recommendation: merge\.\*\* The new commits fix 2 earlier findings and add 1 low severity finding/);
});

test("does not clear for an unfixed or partly fixed finding, a new medium or high one, or more than two new lows", () => {
  const partly: FixCheck = { id: "F1", state: "partly_fixed", reason: "Still there on one path." };
  const high = judge(prior, [partly, fixed("F2")], []);
  assert.equal(high.clear, false);
  assert.deepEqual(high.unfixed.map((entry) => entry.id), ["F1"]);
  assert.match(high.recommendation, /^\*\*Recommendation: fix, then merge\.\*\* 1 high severity finding/);
  const medium = judge(prior, [fixed("F1"), { id: "F2", state: "open", reason: "" }], []);
  assert.match(medium.recommendation, /^\*\*Recommendation: merge and fast-follow\.\*\* 1 medium severity finding/);
  assert.equal(judge(prior, [fixed("F1"), fixed("F2")], [finding("a.ts", "medium")]).clear, false);
  assert.equal(judge(prior, [fixed("F1"), fixed("F2")], [finding("a.ts", "high")]).recommendation.startsWith("**Recommendation: fix, then merge.**"), true);
  const lows = judge(prior, [fixed("F1"), fixed("F2")], [finding("a.ts", "low"), finding("a.ts", "low"), finding("a.ts", "low")]);
  assert.equal(lows.clear, false);
  assert.match(lows.recommendation, /^\*\*Recommendation: merge and fast-follow\.\*\* The new commits add 3 low severity findings, more than a recheck clears \(2\)/);
  assert.equal(judge(prior, [], []).clear, false, "no answers means nothing is fixed");
});

const heading = (body: string, name: string) => body.split("\n").find((line, index, lines) => lines[index - 1]?.trim() === "" && lines[index - 2] === name) ?? "";

test("a recheck's review reads like a full review where Auto-merge looks, and names its base", () => {
  const checks = [fixed("F1"), fixed("F2")];
  const body = buildRecheckReview({ baseSha: BASE, head: HEAD, model: "m", prior, checks, result: judge(prior, checks, []) });
  assert.ok(body.includes(`${recheckMarker(BASE)}\n${MARKER}`));
  assert.equal(recheckBase(body), BASE);
  assert.match(heading(body, "### Automated review"), /^\*\*Recommendation: merge\.\*\*/);
  assert.match(heading(body, "#### Does this change belong in the project?"), /^\*\*It fits the project\.\*\*/);
  assert.match(body, /✅ Fixed: \*\*Crash\.\*\* `a\.ts:10-12` The code now checks\./);
  assert.match(body, /#### New findings in these commits\n\nNone\./);
  assert.doesNotMatch(body, /automatic recheck has stopped/);
  assert.equal(latestFullReview([{ id: 9, commit_id: HEAD, body }]), null, "a recheck is never the base of another");
});

test("a recheck that does not clear says the loop stopped and how to start it again", () => {
  const checks: FixCheck[] = [fixed("F1"), { id: "F2", state: "open", reason: "Untouched." }];
  const added = [finding("a.ts", "low", "Naming")];
  const body = buildRecheckReview({ baseSha: BASE, head: HEAD, model: "m", prior, checks, result: judge(prior, checks, added) });
  assert.match(body, /❌ Not fixed: \*\*Leak\.\*\*/);
  assert.match(body, /Low severity: \*\*Naming\.\*\*/);
  assert.match(body, /The automatic recheck has stopped here/);
  assert.match(body, /`\/review recheck`/);
  assert.match(heading(body, "### Automated review"), /^\*\*Recommendation: merge and fast-follow\.\*\*/);
});

test("a skipped recheck names the full review it did not follow, so a push does not start another", () => {
  assert.ok(skippedComment("Too big.", BASE).endsWith(`\n\n<!-- rev-engine-recheck-skipped base=${BASE} -->`));
  assert.equal(skippedComment("No full review yet.").includes("rev-engine-recheck-skipped"), false);
  const reviews = [fullReview([finding("a.ts", "medium")])];
  assert.ok(plan("plan", reviews, "151\t0\ta.ts\n").comment?.includes(`base=${BASE} -->`));
  assert.equal(plan("plan", [], "").comment?.includes("rev-engine-recheck-skipped"), false);
});

test("a skipped recheck says why and what to do", () => {
  const comment = skippedComment("The new commits are too big.");
  assert.match(comment, /^### Recheck skipped\n\nThe new commits are too big\./);
  assert.match(comment, /`\/review` for a full review/);
  assert.equal(comment.includes(MARKER), false);
});

// The plan command, run as the action runs it, on files the action wrote.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function plan(command: "select" | "plan", reviews: ReviewRecord[], numstat: string, env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "recheck-"));
  writeFileSync(join(dir, "reviews.json"), JSON.stringify(reviews));
  writeFileSync(join(dir, "numstat.txt"), numstat);
  const out = execFileSync("node", ["action/recheck-plan.ts", command], {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    env: {
      PATH: process.env.PATH ?? "", HEAD, REVIEWS_PATH: join(dir, "reviews.json"), NUMSTAT_PATH: join(dir, "numstat.txt"), NUMSTAT_OK: "true",
      PLAN_PATH: join(dir, "plan.json"), COMMENT_PATH: join(dir, "comment.md"), ...env,
    },
  });
  const read = (name: string) => existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : null;
  return { out: out.trim(), plan: read("plan.json") ? JSON.parse(read("plan.json")!) : null, comment: read("comment.md") };
}

test("the plan command picks the latest full review and plans a recheck of a small fix", () => {
  const reviews = [fullReview([finding("a.ts", "high", "Crash"), finding("b.ts", "medium", "Leak")])];
  assert.equal(plan("select", reviews, "").out, BASE);
  const result = plan("plan", reviews, "10\t2\ta.ts\n40\t0\ta.test.ts\n");
  assert.equal(result.plan.ok, true);
  assert.equal(result.plan.kind, "fix-then-merge");
  assert.equal(result.plan.base, BASE);
  assert.equal(result.plan.lines, 12);
  assert.deepEqual(result.plan.prior.map((entry: PriorFinding) => `${entry.id} ${entry.file}`), ["F1 a.ts", "F2 b.ts"]);
  assert.equal(result.comment, null);
});

test("the plan command skips, with a comment, when the fix is too big, elsewhere, empty, or the base is gone", () => {
  const reviews = [fullReview([finding("a.ts", "medium")])];
  assert.match(plan("plan", reviews, "151\t0\ta.ts\n").comment ?? "", /^### Recheck skipped\n\nThe new commits change 151 lines/);
  assert.match(plan("plan", reviews, "1\t0\tother.ts\n").comment ?? "", /`other.ts`/);
  assert.match(plan("plan", reviews, "", { HEAD: BASE }).comment ?? "", /no new commits/);
  assert.match(plan("plan", reviews, "1\t0\ta.ts\n", { NUMSTAT_OK: "false" }).comment ?? "", /no longer in this branch's history/);
  assert.equal(plan("plan", reviews, "151\t0\ta.ts\n").plan.ok, false);
  assert.match(plan("plan", [], "1\t0\ta.ts\n").comment ?? "", /has not posted a full review/);
  assert.equal(plan("select", [], "").out, "");
});
