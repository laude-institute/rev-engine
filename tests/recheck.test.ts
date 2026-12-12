import assert from "node:assert/strict";
import { test } from "node:test";
import { formatRecommendation, readDecision, withDecision } from "../action/review-decision.ts";
import { buildReview, LEGACY_MARKER, MARKER, parseHunks, type Finding, type Severity } from "../action/comments.ts";
import {
  buildRecheckReview, checkIncrement, isTestFile, judge, latestFullReview as latest, LINE_CAPS, MAX_OUTSIDE_FILES, parseNumstat, readBaseReview as readBase, recheckBase, recheckMarker,
  skippedComment, unrelatedFiles, type FixCheck, type PriorFinding, type ReviewRecord, type ScopeCheck,
} from "../action/recheck.ts";
import { parseFixChecks, parseScopeChecks } from "../src/recheck.ts";

const finding = (file: string, severity: Severity, title = "A problem", detail = "Why it is one."): Finding =>
  ({ file, start_line: 10, end_line: 12, severity, title, detail });
const identity = { repo: "owner/repo", pr: 1 };
const latestFullReview = (reviews: ReviewRecord[]) => latest(reviews, identity);
const readBaseReview = (review: ReviewRecord | null) => readBase(review, identity);
const sealRecheck = (body: string) => withDecision(body, { ...identity, head: HEAD, mode: "recheck", advice: "merge", fits: true, base: BASE });
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const fullInput = (findings: Finding[], fit: { verdict: string } | null = { verdict: "fits" }) => ({
  findings, fit: fit ? { verdict: fit.verdict, summary: "It belongs.", reasons: [] } : null, hunks: parseHunks(""), existing: [], head: BASE, model: "m",
  minSeverity: "medium" as Severity, maxComments: 10,
});
const fullReview = (findings: Finding[], fit: { verdict: string } | null = { verdict: "fits" }): ReviewRecord => {
  const input = fullInput(findings, fit);
  const parts = buildReview(input);
  return { id: 1, commit_id: BASE, body: withDecision(parts.body, {
    ...identity, head: BASE, mode: "human", advice: parts.advice!,
    fits: input.fit?.verdict === "fits", base: null, findings: parts.recheckFindings,
  }) };
};

test("a full review carries its medium and high findings in a block a recheck can read", () => {
  const body = fullReview([finding("a.ts", "high", "Crash"), finding("b.ts", "low"), finding("c.ts", "medium")]).body;
  const decoded = readDecision(body, identity, BASE)?.findings;
  assert.deepEqual(decoded?.findings.map((entry) => `${entry.file} ${entry.severity}`), ["a.ts high", "c.ts medium"]);
  assert.equal(decoded?.truncated, false);
  assert.equal(buildReview(fullInput([finding("b.ts", "low")])).recheckFindings, null);
});

test("findings cut to fit are marked incomplete", () => {
  const many = Array.from({ length: 200 }, (_, index) => finding(`f${index}.ts`, "medium", `T${index}`, "x".repeat(500)));
  const decoded = buildReview(fullInput(many)).recheckFindings;
  assert.equal(decoded?.truncated, true);
  assert.ok(decoded!.findings.length > 0 && decoded!.findings.length < many.length);
});

test("the recheck line is read only on a line of its own", () => {
  assert.equal(recheckBase(`text\n${recheckMarker(BASE)}\n${MARKER}`), BASE);
  assert.equal(recheckBase(`quoted ${recheckMarker(BASE)} inline`), null);
  assert.equal(recheckBase(`<!-- rev-engine-recheck base=${BASE.slice(0, 7)} -->`), null);
});

test("the latest full review skips rechecks and other people's comments", () => {
  const full = fullReview([finding("a.ts", "medium")]);
  const recheck = { id: 2, commit_id: HEAD, body: sealRecheck(`### Automated review\n\n${recheckMarker(BASE)}\n${MARKER}`) };
  assert.equal(latestFullReview([full, recheck]), full);
  assert.equal(latestFullReview([recheck]), null);
  assert.equal(latestFullReview([{ id: 3, commit_id: BASE, body: "no marker" }]), null);
});

test("a full review posted with the legacy rev-engine-prime marker can still be rechecked", () => {
  const full = fullReview([finding("a.ts", "medium")]);
  assert.ok(full.body.includes(MARKER) && !full.body.includes(LEGACY_MARKER));
  const legacy = { ...full, body: full.body.replace(MARKER, LEGACY_MARKER) };
  assert.equal(latestFullReview([legacy]), legacy);
  const base = readBaseReview(legacy);
  assert.equal(base.ok && base.kind, "fast-follow");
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
  const old = { id: 1, commit_id: BASE, body: buildReview(fullInput([finding("a.ts", "medium")])).body };
  assert.match((readBaseReview(old) as { reason: string }).reason, /no valid decision record/);
  const many = Array.from({ length: 200 }, (_, index) => finding(`f${index}.ts`, "medium", "T", "x".repeat(500)));
  const cut = { id: 1, commit_id: BASE, body: withDecision(MARKER, {
    ...identity, head: BASE, mode: "human", advice: "merge and fast-follow", fits: true, base: null,
    findings: buildReview(fullInput(many)).recheckFindings,
  }) };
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
  assert.deepEqual(checkIncrement(code(LINE_CAPS["fast-follow"]), "fast-follow", ["a.ts"]), { ok: true, lines: 150, outside: [] });
  assert.equal(checkIncrement(code(151), "fast-follow", ["a.ts"]).ok, false);
  assert.deepEqual(checkIncrement(withTests(100), "fast-follow", ["a.ts"]), { ok: true, lines: 100, outside: [] });
  assert.deepEqual(checkIncrement(code(400), "fix-then-merge", ["a.ts"]), { ok: true, lines: 400, outside: [] });
  const over = checkIncrement(code(401), "fix-then-merge", ["a.ts"]);
  assert.equal(over.ok, false);
  assert.match(!over.ok ? over.reason : "", /401 lines outside tests, more than the 400/);
});

test("files outside the findings' files don't fail a small fix; they are handed on to be judged, and tests never are", () => {
  const files = [{ path: "a.ts", added: 1, deleted: 0 }, { path: "scripts/helper.sh", added: 20, deleted: 0 }, { path: "docs/guide.md", added: 3, deleted: 1 }, { path: "tests/new.test.ts", added: 50, deleted: 0 }];
  const result = checkIncrement(files, "fast-follow", ["a.ts"]);
  assert.deepEqual(result, { ok: true, lines: 25, outside: ["scripts/helper.sh", "docs/guide.md"] });
  assert.equal(checkIncrement([], "fast-follow", ["a.ts"]).ok, false);
});

test("too many files outside the findings' files is new work, however small each is", () => {
  const many = (count: number) => Array.from({ length: count }, (_, index) => ({ path: `other${index}.ts`, added: 1, deleted: 0 }));
  assert.equal(checkIncrement(many(MAX_OUTSIDE_FILES), "fast-follow", ["a.ts"]).ok, true);
  const over = checkIncrement(many(MAX_OUTSIDE_FILES + 1), "fast-follow", ["a.ts"]);
  assert.equal(over.ok, false);
  assert.match(!over.ok ? over.reason : "", /11 files the earlier findings were not about, more than the 10/);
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
  assert.match(formatRecommendation(result.recommendation), /^\*\*Recommendation: merge\.\*\* The new commits fix 2 earlier findings and add 1 low severity finding/);
});

test("does not clear for an unfixed or partly fixed finding, a new medium or high one, or more than two new lows", () => {
  const partly: FixCheck = { id: "F1", state: "partly_fixed", reason: "Still there on one path." };
  const high = judge(prior, [partly, fixed("F2")], []);
  assert.equal(high.clear, false);
  assert.deepEqual(high.unfixed.map((entry) => entry.id), ["F1"]);
  assert.match(formatRecommendation(high.recommendation), /^\*\*Recommendation: fix, then merge\.\*\* 1 high severity finding/);
  const medium = judge(prior, [fixed("F1"), { id: "F2", state: "open", reason: "" }], []);
  assert.match(formatRecommendation(medium.recommendation), /^\*\*Recommendation: merge and fast-follow\.\*\* 1 medium severity finding/);
  assert.equal(judge(prior, [fixed("F1"), fixed("F2")], [finding("a.ts", "medium")]).clear, false);
  assert.equal(judge(prior, [fixed("F1"), fixed("F2")], [finding("a.ts", "high")]).recommendation.advice, "fix, then merge");
  const lows = judge(prior, [fixed("F1"), fixed("F2")], [finding("a.ts", "low"), finding("a.ts", "low"), finding("a.ts", "low")]);
  assert.equal(lows.clear, false);
  assert.match(formatRecommendation(lows.recommendation), /^\*\*Recommendation: merge and fast-follow\.\*\* The new commits add 3 low severity findings, more than a recheck clears \(2\)/);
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
  assert.match(body, /✅ Fixed: \*\*Crash\.\*\* `a\.ts:10-12`\n/);
  assert.doesNotMatch(body, /The code now checks/, "a fixed finding doesn't repeat the checker's reason");
  assert.match(body, /#### New findings\n\nNone\./);
  assert.doesNotMatch(body, /automatic recheck has stopped/);
  assert.equal(latestFullReview([{ id: 9, commit_id: HEAD, body: sealRecheck(body) }]), null, "a recheck is never the base of another");
});

test("a recheck that clears tells agents not to push, and collapses its low findings as not blocking", () => {
  const checks = [fixed("F1"), fixed("F2")];
  const added = [finding("a.ts", "low", "Naming")];
  const body = buildRecheckReview({ baseSha: BASE, head: HEAD, model: "m", prior, checks, result: judge(prior, checks, added) });
  assert.match(formatRecommendation(judge(prior, checks, added).recommendation), /add 1 low severity finding, to fix in a follow-up PR rather than another push to this one\./);
  assert.doesNotMatch(body, /fixed after the merge/);
  assert.match(body, /Cleared: nothing to fix in this pull request\.\*\* Don't push/);
  assert.match(body, /#### New findings, not blocking\n\n<details>\n<summary>1 low severity finding, for a follow-up PR after the merge<\/summary>\n\n- Low: \*\*Naming\.\*\*/);
  assert.match(body, /<\/details>\n\n<!-- rev-engine-recheck base=/);
  const none = buildRecheckReview({ baseSha: BASE, head: HEAD, model: "m", prior, checks, result: judge(prior, checks, []) });
  assert.match(none, /Cleared: nothing to fix/);
  assert.match(none, /#### New findings\n\nNone\./);
});

test("a recheck that does not clear keeps its findings visible and never says it cleared", () => {
  const checks: FixCheck[] = [fixed("F1"), { id: "F2", state: "open", reason: "Untouched." }];
  const body = buildRecheckReview({ baseSha: BASE, head: HEAD, model: "m", prior, checks, result: judge(prior, checks, [finding("a.ts", "low", "Naming")]) });
  assert.doesNotMatch(body, /Cleared:|<details>/);
  assert.match(body, /#### New findings\n\n- Low: \*\*Naming\.\*\*/);
});

test("a recheck that does not clear says the loop stopped and how to start it again", () => {
  const checks: FixCheck[] = [fixed("F1"), { id: "F2", state: "open", reason: "Untouched." }];
  const added = [finding("a.ts", "low", "Naming")];
  const body = buildRecheckReview({ baseSha: BASE, head: HEAD, model: "m", prior, checks, result: judge(prior, checks, added) });
  assert.match(body, /❌ Not fixed: \*\*Leak\.\*\*/);
  assert.match(body, /Low: \*\*Naming\.\*\*/);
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

const related = (file: string, finding = "F1"): ScopeCheck => ({ file, related: true, finding, reason: "The finding asks for a shared helper." });

test("a file outside the findings' files keeps a recheck from clearing unless a fix is shown to need it", () => {
  const checks = [fixed("F1"), fixed("F2")];
  assert.deepEqual(unrelatedFiles(["x.sh", "y.md"], [related("x.sh")]), ["y.md"]);
  assert.deepEqual(unrelatedFiles(["x.sh"], [{ ...related("x.sh"), related: false }]), ["x.sh"]);
  assert.equal(judge(prior, checks, [], ["x.sh"], [related("x.sh")]).clear, true);
  const result = judge(prior, checks, [], ["x.sh", "y.md"], [related("x.sh")]);
  assert.equal(result.clear, false);
  assert.deepEqual(result.unrelated, ["y.md"]);
  assert.match(formatRecommendation(result.recommendation), /^\*\*Recommendation: merge and fast-follow\.\*\* The new commits also change 1 file that no earlier finding needed \(`y.md`\), so a full review should read that change\./);
  assert.equal(judge(prior, checks, [], ["x.sh"], []).clear, false, "no answer means not related");
  assert.equal(judge(prior, checks, [], [], []).clear, true, "nothing outside the findings' files needs no answer");
});

test("a medium or high finding is named before an unrelated file", () => {
  const checks = [fixed("F1"), { id: "F2", state: "open" as const, reason: "" }];
  assert.match(formatRecommendation(judge(prior, checks, [], ["y.md"], []).recommendation), /^\*\*Recommendation: merge and fast-follow\.\*\* 1 medium severity finding/);
});

test("the model's scope answers are read per file, and one that names no real finding is not trusted", () => {
  const scope = parseScopeChecks({ scope: [
    { file: "a.sh", related: true, finding: "F1", reason: " needed " },
    { file: "b.sh", related: true, finding: "F9", reason: "?" },
    { file: "c.sh", related: true, finding: null, reason: "?" },
    { file: "d.sh", related: false, finding: "F2", reason: "tidy-up" },
  ] }, ["a.sh", "b.sh", "c.sh", "d.sh", "e.sh"], prior);
  assert.deepEqual(scope.map((entry) => [entry.file, entry.related, entry.finding]), [
    ["a.sh", true, "F1"], ["b.sh", false, null], ["c.sh", false, null], ["d.sh", false, "F2"], ["e.sh", false, null],
  ]);
  assert.equal(scope[0]!.reason, "needed");
  assert.equal(scope[4]!.reason, "The checker gave no answer for this file.");
  assert.deepEqual(parseScopeChecks(undefined, [], prior), []);
});

test("a recheck's review lists only the files outside the findings' files that no fix needed", () => {
  const checks = [fixed("F1"), fixed("F2")];
  const scope = [related("scripts/helper.sh"), { file: "docs/guide.md", related: false, finding: null, reason: "A rewording no finding asked for." }];
  const outside = ["scripts/helper.sh", "docs/guide.md"];
  const body = buildRecheckReview({ baseSha: BASE, head: HEAD, model: "m", prior, checks, outside, scope, result: judge(prior, checks, [], outside, scope) });
  assert.match(body, /#### Changes outside the findings' files/);
  assert.match(body, /- ✅ 1 other file needed by a fix\./);
  assert.doesNotMatch(body, /scripts\/helper\.sh/, "a file a fix needed is counted, not listed");
  assert.match(body, /- ❌ `docs\/guide.md` Not tied to a finding: A rewording no finding asked for\./);
  assert.match(body, /automatic recheck has stopped/);
  const clean = buildRecheckReview({ baseSha: BASE, head: HEAD, model: "m", prior, checks, result: judge(prior, checks, []) });
  assert.doesNotMatch(clean, /Changes outside the findings' files/);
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
      PATH: process.env.PATH ?? "", HEAD, GITHUB_REPOSITORY: identity.repo, NUMBER: String(identity.pr), REVIEWS_PATH: join(dir, "reviews.json"), NUMSTAT_PATH: join(dir, "numstat.txt"), NUMSTAT_OK: "true",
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
  assert.deepEqual(result.plan.outside, []);
  assert.deepEqual(plan("plan", reviews, "3\t0\ta.ts\n5\t0\tscripts/helper.sh\n").plan.outside, ["scripts/helper.sh"]);
});

test("the plan command skips, with a comment, when the fix is too big, elsewhere, empty, or the base is gone", () => {
  const reviews = [fullReview([finding("a.ts", "medium")])];
  assert.match(plan("plan", reviews, "151\t0\ta.ts\n").comment ?? "", /^### Recheck skipped\n\nThe new commits change 151 lines/);
  const manyOther = Array.from({ length: 11 }, (_, index) => `1\t0\tother${index}.ts\n`).join("");
  assert.match(plan("plan", reviews, manyOther).comment ?? "", /11 files the earlier findings were not about/);
  assert.match(plan("plan", reviews, "", { HEAD: BASE }).comment ?? "", /no new commits/);
  assert.match(plan("plan", reviews, "1\t0\ta.ts\n", { NUMSTAT_OK: "false" }).comment ?? "", /no longer in this branch's history/);
  assert.equal(plan("plan", reviews, "151\t0\ta.ts\n").plan.ok, false);
  assert.match(plan("plan", [], "1\t0\ta.ts\n").comment ?? "", /has not posted a full review/);
  assert.equal(plan("select", [], "").out, "");
});


test("decision records are bound to the PR and commit and ignore review prose", () => {
  const review = fullReview([finding("a.ts", "high")]);
  const parsed = readDecision(review.body, identity, BASE);
  assert.equal(parsed?.advice, "fix, then merge");
  assert.equal(readDecision(review.body, { ...identity, pr: 2 }, BASE), null);
  assert.equal(readDecision(review.body, identity, HEAD), null);
  const footer = review.body.split("\n").at(-1)!;
  assert.equal(readDecision(`${footer}\n${review.body}`, identity, BASE), null);
  const prose = withDecision(footer, { ...identity, head: BASE, mode: "human", advice: "fix, then merge", fits: true, base: null });
  assert.equal(readDecision(prose, identity, BASE)?.advice, "fix, then merge");
});


test("an oversized review reserves space for the decision and leaves the merge to a person", () => {
  const long = buildReview(fullInput([finding("a.ts", "medium", "Long review", "Detailed note")]));
  const body = withDecision(`${"界🙂".repeat(25_000)}\n\n${long.body}`, {
    ...identity, head: BASE, mode: "human", advice: long.advice!, fits: true, base: null, findings: long.recheckFindings,
  });
  assert.ok(Buffer.byteLength(body) <= 65_000);
  assert.match(body, /shortened to fit GitHub/);
  assert.ok(body.includes(MARKER));
  const decision = readDecision(body, identity, BASE);
  assert.equal(decision?.advice, "needs a maintainer's decision");
  assert.equal(decision?.findings?.findings.length, 1);
  assert.equal(readBaseReview({ id: 1, commit_id: BASE, body }).ok, false);
});

test("after a blockers-only review, a recheck holds the merge only for those findings and for new high ones", () => {
  const blockers = [{ ...finding("a.ts", "medium"), id: "F1" }];
  const fixedAll: FixCheck[] = [{ id: "F1", state: "fixed", reason: "" }];
  const cleared = judge(blockers, fixedAll, [finding("a.ts", "medium"), finding("a.ts", "low"), finding("a.ts", "low")], [], [], "blockers");
  assert.equal(cleared.clear, true);
  assert.match(formatRecommendation(cleared.recommendation), /^\*\*Recommendation: merge\.\*\* The new commits fix the finding that held the merge\. The new commits add 3 findings that do not hold the merge/);
  assert.match(buildRecheckReview({ baseSha: BASE, head: HEAD, model: "m", prior: blockers, checks: fixedAll, result: cleared }), /#### Earlier findings that held the merge[\s\S]*<summary>3 findings, for a follow-up PR after the merge<\/summary>/);
  const high = judge(blockers, fixedAll, [finding("a.ts", "high")], [], [], "blockers");
  assert.equal(high.clear, false);
  assert.equal(high.recommendation.advice, "fix, then merge");
  const open = judge(blockers, [{ id: "F1", state: "partly_fixed", reason: "One path left." }], [], [], [], "blockers");
  assert.equal(open.clear, false);
  assert.match(formatRecommendation(open.recommendation), /fix, then merge\.\*\* 1 finding that held the merge is not fully fixed\./);
  const unrelated = judge(blockers, fixedAll, [], ["b.ts"], [], "blockers");
  assert.equal(unrelated.clear, false);
  assert.match(formatRecommendation(unrelated.recommendation), /merge and fast-follow\.\*\* The new commits also change 1 file that no earlier finding needed \(`b.ts`\)/);
  const both = judge(blockers, [{ id: "F1", state: "open", reason: "Untouched." }], [finding("a.ts", "high")], [], [], "blockers");
  assert.match(formatRecommendation(both.recommendation), /fix, then merge\.\*\* 1 finding that held the merge is not fully fixed\./, "an unfixed blocker is named before a new high finding");
  assert.equal(judge(blockers, fixedAll, [finding("a.ts", "medium")]).clear, false, "the default gate is unchanged");
});

test("a blockers-only review's decision record says so, and a recheck reads it", () => {
  const fit = { verdict: "fits", summary: "It belongs.", reasons: [] };
  const findings = [finding("a.ts", "medium", "Optional"), finding("b.ts", "medium", "Blocking")];
  const parts = buildReview({ ...fullInput(findings), fit, mergeVerdict: { verdict: "fix_first", summary: "Fix it.", blocking: [1] }, blockersOnly: true });
  const body = withDecision(parts.body, { ...identity, head: BASE, mode: "human", advice: parts.advice!, fits: true, base: null, findings: parts.recheckFindings, gate: parts.gate, advice_files: parts.adviceFiles });
  assert.equal(readDecision(body, identity, BASE)?.gate, "blockers");
  const review = readBaseReview({ id: 1, commit_id: BASE, body });
  assert.ok(review.ok);
  assert.equal(review.gate, "blockers");
  assert.deepEqual(review.findings.map((item) => item.title), ["Blocking"]);
  assert.deepEqual(review.adviceFiles, ["a.ts"]);
  assert.deepEqual(checkIncrement([{ path: "a.ts", added: 3, deleted: 1 }], review.kind, [...review.findings.map((item) => item.file), ...review.adviceFiles]),
    { ok: true, lines: 4, outside: [] }, "a fix of an advice finding is on a finding's file, not unrelated work");
  const usual = readBaseReview(fullReview(findings));
  assert.ok(usual.ok);
  assert.equal(usual.gate, "all");
});

test("a decision record with an unknown gate, or a gate on a recheck, is not trusted", () => {
  const forged = (decision: Record<string, unknown>) => `body\n\n<!-- rev-engine-decision:${Buffer.from(JSON.stringify({ v: 1, ...identity, head: BASE, fits: true, advice: "merge", ...decision })).toString("base64")} -->`;
  assert.equal(readDecision(forged({ mode: "human", base: null, gate: "everything" }), identity, BASE), null);
  assert.equal(readDecision(forged({ mode: "recheck", base: HEAD, gate: "blockers" }), identity, BASE), null);
  assert.equal(readDecision(forged({ mode: "human", base: null, gate: "blockers" }), identity, BASE)?.gate, "blockers");
  assert.equal(readDecision(forged({ mode: "human", base: null, gate: "blockers", advice_files: [1] }), identity, BASE), null);
  assert.equal(readDecision(forged({ mode: "human", base: null, advice_files: ["a.ts"] }), identity, BASE), null, "advice files only come with the blockers gate");
});

test("the plan command carries a blockers-only review's gate, and a change in an advice file is not outside", () => {
  const fit = { verdict: "fits", summary: "It belongs.", reasons: [] };
  const findings = [finding("docs/a.md", "low", "Advice"), finding("b.ts", "medium", "Blocking")];
  const parts = buildReview({ ...fullInput(findings), fit, mergeVerdict: { verdict: "fix_first", summary: "Fix it.", blocking: [1] }, blockersOnly: true });
  const body = withDecision(parts.body, { ...identity, head: BASE, mode: "human", advice: parts.advice!, fits: true, base: null, findings: parts.recheckFindings, gate: parts.gate, advice_files: parts.adviceFiles });
  const result = plan("plan", [{ id: 1, commit_id: BASE, body }], "4\t1\tb.ts\n3\t0\tdocs/a.md\n2\t0\tc.ts\n");
  assert.equal(result.plan.ok, true);
  assert.equal(result.plan.gate, "blockers");
  assert.deepEqual(result.plan.prior.map((item: { title: string }) => item.title), ["Blocking"]);
  assert.deepEqual(result.plan.outside, ["c.ts"]);
});
