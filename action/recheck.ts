// The rules of a recheck: a review of only the commits pushed since a full review, which can stand in for a new full
// review when the commits fix what that review found. Nothing here calls a model or the network; the pieces that do
// are action/recheck-plan.ts (reads reviews and the git diff) and action/post.ts (posts the result).
//
// A recheck exists so that a pull request whose review said "merge and fast-follow" or "fix, then merge" can be cleared
// after the fix, without a full re-review that could find new things forever. So it is bounded three ways:
//   - it starts only from a full review, never from a recheck, so at most one runs per full review;
//   - it refuses a fix that is too big to be a fix, or that touches files the findings were not about;
//   - it clears only when every earlier finding is fixed and the new commits add little and nothing above low severity.
import { decodeFindings, MARKER, type Finding, type Severity } from "./comments.ts";

/** A recheck names the full review it follows on a line of its own, so Auto-merge can tell it from a full review. */
const RECHECK_LINE = /^<!-- rev-engine-recheck base=([0-9a-f]{40}) -->[ \t]*$/m;

export function recheckMarker(baseSha: string): string {
  return `<!-- rev-engine-recheck base=${baseSha} -->`;
}

/** The full review's commit that a recheck names, or null when the body is not a recheck. */
export function recheckBase(body: string): string | null {
  return body.match(RECHECK_LINE)?.[1] ?? null;
}

/** What the full review recommended, which sets how large a fix may be. */
export type BaseKind = "fast-follow" | "fix-then-merge";

/** The most changed lines, outside test files, that the commits since a full review may have. */
export const LINE_CAPS: Record<BaseKind, number> = { "fast-follow": 150, "fix-then-merge": 400 };
/** A recheck clears with at most this many new findings, all low severity. */
export const MAX_NEW_FINDINGS = 2;

export interface ReviewRecord {
  id: number;
  commit_id: string;
  body: string;
}

/** The first non-empty line after a heading, which is where a review puts its recommendation and fit verdict. */
function lineAfter(body: string, heading: string): string {
  const lines = body.split("\n");
  const at = lines.findIndex((line) => line.trimEnd() === heading);
  if (at < 0) return "";
  return lines.slice(at + 1).find((line) => line.trim() !== "")?.trim() ?? "";
}

/** The latest full review: the last review of this action that is not a recheck. */
export function latestFullReview(reviews: ReviewRecord[]): ReviewRecord | null {
  return reviews.filter((review) => review.body.includes(MARKER) && recheckBase(review.body) === null).at(-1) ?? null;
}

export type BaseReview =
  | { ok: true; kind: BaseKind; commit: string; findings: Finding[] }
  | { ok: false; reason: string };

/** Whether a full review can be rechecked, and what it found. */
export function readBaseReview(review: ReviewRecord | null): BaseReview {
  if (!review) return { ok: false, reason: "RevEngine has not posted a full review of this pull request yet." };
  const recommendationLine = lineAfter(review.body, "### Automated review");
  const kind: BaseKind | null = recommendationLine.startsWith("**Recommendation: merge and fast-follow.**") ? "fast-follow"
    : recommendationLine.startsWith("**Recommendation: fix, then merge.**") ? "fix-then-merge" : null;
  if (!kind) {
    return { ok: false, reason: "The latest full review did not recommend \"merge and fast-follow\" or \"fix, then merge\", so there is nothing for a recheck to clear." };
  }
  if (!lineAfter(review.body, "#### Does this change belong in the project?").startsWith("**It fits the project.**")) {
    return { ok: false, reason: "The latest full review's fit check did not say the change fits the project, and a recheck does not judge fit again." };
  }
  const encoded = decodeFindings(review.body);
  if (!encoded) return { ok: false, reason: "The latest full review does not list its findings in a form a recheck can read, as reviews from before rechecks existed do not." };
  if (encoded.truncated) return { ok: false, reason: "The latest full review had too many findings for a recheck to be sure it checks them all." };
  return { ok: true, kind, commit: review.commit_id, findings: encoded.findings };
}

export interface ChangedFile {
  path: string;
  added: number;
  deleted: number;
}

/** Reads `git diff --numstat --no-renames`. A binary file shows "-" for both counts. */
export function parseNumstat(text: string): ChangedFile[] {
  const files: ChangedFile[] = [];
  for (const line of text.split("\n")) {
    const match = line.match(/^(\d+|-)\t(\d+|-)\t(.+)$/);
    if (match) files.push({ path: match[3]!, added: match[1] === "-" ? 0 : Number(match[1]), deleted: match[2] === "-" ? 0 : Number(match[2]) });
  }
  return files;
}

/** Test files, which fixes often grow far past the code they test, so they count toward neither limit. */
export function isTestFile(path: string): boolean {
  return /(^|\/)(tests?|__tests__|specs?|e2e)\//i.test(path)
    || /\.(test|spec)\.[cm]?[jt]sx?$/i.test(path)
    || /\.test\.sql$/i.test(path)
    || /(^|\/)test_[^/]*\.py$|_test\.(py|go|rb)$/i.test(path);
}

export type Increment = { ok: true; lines: number } | { ok: false; reason: string };

/**
 * Whether the commits since the full review look like a fix for its findings: small enough, and in the files the
 * findings were about (or in tests). Anything else is new work, which a full review should read.
 */
export function checkIncrement(files: ChangedFile[], kind: BaseKind, findingFiles: string[]): Increment {
  if (!files.length) return { ok: false, reason: "There are no new changes since the full review." };
  const named = new Set(findingFiles);
  const elsewhere = files.filter((file) => !isTestFile(file.path) && !named.has(file.path)).map((file) => file.path);
  if (elsewhere.length) {
    const shown = elsewhere.slice(0, 5).map((path) => `\`${path}\``).join(", ");
    return { ok: false, reason: `The new commits change files the earlier findings were not about (${shown}${elsewhere.length > 5 ? `, and ${elsewhere.length - 5} more` : ""}), so they are more than a fix.` };
  }
  const lines = files.filter((file) => !isTestFile(file.path)).reduce((sum, file) => sum + file.added + file.deleted, 0);
  const cap = LINE_CAPS[kind];
  if (lines > cap) {
    return { ok: false, reason: `The new commits change ${lines} lines outside tests, more than the ${cap} a recheck takes after a "${kind === "fast-follow" ? "merge and fast-follow" : "fix, then merge"}" review, so they are more than a fix.` };
  }
  return { ok: true, lines };
}

export type FixState = "fixed" | "partly_fixed" | "open";

/** One earlier finding, as the plan hands it to the checker. */
export interface PriorFinding extends Finding {
  /** F1, F2 and so on. */
  id: string;
}

export interface FixCheck {
  id: string;
  state: FixState;
  reason: string;
}

export interface RecheckResult {
  clear: boolean;
  /** Earlier findings the commits did not fully fix. */
  unfixed: PriorFinding[];
  /** Findings in the new commits. */
  added: Finding[];
  /** The recommendation line, in the format Auto-merge reads. */
  recommendation: string;
}

function count(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** Clears only when every earlier finding is fixed and the new commits add at most MAX_NEW_FINDINGS, all low severity. */
export function judge(prior: PriorFinding[], checks: FixCheck[], added: Finding[]): RecheckResult {
  const unfixed = prior.filter((finding) => (checks.find((check) => check.id === finding.id)?.state ?? "open") !== "fixed");
  const worse = (severity: Severity) => [...unfixed, ...added].filter((finding) => finding.severity === severity).length;
  const high = worse("high");
  const medium = worse("medium");
  const clear = !unfixed.length && !high && !medium && added.length <= MAX_NEW_FINDINGS;
  let recommendation: string;
  if (clear) {
    recommendation = `**Recommendation: merge.** The new commits fix ${count(prior.length, "earlier finding")}${added.length ? ` and add ${count(added.length, "low severity finding")}, which can be fixed after the merge` : " and add nothing of medium or high severity"}.`;
  } else if (high) {
    recommendation = `**Recommendation: fix, then merge.** ${count(high, "high severity finding")} should be fixed first.`;
  } else if (medium) {
    recommendation = `**Recommendation: merge and fast-follow.** ${count(medium, "medium severity finding")} can be fixed after the merge.`;
  } else {
    recommendation = `**Recommendation: merge and fast-follow.** The new commits add ${count(added.length, "low severity finding")}, more than a recheck clears (${MAX_NEW_FINDINGS}). They can be fixed after the merge.`;
  }
  return { clear, unfixed, added, recommendation };
}

export interface RecheckReviewInput {
  baseSha: string;
  head: string;
  model: string;
  prior: PriorFinding[];
  checks: FixCheck[];
  result: RecheckResult;
}

function location(finding: Finding): string {
  return finding.start_line === finding.end_line ? `${finding.file}:${finding.start_line}` : `${finding.file}:${finding.start_line}-${finding.end_line}`;
}

const STATE_LABEL: Record<FixState, string> = { fixed: "Fixed", partly_fixed: "Partly fixed", open: "Not fixed" };

/**
 * The recheck's review body. It has the same heading, recommendation line and fit line as a full review, because
 * Auto-merge reads them in the same places, and names the full review it follows on a line of its own. Its fit line
 * repeats the full review's verdict, which a recheck cannot have changed by reading a few commits.
 */
export function buildRecheckReview(input: RecheckReviewInput): string {
  const { baseSha, head, model, prior, checks, result } = input;
  const sections = [
    `### Automated review\n\n${result.recommendation}\n\nRechecked the commits since the full review of ${baseSha.slice(0, 7)}, up to ${head.slice(0, 7)}, with ${model}, by reading the code. It did not run the code or look at the checks. It looks only at those commits and at whether they fixed what the full review found.`,
    `#### Does this change belong in the project?\n\n**It fits the project.** Carried over from the full review of ${baseSha.slice(0, 7)}; a recheck does not judge fit again.`,
  ];
  const earlier = prior.map((finding) => {
    const check = checks.find((entry) => entry.id === finding.id);
    const state = check?.state ?? "open";
    const mark = state === "fixed" ? "✅" : "❌";
    return `- ${mark} ${STATE_LABEL[state]}: **${finding.title.replace(/[.:]+$/, "")}.** \`${location(finding)}\`${check?.reason ? ` ${check.reason}` : ""}`;
  });
  sections.push(`#### Earlier findings\n\n${earlier.join("\n")}`);
  if (result.added.length) {
    const added = result.added.map((finding) => `- ${finding.severity === "high" ? "High" : finding.severity === "medium" ? "Medium" : "Low"} severity: **${finding.title.replace(/[.:]+$/, "")}.** \`${location(finding)}\` ${finding.detail}`.replace(/\s*\n+\s*/g, " "));
    sections.push(`#### New findings in these commits\n\n${added.join("\n")}`);
  } else {
    sections.push("#### New findings in these commits\n\nNone.");
  }
  if (!result.clear) {
    sections.push(`> **The automatic recheck has stopped here.** This recheck did not clear the pull request, and RevEngine will not recheck again on its own. After the findings above are addressed, comment \`/review recheck\` for another recheck of the commits since the full review, or \`/review\` for a full review.`);
  }
  return `${sections.join("\n\n")}\n\n${recheckMarker(baseSha)}\n${MARKER}`;
}

/** Names the full review a skipped recheck would have followed, so a workflow can tell that one was tried. */
export function skippedMarker(baseSha: string): string {
  return `<!-- rev-engine-recheck-skipped base=${baseSha} -->`;
}

/**
 * A comment for the pull request when a recheck cannot run, which says what to do instead. When the full review is
 * known, it carries a line naming it, so a push does not start another recheck of the same full review.
 */
export function skippedComment(reason: string, baseSha?: string): string {
  return `### Recheck skipped\n\n${reason}\n\nComment \`/review\` for a full review.${baseSha ? `\n\n${skippedMarker(baseSha)}` : ""}`;
}
