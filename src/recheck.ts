// The model's part of a recheck: for each finding an earlier full review made, whether the commits pushed since fixed
// it. The commits are reviewed for new problems by the ordinary review, run on the same diff; this pass only answers
// about the old findings. The rules that turn both into a verdict are in action/recheck.ts.
import { runAgent } from "./agent.ts";
import type { Chat } from "./llm.ts";
import { fixCheckPrompt, FIX_CHECK_SYSTEM, submitFixChecks, submitFixChecksWithScope, type PullRequestInfo } from "./prompts.ts";
import type { Workspace } from "./tools.ts";

export type FixState = "fixed" | "partly_fixed" | "open";

/** An earlier finding, as the plan hands it over. The same shape as PriorFinding in action/recheck.ts, which is mounted apart from src. */
export interface PriorFinding {
  /** F1, F2 and so on. */
  id: string;
  file: string;
  start_line: number;
  end_line: number;
  severity: "high" | "medium" | "low";
  title: string;
  detail: string;
}

export interface FixCheck {
  id: string;
  state: FixState;
  reason: string;
}

/** The model's answers for the earlier findings. A finding it did not answer counts as open. */
export function parseFixChecks(submission: unknown, prior: PriorFinding[]): FixCheck[] {
  const entries = Array.isArray((submission as { checks?: unknown } | null)?.checks) ? (submission as { checks: unknown[] }).checks : [];
  return prior.map((finding) => {
    const entry = entries.find((value) => (value as { id?: unknown } | null)?.id === finding.id) as { state?: unknown; reason?: unknown } | undefined;
    const state: FixState | null = entry?.state === "fixed" || entry?.state === "partly_fixed" || entry?.state === "open" ? entry.state : null;
    if (!state) return { id: finding.id, state: "open", reason: "The checker gave no answer for this finding." };
    return { id: finding.id, state, reason: typeof entry?.reason === "string" ? entry.reason.trim() : "" };
  });
}

/** The model's answer for one file outside the findings' files. The same shape as ScopeCheck in action/recheck.ts. */
export interface ScopeCheck {
  file: string;
  related: boolean;
  finding: string | null;
  reason: string;
}

/**
 * The model's answers for the files outside the findings' files, one for each. A file it did not answer, or answered
 * with a finding that does not exist, counts as not related: a change nothing is shown to need is not a fix.
 */
export function parseScopeChecks(submission: unknown, outside: string[], prior: PriorFinding[]): ScopeCheck[] {
  const entries = Array.isArray((submission as { scope?: unknown } | null)?.scope) ? (submission as { scope: unknown[] }).scope : [];
  return outside.map((file) => {
    const entry = entries.find((value) => (value as { file?: unknown } | null)?.file === file) as { related?: unknown; finding?: unknown; reason?: unknown } | undefined;
    const reason = typeof entry?.reason === "string" ? entry.reason.trim() : "";
    if (!entry) return { file, related: false, finding: null, reason: "The checker gave no answer for this file." };
    const finding = typeof entry.finding === "string" && prior.some((known) => known.id === entry.finding) ? entry.finding : null;
    // Related means tied to a finding, so a "related" answer that names none is not trusted.
    return { file, related: entry.related === true && finding !== null, finding, reason };
  });
}

export interface CheckFixesResult {
  checks: FixCheck[];
  scope: ScopeCheck[];
}

export interface CheckFixesOptions {
  chat: Chat;
  model: string;
  pr: PullRequestInfo;
  prior: PriorFinding[];
  /** Changed files that none of the findings named. */
  outside: string[];
  workspace: Workspace;
  deadline: number;
  maxTurns: number;
  log: (message: string) => void;
}

/**
 * Answers for every earlier finding. A finding the model does not answer is open. This throws when the pass fails,
 * because a recheck that cannot say whether the findings were fixed must not clear anything.
 */
export async function checkFixes(options: CheckFixesOptions): Promise<CheckFixesResult> {
  const { model, prior, outside, log } = options;
  if (!prior.length) return { checks: [], scope: parseScopeChecks(null, outside, prior) };
  const minutes = Math.max(1, Math.round((options.deadline - Date.now()) / 60_000));
  const submission = await runAgent({
    chat: options.chat, model, system: FIX_CHECK_SYSTEM, prompt: fixCheckPrompt(options.pr, prior, minutes, options.maxTurns, outside),
    workspace: options.workspace, submit: outside.length ? submitFixChecksWithScope() : submitFixChecks, deadline: options.deadline,
    maxTurns: options.maxTurns, log, caller: `fix check (${model})`,
  });
  const checks = parseFixChecks(submission, prior);
  const scope = parseScopeChecks(submission, outside, prior);
  log(`fix check (${model}): ${checks.filter((check) => check.state === "fixed").length} of ${prior.length} earlier finding(s) fixed, ${scope.filter((entry) => entry.related).length} of ${outside.length} outside file(s) tied to a finding`);
  return { checks, scope };
}
